import { TraderProfile } from "@/lib/types";
import {
  activeDaysFromTrades,
  calculateWinRate,
  DataTrade,
  estimateRecentPnl,
  filterTradesInLastDays,
  getLastTradeAtMs,
  toTimestampMs,
} from "@/lib/polymarket/profileMetrics";

interface LeaderboardEntry {
  proxyWallet: string;
  pnl: number;
  vol: number;
}

export type LeaderboardTimePeriod = "DAY" | "WEEK" | "MONTH" | "ALL";
export type LeaderboardOrderBy = "PNL" | "VOL";

export interface TraderQueryOptions {
  timePeriod?: LeaderboardTimePeriod;
  orderBy?: LeaderboardOrderBy;
  limit?: number;
}

const DATA_API_BASE = "https://data-api.polymarket.com";
const cache = new Map<string, { expiresAt: number; profiles: TraderProfile[] }>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const numeric = Number(headerValue);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.round(numeric * 1000);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

async function fetchJson<T>(path: string): Promise<T> {
  const maxAttempts = 4;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetch(`${DATA_API_BASE}${path}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });

    if (response.ok) {
      return (await response.json()) as T;
    }

    if (response.status !== 429 || attempt === maxAttempts) {
      throw new Error(`Data API request failed: ${response.status} ${path}`);
    }

    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
    const fallbackBackoffMs = Math.min(10_000, 500 * 2 ** (attempt - 1));
    const jitterMs = Math.floor(Math.random() * 250);
    await sleep((retryAfterMs ?? fallbackBackoffMs) + jitterMs);
    lastError = new Error(`Data API rate limited: 429 ${path}`);
  }

  throw lastError ?? new Error(`Data API request failed after retries: ${path}`);
}

async function fetchTrades24hFromTrades(user: string, nowMs: number): Promise<number> {
  const startMs = nowMs - 24 * 60 * 60 * 1000;
  const limit = 500;
  let offset = 0;
  let count = 0;
  let observedAny = false;

  while (true) {
    const rows = await fetchJson<DataTrade[]>(
      `/trades?user=${encodeURIComponent(user)}&limit=${limit}&offset=${offset}&takerOnly=false`,
    );
    observedAny = observedAny || rows.length > 0;
    count += rows.filter((trade) => toTimestampMs(trade.timestamp) >= startMs).length;
    if (rows.length < limit) break;
    offset += limit;
    if (offset >= 5000) break;
  }

  // If we observed no trades at all, return 0 explicitly.
  if (!observedAny) return 0;
  return count;
}

async function fetchProfileForEntry(entry: LeaderboardEntry): Promise<TraderProfile> {
  const user = entry.proxyWallet;
  const now = Date.now();
  const trades = await fetchJson<DataTrade[]>(
    `/trades?user=${encodeURIComponent(user)}&limit=200&offset=0&takerOnly=false`,
  );
  const recentTrades = filterTradesInLastDays(trades, now, 30);
  const sampledTrades24h = recentTrades.filter((trade) => now - toTimestampMs(trade.timestamp) <= 24 * 60 * 60 * 1000).length;
  const trades24h = await fetchTrades24hFromTrades(user, now).catch(() => sampledTrades24h);

  return {
    id: user,
    address: user,
    realizedPnlUsd: entry.pnl ?? 0,
    wageredUsd: entry.vol ?? 0,
    winRate: calculateWinRate(trades),
    tradeCount: trades.length,
    activeDays: activeDaysFromTrades(trades),
    recent30dPnlUsd: estimateRecentPnl(recentTrades),
    recent30dTrades: recentTrades.length,
    trades24h,
    // We will replace this heuristic with actual spread lookups per market in a later phase.
    avgSpreadBps: 35,
    lastTradeAtMs: getLastTradeAtMs(trades),
  };
}

export async function fetchTraderProfiles(options: TraderQueryOptions = {}): Promise<TraderProfile[]> {
  const timePeriod = options.timePeriod ?? "DAY";
  const orderBy = options.orderBy ?? "PNL";
  const limit = Math.min(50, Math.max(1, options.limit ?? 50));
  const cacheKey = `${timePeriod}:${orderBy}:${limit}`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.profiles;
  }

  const leaderboardPath = `/v1/leaderboard?category=OVERALL&timePeriod=${timePeriod}&orderBy=${orderBy}&limit=${limit}&offset=0`;
  const leaderboard = await fetchJson<LeaderboardEntry[]>(leaderboardPath).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("429")) {
      // Cool down requests briefly when upstream rate-limits us.
      const cachedSnapshot = cache.get(cacheKey);
      if (cachedSnapshot) {
        cache.set(cacheKey, {
          profiles: cachedSnapshot.profiles,
          expiresAt: Date.now() + 2 * 60_000,
        });
      }
    }
    throw error;
  });

  const profiles = await Promise.all(
    leaderboard.map(async (entry) => {
      try {
        return await fetchProfileForEntry(entry);
      } catch {
        return {
          id: entry.proxyWallet,
          address: entry.proxyWallet,
          realizedPnlUsd: entry.pnl ?? 0,
          wageredUsd: entry.vol ?? 0,
          winRate: 0.5,
          tradeCount: 0,
          activeDays: 0,
          recent30dPnlUsd: 0,
          recent30dTrades: 0,
          trades24h: 0,
          avgSpreadBps: 45,
          lastTradeAtMs: undefined,
        } satisfies TraderProfile;
      }
    }),
  );

  cache.set(cacheKey, { profiles, expiresAt: now + 60_000 });
  return profiles;
}

/**
 * Builds a {@link TraderProfile} for an address that may not appear on the current leaderboard slice (same trade
 * fetch path as leaderboard profiles). Used when copy-trading polls wallets matched by on-chain selection policy.
 */
export async function fetchTraderProfileForWallet(address: string): Promise<TraderProfile> {
  const user = address.toLowerCase();
  const now = Date.now();
  const trades = await fetchJson<DataTrade[]>(
    `/trades?user=${encodeURIComponent(user)}&limit=200&offset=0&takerOnly=false`,
  );
  const recentTrades = filterTradesInLastDays(trades, now, 30);
  const totalVol = trades.reduce((sum, trade) => sum + trade.price * trade.size, 0);
  const pnlEstimate = estimateRecentPnl(recentTrades);
  const sampledTrades24h = recentTrades.filter(
    (trade) => now - toTimestampMs(trade.timestamp) <= 24 * 60 * 60 * 1000,
  ).length;
  const trades24h = await fetchTrades24hFromTrades(user, now).catch(() => sampledTrades24h);

  return {
    id: user,
    address: user,
    realizedPnlUsd: pnlEstimate,
    wageredUsd: Math.max(totalVol, 1e-6),
    winRate: calculateWinRate(trades),
    tradeCount: trades.length,
    activeDays: activeDaysFromTrades(trades),
    recent30dPnlUsd: estimateRecentPnl(recentTrades),
    recent30dTrades: recentTrades.length,
    trades24h,
    avgSpreadBps: 35,
    lastTradeAtMs: getLastTradeAtMs(trades),
  };
}
