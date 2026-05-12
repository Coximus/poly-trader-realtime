import test from "node:test";
import assert from "node:assert/strict";
import { markForUnrealizedPnl, unrealizedPnlUsd } from "../src/lib/trading/positionMarkPnl";

test("mark uses mid when bid and ask present", () => {
  assert.equal(markForUnrealizedPnl("BUY", { bestBid: 0.4, bestAsk: 0.6 }), 0.5);
});

test("BUY uses bid then ask when one side missing", () => {
  assert.equal(markForUnrealizedPnl("BUY", { bestBid: 0.44 }), 0.44);
  assert.equal(markForUnrealizedPnl("BUY", { bestAsk: 0.46 }), 0.46);
});

test("SELL uses ask then bid when one side missing", () => {
  assert.equal(markForUnrealizedPnl("SELL", { bestAsk: 0.46 }), 0.46);
  assert.equal(markForUnrealizedPnl("SELL", { bestBid: 0.44 }), 0.44);
});

test("unrealized PnL for long", () => {
  assert.ok(Math.abs((unrealizedPnlUsd("BUY", 10, 0.4, 0.5) ?? 0) - 1) < 1e-9);
});

test("unrealized PnL for short", () => {
  assert.ok(Math.abs((unrealizedPnlUsd("SELL", 10, 0.5, 0.4) ?? 0) - 1) < 1e-9);
});
