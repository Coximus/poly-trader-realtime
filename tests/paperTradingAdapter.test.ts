import assert from "node:assert/strict";
import test from "node:test";
import { PaperTradingAdapter } from "../src/lib/trading/paperTradingAdapter";

test("paper adapter fills buy and updates balance/position", async () => {
  const adapter = new PaperTradingAdapter();
  await adapter.postOrder({
    tokenId: "token-1",
    side: "BUY",
    price: 0.5,
    size: 100,
    feeRateBps: 10,
  });

  const wallet = await adapter.getWalletBalance();
  const positions = await adapter.getOpenPositions();
  assert.equal(positions.length, 1);
  assert.equal(positions[0].side, "BUY");
  assert.equal(positions[0].size, 100);
  assert.ok(wallet.available < 10_000);
});

test("paper adapter realizes pnl on sell", async () => {
  const adapter = new PaperTradingAdapter();
  await adapter.postOrder({
    tokenId: "token-1",
    side: "BUY",
    price: 0.4,
    size: 100,
  });
  await adapter.postOrder({
    tokenId: "token-1",
    side: "SELL",
    price: 0.7,
    size: 100,
  });

  const snapshot = await adapter.getAccountSnapshot();
  assert.equal(snapshot.openPositions.length, 0);
  assert.ok(snapshot.realizedPnl > 0);
  assert.equal(snapshot.trades[0].lifecycleReason, "entry");
  assert.equal(snapshot.trades[1].lifecycleReason, "entry");
});

test("paper adapter reset clears state", async () => {
  const adapter = new PaperTradingAdapter();
  await adapter.postOrder({
    tokenId: "token-1",
    side: "BUY",
    price: 0.5,
    size: 10,
  });

  await adapter.resetPaperState({ startingBalance: 5000 });
  const snapshot = await adapter.getAccountSnapshot();
  assert.equal(snapshot.openPositions.length, 0);
  assert.equal(snapshot.trades.length, 0);
  assert.equal(snapshot.wallet.available, 5000);
});

test("closePosition tags lifecycle reason", async () => {
  const adapter = new PaperTradingAdapter();
  await adapter.postOrder({
    tokenId: "token-2",
    side: "BUY",
    price: 0.5,
    size: 10,
  });
  await adapter.closePosition("token-2", "tp");
  const trades = await adapter.getTrades();
  assert.equal(trades[0].lifecycleReason, "tp");
});

test("postOrder stores outcomeLabel on position and trades", async () => {
  const adapter = new PaperTradingAdapter();
  await adapter.postOrder({
    tokenId: "token-yes-no",
    side: "BUY",
    price: 0.4,
    size: 25,
    market: "Will Example win?",
    outcomeLabel: "No",
  });
  const positions = await adapter.getOpenPositions();
  assert.equal(positions[0].outcomeLabel, "No");
  const trades = await adapter.getTrades();
  assert.equal(trades[0].outcomeLabel, "No");
});

test("postOrder stores sourceTrader on position and trades", async () => {
  const adapter = new PaperTradingAdapter();
  const sourceTrader = "0x1234567890abcdef1234567890abcdef12345678";
  await adapter.postOrder({
    tokenId: "token-from-trader",
    side: "BUY",
    price: 0.55,
    size: 10,
    sourceTrader,
    marketCategory: "Crypto",
  });
  const positions = await adapter.getOpenPositions();
  assert.equal(positions[0].sourceTrader, sourceTrader);
  assert.equal(positions[0].marketCategory, "Crypto");
  const trades = await adapter.getTrades();
  assert.equal(trades[0].sourceTrader, sourceTrader);
  assert.equal(trades[0].marketCategory, "Crypto");
});
