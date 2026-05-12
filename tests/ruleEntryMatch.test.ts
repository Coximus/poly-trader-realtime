import assert from "node:assert/strict";
import test from "node:test";
import { traderSatisfiedEntryConditions } from "../src/lib/strategy/ruleEntryMatch";
import type { CopyEntryConditions } from "../src/lib/strategy/types";
import type { TraderCategory, TraderProfile } from "../src/lib/types";

function profile(overrides: Partial<TraderProfile>): TraderProfile {
  return {
    id: "0x1",
    address: "0x1",
    realizedPnlUsd: 100,
    wageredUsd: 5000,
    winRate: 0.75,
    tradeCount: 55,
    activeDays: 10,
    recent30dPnlUsd: 40,
    recent30dTrades: 12,
    trades24h: 2,
    avgSpreadBps: 32,
    ...overrides,
  };
}

test("bypass skips min profit and trades24h when all categories match", () => {
  const entry: CopyEntryConditions = {
    minProfitPct: 10,
    minTrades24h: 5,
    bypassMinFiltersWhenAllCategoriesMatch: ["ConsistentlyProfitable", "CopyabilityPreferred"] as TraderCategory[],
  };
  const p = profile({
    realizedPnlUsd: 900,
    wageredUsd: 10_000,
    trades24h: 2,
    tradeCount: 80,
    winRate: 0.92,
    activeDays: 14,
    avgSpreadBps: 28,
  });
  const profitPct = (p.realizedPnlUsd / p.wageredUsd) * 100;
  assert.ok(profitPct < 10);
  assert.ok(traderSatisfiedEntryConditions(entry, profitPct, p.trades24h, p));
});

test("min profit enforced when bypass categories not all present", () => {
  const entry: CopyEntryConditions = {
    minProfitPct: 10,
    minTrades24h: 5,
    bypassMinFiltersWhenAllCategoriesMatch: ["ConsistentlyProfitable", "CopyabilityPreferred"] as TraderCategory[],
  };
  const p = profile({
    realizedPnlUsd: 50,
    wageredUsd: 10_000,
    trades24h: 2,
    tradeCount: 8,
    avgSpreadBps: 50,
  });
  const profitPct = (p.realizedPnlUsd / p.wageredUsd) * 100;
  assert.ok(!traderSatisfiedEntryConditions(entry, profitPct, p.trades24h, p));
});

test("requireBypassMatch rejects traders who only pass min thresholds", () => {
  const entry: CopyEntryConditions = {
    minProfitPct: 10,
    minTrades24h: 5,
    bypassMinFiltersWhenAllCategoriesMatch: ["ConsistentlyProfitable", "CopyabilityPreferred"] as TraderCategory[],
    requireBypassMatch: true,
  };
  const p = profile({
    realizedPnlUsd: 2000,
    wageredUsd: 10_000,
    trades24h: 10,
    tradeCount: 20,
    winRate: 0.55,
    avgSpreadBps: 50,
  });
  const profitPct = (p.realizedPnlUsd / p.wageredUsd) * 100;
  assert.ok(profitPct >= 10 && p.trades24h >= 5);
  assert.ok(!traderSatisfiedEntryConditions(entry, profitPct, p.trades24h, p));
});
