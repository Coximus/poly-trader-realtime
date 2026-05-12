import assert from "node:assert/strict";
import test from "node:test";
import {
  activeDaysFromTrades,
  calculateWinRate,
  countTradesInLastHours,
  estimateRecentPnl,
  filterTradesInLastDays,
  getLastTradeAtMs,
  toTimestampMs,
  type DataTrade,
} from "../src/lib/polymarket/profileMetrics";

const now = Date.UTC(2026, 3, 30, 12, 0, 0); // 2026-04-30T12:00:00.000Z

function trade(overrides: Partial<DataTrade>): DataTrade {
  return {
    side: "BUY",
    size: 10,
    price: 0.5,
    timestamp: now,
    ...overrides,
  };
}

test("normalizes seconds and milliseconds timestamps", () => {
  const seconds = Math.floor(now / 1000);
  assert.equal(toTimestampMs(seconds), now);
  assert.equal(toTimestampMs(now), now);
});

test("calculates win rate from SELL ratio", () => {
  const trades = [trade({ side: "SELL" }), trade({ side: "BUY" }), trade({ side: "SELL" })];
  assert.equal(calculateWinRate(trades), 2 / 3);
  assert.equal(calculateWinRate([]), 0.5);
});

test("counts active days across normalized timestamps", () => {
  const day1Sec = Math.floor(Date.UTC(2026, 3, 29, 10, 0, 0) / 1000);
  const day2Ms = Date.UTC(2026, 3, 30, 10, 0, 0);
  const trades = [trade({ timestamp: day1Sec }), trade({ timestamp: day2Ms })];
  assert.equal(activeDaysFromTrades(trades), 2);
});

test("filters trades in last days window", () => {
  const inside = trade({ timestamp: now - 5 * 24 * 60 * 60 * 1000 });
  const outside = trade({ timestamp: now - 40 * 24 * 60 * 60 * 1000 });
  const filtered = filterTradesInLastDays([inside, outside], now, 30);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0], inside);
});

test("counts trades in last 24 hours", () => {
  const within = trade({ timestamp: now - 2 * 60 * 60 * 1000 });
  const older = trade({ timestamp: now - 30 * 60 * 60 * 1000 });
  const count = countTradesInLastHours([within, older], now, 24);
  assert.equal(count, 1);
});

test("estimates recent pnl from buy/sell notional", () => {
  const pnl = estimateRecentPnl([
    trade({ side: "BUY", size: 100, price: 0.4 }), // -40
    trade({ side: "SELL", size: 60, price: 0.9 }), // +54
  ]);
  assert.equal(pnl, 14);
});

test("gets latest trade timestamp in ms", () => {
  const olderSec = Math.floor((now - 10_000) / 1000);
  const newerMs = now - 1_000;
  const latest = getLastTradeAtMs([trade({ timestamp: olderSec }), trade({ timestamp: newerMs })]);
  assert.equal(latest, newerMs);
});
