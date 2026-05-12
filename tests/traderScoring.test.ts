import assert from "node:assert/strict";
import test from "node:test";
import { rankTraders } from "../src/lib/scoring/traderScoring";
import { TraderProfile } from "../src/lib/types";

function profile(overrides: Partial<TraderProfile>): TraderProfile {
  return {
    id: "0x1111111111111111111111111111111111111111",
    address: "0x1111111111111111111111111111111111111111",
    realizedPnlUsd: 1000,
    wageredUsd: 10000,
    winRate: 0.6,
    tradeCount: 50,
    activeDays: 10,
    recent30dPnlUsd: 0,
    recent30dTrades: 0,
    trades24h: 0,
    avgSpreadBps: 35,
    lastTradeAtMs: Date.now(),
    ...overrides,
  };
}

test("assigns consistently profitable for strong traders", () => {
  const ranked = rankTraders([
    profile({
      realizedPnlUsd: 8000,
      wageredUsd: 10000,
      winRate: 0.8,
      tradeCount: 120,
      activeDays: 30,
      avgSpreadBps: 20,
    }),
  ]);
  const categories = ranked[0].categories.map((c) => c.category);
  assert.ok(categories.includes("ConsistentlyProfitable"));
  assert.ok(categories.includes("CopyabilityPreferred"));
});

test("assigns high conviction outlier for huge ROI small sample", () => {
  const ranked = rankTraders([
    profile({
      realizedPnlUsd: 6000,
      wageredUsd: 1000,
      tradeCount: 10,
      winRate: 0.2,
      activeDays: 2,
      avgSpreadBps: 60,
    }),
  ]);
  const categories = ranked[0].categories.map((c) => c.category);
  assert.ok(categories.includes("HighConvictionOutlier"));
});

test("assigns fallback category when none match and trades exist", () => {
  const ranked = rankTraders([
    profile({
      realizedPnlUsd: 0,
      wageredUsd: 100000,
      winRate: 0.1,
      tradeCount: 25,
      activeDays: 1,
      recent30dPnlUsd: -1000,
      recent30dTrades: 2,
      avgSpreadBps: 80,
    }),
  ]);
  assert.equal(ranked[0].categories.length, 1);
  assert.equal(ranked[0].categories[0].category, "CopyabilityPreferred");
  assert.equal(ranked[0].categories[0].confidence, "low");
});
