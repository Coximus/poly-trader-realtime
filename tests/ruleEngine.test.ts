import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { getRuleEngineState, processCopyRules, setCopyRules } from "../src/lib/strategy/ruleEngine";
import { CopyRule } from "../src/lib/strategy/types";
import { MarketTradeEvent, TraderProfile } from "../src/lib/types";
import { getTradingAdapter } from "../src/lib/trading/runtime";

beforeEach(() => {
  process.env.POLY_SKIP_CHAIN_CONFIRMATION_FOR_NEW_MARKET = "1";
});

const rule: CopyRule = {
  id: "r1",
  name: "Profitable and active",
  enabled: true,
  entry: { minProfitPct: 10, minTrades24h: 5 },
  sizing: { mode: "fixed_usd", value: 100 },
  exit: { defaultTakeProfitPct: 20, defaultStopLossPct: 5, followTraderExitMinProfitPct: 100 },
};

function trader(overrides: Partial<TraderProfile>): TraderProfile {
  return {
    id: "0x1111111111111111111111111111111111111111",
    address: "0x1111111111111111111111111111111111111111",
    realizedPnlUsd: 200,
    wageredUsd: 1000,
    winRate: 0.6,
    tradeCount: 20,
    activeDays: 5,
    recent30dPnlUsd: 50,
    recent30dTrades: 8,
    trades24h: 10,
    avgSpreadBps: 20,
    ...overrides,
  };
}

function event(overrides: Partial<MarketTradeEvent>): MarketTradeEvent {
  return {
    id: "e1",
    traderAddress: "0x1111111111111111111111111111111111111111",
    market: "M",
    side: "BUY",
    price: 0.5,
    size: 50,
    timestamp: new Date().toISOString(),
    assetId: "asset-1",
    ...overrides,
  };
}

test("copies trade when rule conditions match", async () => {
  const adapter = getTradingAdapter();
  await adapter.resetPaperState();
  setCopyRules([rule]);

  const profile = trader({});
  await processCopyRules([event({})], new Map([[profile.address, profile]]));
  const trades = await adapter.getTrades();
  assert.equal(trades.length, 1);
  assert.equal(trades[0].side, "BUY");
  const state = getRuleEngineState();
  assert.equal(state.recentDecisions[0]?.action, "copy_entry");
});

test("does not copy if trader fails rule conditions", async () => {
  const adapter = getTradingAdapter();
  await adapter.resetPaperState();
  setCopyRules([rule]);

  const profile = trader({ realizedPnlUsd: 5, trades24h: 1 });
  await processCopyRules([event({ id: "e2", assetId: "asset-2" })], new Map([[profile.address, profile]]));
  const trades = await adapter.getTrades();
  assert.equal(trades.length, 0);
  const state = getRuleEngineState();
  assert.equal(state.recentDecisions[0]?.action, "skip");
  assert.equal(state.recentDecisions[0]?.reason, "no_matching_rule");
});

test("tier-1 category bypass copies despite low min-profit and low trades24h", async () => {
  const adapter = getTradingAdapter();
  await adapter.resetPaperState();
  const bypassRule: CopyRule = {
    id: "tier1-bypass-test",
    name: "Bypass test",
    enabled: true,
    entry: {
      minProfitPct: 10,
      minTrades24h: 5,
      bypassMinFiltersWhenAllCategoriesMatch: ["ConsistentlyProfitable", "CopyabilityPreferred"],
      requireBypassMatch: true,
    },
    sizing: { mode: "fixed_usd", value: 100 },
    exit: { defaultTakeProfitPct: 20, defaultStopLossPct: 5, followTraderExitMinProfitPct: 100 },
  };
  setCopyRules([bypassRule]);

  const profile = trader({
    realizedPnlUsd: 900,
    wageredUsd: 10_000,
    trades24h: 2,
    tradeCount: 80,
    winRate: 0.92,
    activeDays: 14,
    avgSpreadBps: 28,
    recent30dPnlUsd: 40,
    recent30dTrades: 12,
  });

  await processCopyRules([event({ id: "e-tier1", assetId: "asset-tier1" })], new Map([[profile.address, profile]]));
  const trades = await adapter.getTrades();
  assert.equal(trades.length, 1);
  const state = getRuleEngineState();
  assert.equal(state.recentDecisions[0]?.action, "copy_entry");
  assert.equal(state.recentDecisions[0]?.ruleId, "tier1-bypass-test");
});

test("follows source trader exit when followTraderExitAlways is enabled", async () => {
  const adapter = getTradingAdapter();
  await adapter.resetPaperState();
  setCopyRules([
    {
      ...rule,
      id: "always-follow-exit",
      exit: {
        defaultTakeProfitPct: 20,
        defaultStopLossPct: 5,
        followTraderExitAlways: true,
      },
    },
  ]);

  const profile = trader({ realizedPnlUsd: 200, wageredUsd: 1000, trades24h: 10 });
  const buy = event({ id: "e3", side: "BUY", assetId: "asset-3", price: 0.5 });
  const sell = event({ id: "e4", side: "SELL", assetId: "asset-3", price: 0.5 });

  await processCopyRules([buy], new Map([[profile.address, profile]]));
  await processCopyRules([sell], new Map([[profile.address, profile]]));

  const positions = await adapter.getOpenPositions();
  assert.equal(positions.length, 0);
  const trades = await adapter.getTrades();
  assert.equal(trades.length, 2);
  assert.equal(trades[0].lifecycleReason, "follow_trader_exit");
});

test("proportional market strategy scales follow-up buys", async () => {
  process.env.COPY_TRADING_ENABLED = "true";
  const adapter = getTradingAdapter();
  await adapter.resetPaperState({ startingBalance: 10_000 });
  const propRule: CopyRule = {
    id: "prop-test",
    name: "prop",
    enabled: true,
    copyStrategy: "proportional_market",
    maxFirstEntryPctOfWallet: 5,
    entry: { minProfitPct: 0, minTrades24h: 0 },
    sizing: { mode: "fixed_usd", value: 1 },
    exit: { defaultTakeProfitPct: 20, defaultStopLossPct: 5, followTraderExitAlways: true },
  };
  setCopyRules([propRule]);

  const profile = trader({});
  const addr = profile.address;
  const buy1: MarketTradeEvent = {
    id: "p1",
    traderAddress: addr,
    market: "M",
    side: "BUY",
    price: 0.5,
    size: 100,
    timestamp: new Date().toISOString(),
    assetId: "tok-a",
    conditionId: "cond-xyz",
  };
  const buy2: MarketTradeEvent = {
    ...buy1,
    id: "p2",
    size: 10,
  };

  await processCopyRules([buy1], new Map([[addr, profile]]));
  await processCopyRules([buy2], new Map([[addr, profile]]));

  const trades = await adapter.getTrades();
  assert.equal(trades.length, 2);
  const notionals = trades.map((t) => t.notional).sort((a, b) => a - b);
  assert.ok(Math.abs(notionals[0] - 50) < 1);
  assert.ok(Math.abs(notionals[1] - 500) < 1);
});

test("proportional first BUY skipped without chain confirmation when enforcement is on", async () => {
  delete process.env.POLY_SKIP_CHAIN_CONFIRMATION_FOR_NEW_MARKET;
  process.env.COPY_TRADING_ENABLED = "true";
  const adapter = getTradingAdapter();
  await adapter.resetPaperState({ startingBalance: 10_000 });
  const propRule: CopyRule = {
    id: "prop-chain-gate",
    name: "prop",
    enabled: true,
    copyStrategy: "proportional_market",
    maxFirstEntryPctOfWallet: 5,
    entry: { minProfitPct: 0, minTrades24h: 0 },
    sizing: { mode: "fixed_usd", value: 1 },
    exit: { defaultTakeProfitPct: 20, defaultStopLossPct: 5, followTraderExitAlways: true },
  };
  setCopyRules([propRule]);

  const profile = trader({});
  const addr = profile.address;
  const buy: MarketTradeEvent = {
    id: "p-chain",
    traderAddress: addr,
    market: "M",
    side: "BUY",
    price: 0.5,
    size: 100,
    timestamp: new Date().toISOString(),
    assetId: "tok-chain-gate",
    conditionId: "cond-chain-gate",
  };

  await processCopyRules([buy], new Map([[addr, profile]]));

  const trades = await adapter.getTrades();
  assert.equal(trades.length, 0);
  const state = getRuleEngineState();
  assert.equal(state.recentDecisions[0]?.reason, "awaiting_chain_market_confirmation");
});
