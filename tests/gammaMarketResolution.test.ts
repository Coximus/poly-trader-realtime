import assert from "node:assert/strict";
import test from "node:test";
import {
  outcomeLabelForClobToken,
  parseClobTokenIdsField,
  parseGammaMarketEndDateMs,
  parseNumericOutcomePrices,
  winningClobTokenIdFromClosedGammaMarket,
} from "../src/lib/polymarket/gammaMarketResolution";

test("parseGammaMarketEndDateMs reads ISO string", () => {
  const ms = parseGammaMarketEndDateMs({ endDate: "2027-06-01T12:00:00.000Z" });
  assert.equal(ms, Date.parse("2027-06-01T12:00:00.000Z"));
});
test("parses clob token ids from JSON string or array", () => {
  const jsonString =
    '["11111111111111111111111111111111111111111111111111111111111111111","22222222222222222222222222222222222222222222222222222222222222222"]';
  assert.deepEqual(parseClobTokenIdsField({ clobTokenIds: jsonString }), [
    "11111111111111111111111111111111111111111111111111111111111111111",
    "22222222222222222222222222222222222222222222222222222222222222222",
  ]);
  assert.deepEqual(parseClobTokenIdsField({ clobTokenIds: ["a", "b"] }), ["a", "b"]);
});

test("parses outcome prices for winner selection", () => {
  assert.deepEqual(parseNumericOutcomePrices('["0.02", "0.98"]'), [0.02, 0.98]);
});

test("outcomeLabelForClobToken maps token index to Gamma outcomes", () => {
  const yes = "11111111111111111111111111111111111111111111111111111111111111111";
  const no = "22222222222222222222222222222222222222222222222222222222222222222";
  const market = {
    clobTokenIds: JSON.stringify([yes, no]),
    outcomes: JSON.stringify(["Yes", "No"]),
  };
  assert.equal(outcomeLabelForClobToken(market, yes), "Yes");
  assert.equal(outcomeLabelForClobToken(market, no), "No");
  assert.equal(outcomeLabelForClobToken(market, "999"), null);
});

test("returns winning token when market is closed and one price dominates", () => {
  const yes = "11111111111111111111111111111111111111111111111111111111111111111";
  const no = "22222222222222222222222222222222222222222222222222222222222222222";
  const winner = winningClobTokenIdFromClosedGammaMarket({
    closed: true,
    clobTokenIds: JSON.stringify([yes, no]),
    outcomePrices: JSON.stringify(["0.001", "0.999"]),
  });
  assert.equal(winner, no);
});

test("returns null when market not closed and prices are not extreme", () => {
  const yes = "11111111111111111111111111111111111111111111111111111111111111111";
  const no = "22222222222222222222222222222222222222222222222222222222222222222";
  const winner = winningClobTokenIdFromClosedGammaMarket({
    closed: false,
    clobTokenIds: JSON.stringify([yes, no]),
    outcomePrices: JSON.stringify(["0.45", "0.55"]),
  });
  assert.equal(winner, null);
});

test("returns null when market not closed even if prices look like final settlement (live blowout)", () => {
  const rom = "11111111111111111111111111111111111111111111111111111111111111111";
  const fio = "22222222222222222222222222222222222222222222222222222222222222222";
  const winner = winningClobTokenIdFromClosedGammaMarket({
    closed: false,
    clobTokenIds: JSON.stringify([rom, fio]),
    outcomePrices: JSON.stringify(["0.999", "0.001"]),
  });
  assert.equal(winner, null);
});

test("returns null when prices not decisive", () => {
  const yes = "11111111111111111111111111111111111111111111111111111111111111111";
  const no = "22222222222222222222222222222222222222222222222222222222222222222";
  const winner = winningClobTokenIdFromClosedGammaMarket({
    closed: true,
    clobTokenIds: JSON.stringify([yes, no]),
    outcomePrices: JSON.stringify(["0.5", "0.5"]),
  });
  assert.equal(winner, null);
});

test("uses min length when token and price arrays differ in length", () => {
  const a = "11111111111111111111111111111111111111111111111111111111111111111";
  const b = "22222222222222222222222222222222222222222222222222222222222222222";
  const winner = winningClobTokenIdFromClosedGammaMarket({
    closed: true,
    clobTokenIds: JSON.stringify([a, b]),
    outcomePrices: JSON.stringify(["0.01", "0.99", "0"]),
  });
  assert.equal(winner, b);
});

test("treats closedTime as closed even when closed flag missing", () => {
  const yes = "11111111111111111111111111111111111111111111111111111111111111111";
  const no = "22222222222222222222222222222222222222222222222222222222222222222";
  const winner = winningClobTokenIdFromClosedGammaMarket({
    closed: false,
    closedTime: "2026-01-01T00:00:00Z",
    clobTokenIds: JSON.stringify([yes, no]),
    outcomePrices: JSON.stringify(["0", "1"]),
  });
  assert.equal(winner, no);
});
