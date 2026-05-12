export type MarketCategory =
  | "Crypto"
  | "Sports"
  | "Politics"
  | "Macro"
  | "Tech"
  | "Culture"
  | "Other";

function containsAny(text: string, terms: readonly string[]): boolean {
  return terms.some((t) => text.includes(t));
}

/**
 * Best-effort category inference for portfolio analytics.
 * Uses market title/question/slug keywords and falls back to "Other".
 */
export function inferMarketCategory(input: {
  market?: string;
  eventSlug?: string;
  question?: string;
}): MarketCategory {
  const text = `${input.market ?? ""} ${input.eventSlug ?? ""} ${input.question ?? ""}`.toLowerCase();

  if (
    containsAny(text, [
      "bitcoin",
      "btc",
      "ethereum",
      "eth",
      "solana",
      "sol",
      "crypto",
      "up or down",
      "memecoin",
      "token",
      "defi",
    ])
  ) {
    return "Crypto";
  }
  if (
    containsAny(text, [
      "fc",
      "vs",
      "premier league",
      "nba",
      "nfl",
      "mlb",
      "champions league",
      "epl",
      "la liga",
      "serie a",
      "goal",
      "match",
    ])
  ) {
    return "Sports";
  }
  if (containsAny(text, ["election", "president", "senate", "congress", "vote", "policy", "politics"])) {
    return "Politics";
  }
  if (
    containsAny(text, [
      "fed",
      "inflation",
      "cpi",
      "gdp",
      "recession",
      "interest rate",
      "unemployment",
      "treasury",
    ])
  ) {
    return "Macro";
  }
  if (containsAny(text, ["ai", "openai", "nvidia", "apple", "tesla", "meta", "google", "microsoft", "tech"])) {
    return "Tech";
  }
  if (containsAny(text, ["movie", "music", "celebrity", "oscar", "grammy", "culture", "tv", "show"])) {
    return "Culture";
  }
  return "Other";
}
