import assert from "node:assert/strict";
import test from "node:test";
import { inferBinaryTokenSettlementFromBidAsk } from "../src/lib/polymarket/clobOutcomeResolution";

test("infers losing token from near-zero CLOB quotes", () => {
  assert.equal(inferBinaryTokenSettlementFromBidAsk(0.002, 0.06), 0);
});

test("infers winning token from near-one CLOB quotes", () => {
  assert.equal(inferBinaryTokenSettlementFromBidAsk(0.991, 0.999), 1);
});

test("returns null when quotes are mid-market", () => {
  assert.equal(inferBinaryTokenSettlementFromBidAsk(0.42, 0.48), null);
});

test("returns null when spread is very wide", () => {
  assert.equal(inferBinaryTokenSettlementFromBidAsk(0.01, 0.95), null);
});
