import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateProfitPercent,
  formatLastTrade,
  formatWallet,
  isFullWalletAddress,
  resolveWalletAddress,
  spreadClass,
} from "../src/lib/ui/traderTableUtils";
import { RankedTrader } from "../src/lib/types";

test("wallet formatting keeps start and end", () => {
  const full = "0x1234567890abcdef1234567890abcdef12345678";
  assert.equal(formatWallet(full), "0x1234...5678");
});

test("wallet validation only accepts full 0x address", () => {
  assert.equal(isFullWalletAddress("0x1234...5678"), false);
  assert.equal(isFullWalletAddress("0x1234567890abcdef1234567890abcdef12345678"), true);
});

test("resolves wallet from profile fields", () => {
  const trader = {
    profile: {
      id: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      address: "bad-id",
    },
  } as RankedTrader;
  assert.equal(resolveWalletAddress(trader), "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
});

test("formats last trade recency strings", () => {
  assert.equal(formatLastTrade(undefined), "No trade data");
  assert.equal(formatLastTrade(Date.now()), "Today");
  assert.equal(formatLastTrade(Date.now() - 24 * 60 * 60 * 1000), "1 day ago");
});

test("profit percent handles zero wagered", () => {
  assert.equal(calculateProfitPercent(100, 0), null);
  assert.equal(calculateProfitPercent(100, 200), 50);
});

test("spread classes map by thresholds", () => {
  assert.equal(spreadClass(undefined), "");
  assert.equal(spreadClass(0.01), "spread-tight");
  assert.equal(spreadClass(0.03), "spread-medium");
  assert.equal(spreadClass(0.08), "spread-wide");
});
