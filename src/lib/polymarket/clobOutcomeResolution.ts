const CLOB_REST_BASE = "https://clob.polymarket.com";

export interface ClobBinaryTokenPair {
  primaryTokenId: string;
  secondaryTokenId: string;
  conditionId?: string;
}

export async function fetchClobBinaryTokenPair(tokenId: string): Promise<ClobBinaryTokenPair | null> {
  try {
    const response = await fetch(`${CLOB_REST_BASE}/markets-by-token/${encodeURIComponent(tokenId)}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      primary_token_id?: string;
      secondary_token_id?: string;
      condition_id?: string;
    };
    const a = body.primary_token_id;
    const b = body.secondary_token_id;
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return null;
    return {
      primaryTokenId: a,
      secondaryTokenId: b,
      conditionId: typeof body.condition_id === "string" ? body.condition_id : undefined,
    };
  } catch {
    return null;
  }
}

async function fetchClobSidePrice(tokenId: string, side: "BUY" | "SELL"): Promise<number | undefined> {
  try {
    const url = new URL(`${CLOB_REST_BASE}/price`);
    url.searchParams.set("token_id", tokenId);
    url.searchParams.set("side", side);
    const response = await fetch(url.toString(), { headers: { Accept: "application/json" }, cache: "no-store" });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { price?: string };
    const n = body.price !== undefined ? Number(body.price) : NaN;
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Best bid (BUY side) and best ask (SELL side) from the CLOB price endpoint.
 */
export async function fetchClobBidAsk(tokenId: string): Promise<{ bid?: number; ask?: number }> {
  const [bid, ask] = await Promise.all([
    fetchClobSidePrice(tokenId, "BUY"),
    fetchClobSidePrice(tokenId, "SELL"),
  ]);
  return { bid, ask };
}

/**
 * Infer whether this outcome token is trading like a loser (~0) or winner (~1).
 * Returns null when the book does not look settled.
 * Open markets often quote long shots near 0 with a tight spread — callers must not treat
 * a `0`/`1` result as final resolution unless Gamma (or another source) marks the market closed.
 */
export function inferBinaryTokenSettlementFromBidAsk(bid?: number, ask?: number): 0 | 1 | null {
  if (bid === undefined || ask === undefined) return null;
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  const lo = Math.min(bid, ask);
  const hi = Math.max(bid, ask);
  const mid = (bid + ask) / 2;
  if (hi - lo > 0.4) return null;
  if (mid <= 0.06 && hi <= 0.12) return 0;
  if (mid >= 0.94 && lo >= 0.88) return 1;
  return null;
}
