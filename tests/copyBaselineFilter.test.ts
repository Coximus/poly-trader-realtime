import assert from "node:assert/strict";
import test from "node:test";
import { filterFreshEventsForRuleCopy } from "../src/lib/activity/copyBaselineFilter";
import { MarketTradeEvent } from "../src/lib/types";

function evt(id: string, trader: string): MarketTradeEvent {
  return {
    id,
    traderAddress: trader,
    market: "m",
    side: "BUY",
    price: 0.5,
    size: 1,
    timestamp: new Date().toISOString(),
    assetId: `asset-${id}`,
  };
}

test("first batch for a trader is excluded from rule copy", () => {
  const baseline = new Set<string>();
  const fresh = [evt("1", "0xaaa"), evt("2", "0xaaa")];
  const forCopy = filterFreshEventsForRuleCopy(fresh, baseline);
  assert.equal(forCopy.length, 0);
  assert.ok(baseline.has("0xaaa"));
});

test("after baseline, same trader events are eligible for rule copy", () => {
  const baseline = new Set<string>(["0xaaa"]);
  const fresh = [evt("3", "0xaaa")];
  const forCopy = filterFreshEventsForRuleCopy(fresh, baseline);
  assert.equal(forCopy.length, 1);
  assert.equal(forCopy[0].id, "3");
});

test("mixed batch: only baseline-pending traders are filtered out", () => {
  const baseline = new Set<string>(["0xaaa"]);
  const fresh = [evt("a", "0xaaa"), evt("b", "0xbbb"), evt("c", "0xbbb")];
  const forCopy = filterFreshEventsForRuleCopy(fresh, baseline);
  assert.deepEqual(
    forCopy.map((e) => e.id),
    ["a"],
  );
  assert.ok(baseline.has("0xbbb"));
});
