import assert from "node:assert/strict";
import test from "node:test";
import { extractPolymarketEventSlug, parseClobTokenIdsFromMarket } from "../src/lib/polymarket/gammaMarketResolution";

test("parses token ids from tokens array objects", () => {
  const a = "11111111111111111111111111111111111111111111111111111111111111111";
  const b = "22222222222222222222222222222222222222222222222222222222222222222";
  assert.deepEqual(
    parseClobTokenIdsFromMarket({
      tokens: [{ token_id: a, outcome: "Yes" }, { token_id: b, outcome: "No" }],
    }),
    [a, b],
  );
});

test("extracts event slug from market or nested event", () => {
  assert.equal(extractPolymarketEventSlug({ slug: "fed-decision-in-october" }), "fed-decision-in-october");
  assert.equal(
    extractPolymarketEventSlug({ event: { slug: "nested-event-slug" } }),
    "nested-event-slug",
  );
  assert.equal(
    extractPolymarketEventSlug({ events: [{ slug: "  first-slug  " }] }),
    "first-slug",
  );
});

test("prefers parent events slug over per-outcome market slug", () => {
  assert.equal(
    extractPolymarketEventSlug({
      slug: "will-nvidia-be-the-largest-company-in-the-world-by-market-cap-on-june-30-824",
      events: [{ slug: "largest-company-end-of-june-712", id: "57711" }],
    }),
    "largest-company-end-of-june-712",
  );
});
