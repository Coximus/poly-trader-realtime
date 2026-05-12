const GAMMA_API_BASE = "https://gamma-api.polymarket.com";
const CLOB_REST_BASE = "https://clob.polymarket.com";

/** Gamma returns JSON string arrays or real arrays for these fields. */
export function parseJsonStringArrayField(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry));
  }
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
    } catch {
      return [];
    }
  }
  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  if (trimmed.length > 0) return [trimmed];
  return [];
}

export function parseNumericOutcomePrices(value: unknown): number[] {
  const raw = parseJsonStringArrayField(value);
  return raw.map((s) => {
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  });
}

export function parseClobTokenIdsField(market: Record<string, unknown>): string[] {
  const direct = market.clobTokenIds ?? market.clob_token_ids;
  return parseJsonStringArrayField(direct);
}

/** CLOB token ids from Gamma `clobTokenIds` or structured `tokens[]` rows. */
/**
 * Human-readable outcome name for a CLOB token (e.g. "Yes" / "No") from Gamma `outcomes`
 * aligned with `clobTokenIds`. Returns null if the token is not listed or labels are missing.
 */
export function outcomeLabelForClobToken(market: Record<string, unknown>, tokenId: string): string | null {
  const tokens = parseClobTokenIdsFromMarket(market);
  const idx = tokens.indexOf(tokenId);
  if (idx < 0) return null;
  const outcomes = parseJsonStringArrayField(market.outcomes);
  if (idx >= outcomes.length) return null;
  const label = outcomes[idx]?.trim();
  return label.length > 0 ? label : null;
}

export function parseClobTokenIdsFromMarket(market: Record<string, unknown>): string[] {
  const fromField = parseClobTokenIdsField(market);
  if (fromField.length > 0) return fromField;
  const raw = market.tokens;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    const id = o.token_id ?? o.tokenId ?? o.asset_id ?? o.assetId;
    if (id !== undefined && id !== null && String(id).length > 0) {
      out.push(String(id));
    }
  }
  return out;
}

function normalizeProbabilityScalar(p: number): number {
  if (!Number.isFinite(p)) return NaN;
  if (p > 1 && p <= 100) return p / 100;
  if (p > 100) return 1;
  return p;
}

function hasClosedTime(market: Record<string, unknown>): boolean {
  const t = market.closedTime ?? market.closed_time;
  if (t === null || t === undefined) return false;
  if (typeof t === "string") return t.length > 0;
  if (typeof t === "number") return Number.isFinite(t) && t > 0;
  return Boolean(t);
}

export function isClosedMarket(market: Record<string, unknown>): boolean {
  if (market.closed === true) return true;
  if (market.closed === "true") return true;
  if (hasClosedTime(market)) return true;
  if (market.archived === true) return true;
  return false;
}

/**
 * For a **closed** Gamma market, picks the winning CLOB token from outcomePrices (argmax).
 * Always returns null while the market is still open — live sports (and other events) can show
 * near 0/1 implied prices long before official resolution; that is not a settlement signal.
 */
export function winningClobTokenIdFromClosedGammaMarket(market: Record<string, unknown>): string | null {
  const tokens = parseClobTokenIdsFromMarket(market);
  const rawPrices = parseNumericOutcomePrices(market.outcomePrices ?? market.outcome_prices);
  const prices = rawPrices.map(normalizeProbabilityScalar);
  const n = Math.min(tokens.length, prices.length);
  if (n < 2) return null;
  let bestIdx = 0;
  let best = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = prices[i];
    if (!Number.isFinite(p)) continue;
    if (p > best) {
      best = p;
      bestIdx = i;
    }
  }
  if (!Number.isFinite(best)) return null;

  const finitePrices = prices.slice(0, n).filter(Number.isFinite);
  if (finitePrices.length < 2) return null;
  const sorted = [...finitePrices].sort((a, b) => b - a);
  if (sorted[0] - sorted[1] <= 0.02) return null;

  if (!isClosedMarket(market)) {
    return null;
  }
  return tokens[bestIdx] ?? null;
}

async function fetchGammaMarketsList(url: string): Promise<Record<string, unknown>[]> {
  const response = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" });
  if (!response.ok) return [];
  const body: unknown = await response.json();
  if (!Array.isArray(body)) return [];
  return body.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
}

export async function fetchConditionIdByClobToken(tokenId: string): Promise<string | null> {
  try {
    const response = await fetch(`${CLOB_REST_BASE}/markets-by-token/${encodeURIComponent(tokenId)}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { condition_id?: string };
    return typeof body.condition_id === "string" && body.condition_id.length > 0 ? body.condition_id : null;
  } catch {
    return null;
  }
}

export function parseGammaConditionId(market: Record<string, unknown>): string | null {
  const c = market.conditionId ?? market.condition_id;
  if (typeof c === "string" && c.trim().length > 0) return c.trim();
  return null;
}

/**
 * Scheduled market end from Gamma (not the same as oracle resolution time). Used for “long horizon” heuristics.
 */
export function parseGammaMarketEndDateMs(market: Record<string, unknown>): number | null {
  const raw = market.endDate ?? market.end_date_iso ?? market.endDateIso ?? market.end_date;
  if (typeof raw === "string" && raw.length > 0) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  return null;
}

function pickMarketForToken(
  rows: Record<string, unknown>[],
  tokenId: string,
): Record<string, unknown> | null {
  const match = rows.find((row) => parseClobTokenIdsFromMarket(row).includes(tokenId));
  return match ?? null;
}

export async function fetchGammaMarketForClobToken(tokenId: string): Promise<Record<string, unknown> | null> {
  const urlByToken = new URL(`${GAMMA_API_BASE}/markets`);
  urlByToken.searchParams.set("limit", "25");
  urlByToken.searchParams.append("clob_token_ids", tokenId);

  let rows = await fetchGammaMarketsList(urlByToken.toString());
  let market = pickMarketForToken(rows, tokenId);

  if (!market) {
    const conditionId = await fetchConditionIdByClobToken(tokenId);
    if (conditionId) {
      const urlByCondition = new URL(`${GAMMA_API_BASE}/markets`);
      urlByCondition.searchParams.set("limit", "25");
      urlByCondition.searchParams.append("condition_ids", conditionId);
      rows = await fetchGammaMarketsList(urlByCondition.toString());
      market = pickMarketForToken(rows, tokenId);
    }
  }

  if (!market) return null;
  if (!parseClobTokenIdsFromMarket(market).includes(tokenId)) return null;
  return market;
}

/**
 * Slug for https://polymarket.com/event/{slug}
 *
 * Gamma `market.slug` is often a **per-outcome** slug (e.g. `...-824`) that does **not**
 * match a public `/event/` route. The browsable URL uses the **parent event** slug from
 * `events[0].slug` (or nested `event.slug`) when present — prefer those first.
 */
export function extractPolymarketEventSlug(market: Record<string, unknown>): string | null {
  const events = market.events;
  if (Array.isArray(events)) {
    for (const entry of events) {
      if (entry && typeof entry === "object") {
        const s = (entry as Record<string, unknown>).slug;
        if (typeof s === "string") {
          const t = s.trim();
          if (t.length >= 2) return t;
        }
      }
    }
  }
  const ev = market.event;
  if (ev && typeof ev === "object" && !Array.isArray(ev)) {
    const s = (ev as Record<string, unknown>).slug;
    if (typeof s === "string") {
      const t = s.trim();
      if (t.length >= 2) return t;
    }
  }
  const parent = market.parentEvent ?? market.parent_event;
  if (parent && typeof parent === "object" && !Array.isArray(parent)) {
    const s = (parent as Record<string, unknown>).slug;
    if (typeof s === "string") {
      const t = s.trim();
      if (t.length >= 2) return t;
    }
  }
  const rootEventSlug = market.eventSlug ?? market.event_slug;
  if (typeof rootEventSlug === "string") {
    const s = rootEventSlug.trim();
    if (s.length >= 2 && s.length < 400 && !/\s/.test(s)) return s;
  }
  const slug = market.slug;
  if (typeof slug === "string") {
    const s = slug.trim();
    if (s.length >= 2 && s.length < 400 && !/\s/.test(s)) return s;
  }
  return null;
}
