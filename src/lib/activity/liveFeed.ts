import { MarketTradeEvent, TraderProfile } from "@/lib/types";
import { filterFreshEventsForRuleCopy } from "@/lib/activity/copyBaselineFilter";
import { persistEvents, persistQuoteUpdates } from "@/lib/activity/activityStore";
import { getTrackedWallets, refreshTrackedWallets as refreshOnchainTrackedWallets, startWalletActivityMonitor } from "@/lib/onchain/walletActivityMonitor";
import { fetchTraderProfileForWallet, fetchTraderProfiles } from "@/lib/polymarket/restClient";
import { toTimestampMs } from "@/lib/polymarket/profileMetrics";
import {
  pollPaperMarketResolutionsFromGamma,
  processCopyRules,
  settlePaperMarketResolution,
  sweepAllPaperMarketResolutionsFromGamma,
} from "@/lib/strategy/ruleEngine";
import type { PositionRecord } from "@/lib/trading/types";
import { markForUnrealizedPnl, unrealizedPnlUsd } from "@/lib/trading/positionMarkPnl";

const history: MarketTradeEvent[] = [];
let started = false;
let syncing = false;
const seenEventIds = new Set<string>();
/** Traders whose first activity batch was used only to seed state — no rule copy on that batch. */
const tradersCopyBaselineComplete = new Set<string>();
let trackedTraders: string[] = [];
/** Wallets polled each ingest tick for `/activity` (prioritizes on-chain selection, then leaderboard; capped). */
let activityPollAddresses: string[] = [];
let traderProfilesByAddress = new Map<string, TraderProfile>();
const DATA_API_BASE = "https://data-api.polymarket.com";
const CLOB_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const CLOB_REST_BASE = "https://clob.polymarket.com";
const quoteByAsset = new Map<
  string,
  { bestBid?: number; bestAsk?: number; spread?: number; feeRateBps?: number; updatedAt: number }
>();
/** Subscribers notified when best bid/ask (or spread) changes for any asset. */
const quoteBookListeners = new Set<(changedAssetIds: readonly string[]) => void>();
const pendingQuoteNotifyAssetIds = new Set<string>();
let quoteNotifyFlushTimer: ReturnType<typeof setTimeout> | null = null;
const QUOTE_NOTIFY_FLUSH_MS = 80;

const lastPersistedQuoteAtByAsset = new Map<string, number>();
const subscribedAssetIds = new Set<string>();
let wsStarted = false;
let wsConnection: WebSocket | null = null;
let wsHeartbeat: ReturnType<typeof setInterval> | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let lastIngestAt: string | null = null;
let lastIngestError: string | null = null;
let lastTrackedRefreshAt: string | null = null;
let trackedRefreshError: string | null = null;
let wsReconnectCount = 0;
let totalIngestedEvents = 0;

interface UserActivityRow {
  proxyWallet: string;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  timestamp: number;
  title?: string;
  conditionId?: string;
  transactionHash?: string;
  asset?: string;
}

interface ClobMessage {
  event_type?: string;
  type?: string;
  asset_id?: string;
  best_bid?: string;
  best_ask?: string;
  spread?: string;
  fee_rate_bps?: string;
  market?: string;
  winning_asset_id?: string;
  assets_ids?: string[];
  asset_ids?: string[];
  condition_id?: string;
  data?: unknown;
  payload?: unknown;
  price_changes?: Array<{ asset_id?: string; best_bid?: string; best_ask?: string }>;
}

function flattenClobMessage(message: ClobMessage): Record<string, unknown> {
  const base = message as unknown as Record<string, unknown>;
  const nested = base.data ?? base.payload;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return { ...base, ...(nested as Record<string, unknown>) };
  }
  return base;
}

function buildEventId(row: UserActivityRow): string {
  return [
    row.transactionHash ?? "no-tx",
    row.conditionId ?? "no-market",
    row.timestamp,
    row.proxyWallet,
    row.side,
    row.size,
    row.price,
  ].join(":");
}

async function fetchUserActivity(user: string): Promise<UserActivityRow[]> {
  const response = await fetch(
    `${DATA_API_BASE}/activity?user=${encodeURIComponent(user)}&type=TRADE&limit=50&offset=0`,
    { headers: { Accept: "application/json" }, cache: "no-store" },
  );
  if (!response.ok) return [];
  return (await response.json()) as UserActivityRow[];
}

function toEvents(rows: UserActivityRow[]): MarketTradeEvent[] {
  return rows.map((row) => {
    const quote = row.asset ? quoteByAsset.get(row.asset) : undefined;
    const timestampMs = toTimestampMs(row.timestamp);
    return {
      id: buildEventId(row),
      traderAddress: row.proxyWallet,
      market: row.title ?? row.conditionId ?? "Unknown market",
      side: row.side,
      price: row.price,
      size: row.size,
      timestamp: new Date(timestampMs).toISOString(),
      conditionId:
        typeof row.conditionId === "string" && row.conditionId.length > 0 ? row.conditionId : undefined,
      assetId: row.asset,
      bestBid: quote?.bestBid,
      bestAsk: quote?.bestAsk,
      spread: quote?.spread,
      feeRateBps: quote?.feeRateBps,
    };
  });
}

function parseMaybeNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function flushQuoteBookNotifications(): void {
  quoteNotifyFlushTimer = null;
  if (pendingQuoteNotifyAssetIds.size === 0) return;
  const batch = [...pendingQuoteNotifyAssetIds];
  pendingQuoteNotifyAssetIds.clear();
  for (const listener of quoteBookListeners) {
    try {
      listener(batch);
    } catch {
      // Listener errors must not break quote ingestion.
    }
  }
}

function scheduleQuoteBookNotify(assetId: string): void {
  pendingQuoteNotifyAssetIds.add(assetId);
  if (quoteNotifyFlushTimer !== null) return;
  quoteNotifyFlushTimer = setTimeout(flushQuoteBookNotifications, QUOTE_NOTIFY_FLUSH_MS);
}

/** Subscribe to debounced batches of asset ids whose bid/ask book changed. Returns unsubscribe. */
export function subscribeQuoteBookUpdates(listener: (changedAssetIds: readonly string[]) => void): () => void {
  quoteBookListeners.add(listener);
  return () => {
    quoteBookListeners.delete(listener);
  };
}

function upsertQuote(assetId: string, patch: Partial<(typeof quoteByAsset extends Map<any, infer V> ? V : never)>): void {
  const existing = quoteByAsset.get(assetId) ?? { updatedAt: Date.now() };
  const next = {
    ...existing,
    ...patch,
    updatedAt: Date.now(),
  };
  quoteByAsset.set(assetId, next);

  const bookChanged =
    patch.bestBid !== undefined || patch.bestAsk !== undefined || patch.spread !== undefined;
  if (bookChanged) {
    scheduleQuoteBookNotify(assetId);
  }

  // Persist quote history for replay with per-asset throttling to reduce write volume.
  const now = Date.now();
  const lastPersisted = lastPersistedQuoteAtByAsset.get(assetId) ?? 0;
  const changed =
    patch.bestBid !== undefined ||
    patch.bestAsk !== undefined ||
    patch.spread !== undefined ||
    patch.feeRateBps !== undefined;
  if (!changed || now - lastPersisted < 1000) return;
  lastPersistedQuoteAtByAsset.set(assetId, now);
  void persistQuoteUpdates([
    {
      assetId,
      bestBid: next.bestBid,
      bestAsk: next.bestAsk,
      spread: next.spread,
      feeRateBps: next.feeRateBps,
      timestampMs: now,
    },
  ]).catch(() => {
    // Keep ingestion resilient if quote persistence fails.
  });
}

function handleClobMessage(message: ClobMessage): void {
  const msg = flattenClobMessage(message);
  const eventType = (msg.event_type ?? msg.type) as string | undefined;

  if (eventType === "market_resolved") {
    const winning = typeof msg.winning_asset_id === "string" ? msg.winning_asset_id : undefined;
    let assetIds: string[] = [];
    if (Array.isArray(msg.assets_ids)) {
      assetIds = msg.assets_ids.filter((id): id is string => typeof id === "string");
    } else if (Array.isArray(msg.asset_ids)) {
      assetIds = msg.asset_ids.filter((id): id is string => typeof id === "string");
    }
    const conditionId =
      typeof msg.market === "string"
        ? msg.market
        : typeof msg.condition_id === "string"
          ? msg.condition_id
          : undefined;
    if (winning && assetIds.length > 0) {
      void settlePaperMarketResolution({
        winningTokenId: winning,
        assetIds,
        source: "websocket",
        conditionId,
      });
    }
    return;
  }

  if (eventType === "best_bid_ask" && typeof msg.asset_id === "string" && msg.asset_id) {
    upsertQuote(msg.asset_id, {
      bestBid: parseMaybeNumber(msg.best_bid),
      bestAsk: parseMaybeNumber(msg.best_ask),
      spread: parseMaybeNumber(msg.spread),
    });
    return;
  }

  if (eventType === "last_trade_price" && typeof msg.asset_id === "string" && msg.asset_id) {
    upsertQuote(msg.asset_id, {
      feeRateBps: parseMaybeNumber(msg.fee_rate_bps),
    });
    return;
  }

  if (eventType === "price_change" && Array.isArray(msg.price_changes)) {
    for (const change of msg.price_changes) {
      if (!change || typeof change !== "object") continue;
      const c = change as { asset_id?: string; best_bid?: string; best_ask?: string };
      if (!c.asset_id) continue;
      const bestBid = parseMaybeNumber(c.best_bid);
      const bestAsk = parseMaybeNumber(c.best_ask);
      upsertQuote(c.asset_id, {
        bestBid,
        bestAsk,
        spread:
          bestBid !== undefined && bestAsk !== undefined ? Math.max(0, bestAsk - bestBid) : undefined,
      });
    }
  }
}

function sendSubscribeForAssets(assetIds: string[]): void {
  if (!wsConnection || wsConnection.readyState !== WebSocket.OPEN || assetIds.length === 0) return;
  wsConnection.send(
    JSON.stringify({
      assets_ids: assetIds,
      type: "market",
      custom_feature_enabled: true,
      operation: "subscribe",
    }),
  );
}

function restartWebSocketLater(): void {
  if (wsReconnectTimer) return;
  wsReconnectCount += 1;
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    startClobEnrichment();
  }, 5000);
}

function startClobEnrichment(): void {
  if (wsStarted) return;
  wsStarted = true;

  if (typeof WebSocket === "undefined") {
    return;
  }

  try {
    wsConnection = new WebSocket(CLOB_WS_URL);
  } catch {
    wsStarted = false;
    restartWebSocketLater();
    return;
  }

  wsConnection.addEventListener("open", () => {
    if (subscribedAssetIds.size > 0) {
      sendSubscribeForAssets(Array.from(subscribedAssetIds));
    }

    wsHeartbeat = setInterval(() => {
      if (wsConnection?.readyState === WebSocket.OPEN) {
        wsConnection.send("PING");
      }
    }, 10_000);
  });

  wsConnection.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    if (event.data === "PONG") return;
    try {
      handleClobMessage(JSON.parse(event.data) as ClobMessage);
    } catch {
      // Ignore malformed payloads.
    }
  });

  wsConnection.addEventListener("close", () => {
    if (wsHeartbeat) {
      clearInterval(wsHeartbeat);
      wsHeartbeat = null;
    }
    wsStarted = false;
    wsConnection = null;
    restartWebSocketLater();
  });

  wsConnection.addEventListener("error", () => {
    wsConnection?.close();
  });
}

async function enrichQuotesFallback(assetIds: string[]): Promise<void> {
  const sampled = assetIds.slice(0, 30);
  await Promise.all(
    sampled.map(async (assetId) => {
      try {
        const [buy, sell] = await Promise.all([
          fetch(`${CLOB_REST_BASE}/price?token_id=${encodeURIComponent(assetId)}&side=BUY`, {
            cache: "no-store",
          }),
          fetch(`${CLOB_REST_BASE}/price?token_id=${encodeURIComponent(assetId)}&side=SELL`, {
            cache: "no-store",
          }),
        ]);
        if (!buy.ok || !sell.ok) return;
        const buyJson = (await buy.json()) as { price?: string };
        const sellJson = (await sell.json()) as { price?: string };
        const bestBid = parseMaybeNumber(buyJson.price);
        const bestAsk = parseMaybeNumber(sellJson.price);
        upsertQuote(assetId, {
          bestBid,
          bestAsk,
          spread:
            bestBid !== undefined && bestAsk !== undefined ? Math.max(0, bestAsk - bestBid) : undefined,
        });
      } catch {
        // Ignore fallback quote failures.
      }
    }),
  );
}

export interface OpenPositionQuoteRow {
  tokenId: string;
  bestBid?: number;
  bestAsk?: number;
  mark?: number;
  updatedAt?: number;
  unrealizedPnlUsd?: number;
  hasQuote: boolean;
}

/** Subscribe CLOB market channel for tokens so websocket fills `quoteByAsset`. */
export function syncOpenPositionQuoteSubscriptions(tokenIds: string[]): void {
  const unique = [...new Set(tokenIds.filter((id): id is string => Boolean(id)))];
  const newAssetIds = unique.filter((id) => !subscribedAssetIds.has(id));
  for (const id of newAssetIds) {
    subscribedAssetIds.add(id);
  }
  if (newAssetIds.length > 0) {
    sendSubscribeForAssets(newAssetIds);
    if (!wsConnection || wsConnection.readyState !== WebSocket.OPEN) {
      void enrichQuotesFallback(newAssetIds);
    }
  }
}

/** Best-effort REST refresh when book is missing or older than `staleMs`. */
export async function primeQuotesForAssetsIfStale(
  assetIds: string[],
  options?: { staleMs?: number; maxRest?: number },
): Promise<void> {
  const staleMs = options?.staleMs ?? 4000;
  const maxRest = options?.maxRest ?? 24;
  const unique = [...new Set(assetIds.filter(Boolean))];
  const now = Date.now();
  const stale: string[] = [];
  for (const id of unique) {
    const q = quoteByAsset.get(id);
    const ts = q?.updatedAt ?? 0;
    const hasBook = q?.bestBid !== undefined || q?.bestAsk !== undefined;
    if (!hasBook || now - ts > staleMs) {
      stale.push(id);
    }
  }
  if (stale.length > 0) {
    await enrichQuotesFallback(stale.slice(0, maxRest));
  }
}

export function buildOpenPositionQuoteRows(positions: PositionRecord[]): OpenPositionQuoteRow[] {
  return positions.map((p) => {
    const q = quoteByAsset.get(p.tokenId);
    const book = q ? { bestBid: q.bestBid, bestAsk: q.bestAsk } : undefined;
    const mark = markForUnrealizedPnl(p.side, book);
    const upnl = unrealizedPnlUsd(p.side, p.size, p.averagePrice, mark);
    return {
      tokenId: p.tokenId,
      bestBid: q?.bestBid,
      bestAsk: q?.bestAsk,
      mark,
      updatedAt: q?.updatedAt,
      unrealizedPnlUsd: upnl,
      hasQuote: mark !== undefined,
    };
  });
}

function buildActivityPollAddresses(monitored: string[], leaderboardAddresses: string[]): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const raw of monitored) {
    const a = raw.toLowerCase();
    if (seen.has(a)) continue;
    seen.add(a);
    ordered.push(a);
  }
  for (const raw of leaderboardAddresses) {
    const a = raw.toLowerCase();
    if (seen.has(a)) continue;
    seen.add(a);
    ordered.push(a);
  }
  return ordered.slice(0, 50);
}

async function ingestTick(): Promise<void> {
  const poll = activityPollAddresses.length > 0 ? activityPollAddresses : trackedTraders;
  if (syncing || poll.length === 0) return;
  syncing = true;

  try {
    const perUser = await Promise.all(poll.map((user) => fetchUserActivity(user)));
    const rows = perUser.flat();
    const newAssetIds = rows
      .map((row) => row.asset)
      .filter((assetId): assetId is string => Boolean(assetId && !subscribedAssetIds.has(assetId)));

    if (newAssetIds.length > 0) {
      for (const assetId of newAssetIds) {
        subscribedAssetIds.add(assetId);
      }
      sendSubscribeForAssets(newAssetIds);
      if (!wsConnection || wsConnection.readyState !== WebSocket.OPEN) {
        await enrichQuotesFallback(newAssetIds);
      }
    }

    const fresh = toEvents(rows).filter((event) => !seenEventIds.has(event.id));
    if (fresh.length === 0) return;

    for (const event of fresh) {
      seenEventIds.add(event.id);
    }

    history.unshift(...fresh.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)));
    if (history.length > 2000) {
      history.length = 2000;
    }
    await persistEvents(fresh);
    const forRuleCopy = filterFreshEventsForRuleCopy(fresh, tradersCopyBaselineComplete);
    await processCopyRules(forRuleCopy, traderProfilesByAddress);
    totalIngestedEvents += fresh.length;
    lastIngestAt = new Date().toISOString();
    lastIngestError = null;
  } catch (error) {
    lastIngestError = error instanceof Error ? error.message : "Unknown ingest error";
  } finally {
    syncing = false;
  }
}

export function startLiveFeed(): void {
  if (started) return;
  started = true;

  startWalletActivityMonitor();
  void refreshOnchainTrackedWallets().then(() => void refreshTrackedTraders());
  startClobEnrichment();
  void refreshTrackedTraders();
  void ingestTick();
  setInterval(() => {
    void ingestTick();
  }, 4000);
  setInterval(() => {
    void refreshTrackedTraders();
  }, 60_000);
  void pollPaperMarketResolutionsFromGamma();
  setTimeout(() => {
    void sweepAllPaperMarketResolutionsFromGamma({
      maxTokens: 25_000,
      batchSize: 12,
      pauseMs: 60,
    }).catch(() => {
      // Background sweep is best-effort; errors are surfaced via open-position count if persistent.
    });
  }, 5_000);
  setInterval(() => {
    void pollPaperMarketResolutionsFromGamma();
  }, 60_000);
}

export async function refreshTrackedTraders(): Promise<void> {
  try {
    const monitored = getTrackedWallets();
    const leaderboard = await fetchTraderProfiles();
    const byLower = new Map(leaderboard.map((p) => [p.address.toLowerCase(), p]));

    const mergedProfiles: TraderProfile[] = [];
    const mergedSeen = new Set<string>();

    if (monitored.length > 0) {
      for (const addr of monitored) {
        const low = addr.toLowerCase();
        if (mergedSeen.has(low)) continue;
        mergedSeen.add(low);
        const existing = byLower.get(low);
        mergedProfiles.push(existing ?? (await fetchTraderProfileForWallet(low)));
      }
    }

    for (const p of leaderboard) {
      const low = p.address.toLowerCase();
      if (mergedSeen.has(low)) continue;
      mergedSeen.add(low);
      mergedProfiles.push(p);
    }

    trackedTraders = mergedProfiles.map((p) => p.address);
    traderProfilesByAddress = new Map(mergedProfiles.map((p) => [p.address, p]));
    activityPollAddresses = buildActivityPollAddresses(monitored, leaderboard.map((p) => p.address));
    lastTrackedRefreshAt = new Date().toISOString();
    trackedRefreshError = null;
  } catch (error) {
    // Keep prior tracked list on fetch failures.
    const detail = error instanceof Error ? error.message : "Unknown error";
    trackedRefreshError = `Failed to refresh tracked traders: ${detail}`;
  }
}

export function getRecentActivity(limit = 40, traders?: string[]): MarketTradeEvent[] {
  if (!traders || traders.length === 0) {
    return history.slice(0, limit);
  }

  return history.filter((evt) => traders.includes(evt.traderAddress)).slice(0, limit);
}

export function clearLiveFeedMemory(): void {
  history.length = 0;
  seenEventIds.clear();
  tradersCopyBaselineComplete.clear();
  quoteByAsset.clear();
  lastPersistedQuoteAtByAsset.clear();
  subscribedAssetIds.clear();
  if (quoteNotifyFlushTimer !== null) {
    clearTimeout(quoteNotifyFlushTimer);
    quoteNotifyFlushTimer = null;
  }
  pendingQuoteNotifyAssetIds.clear();
  quoteBookListeners.clear();
}

export function getIngestionHealth(): {
  trackedTraderCount: number;
  historySize: number;
  quoteAssetCount: number;
  websocketConnected: boolean;
  websocketReconnectCount: number;
  lastIngestAt: string | null;
  lastIngestError: string | null;
  lastTrackedRefreshAt: string | null;
  trackedRefreshError: string | null;
  totalIngestedEvents: number;
  tradersCopyBaselineCompleteCount: number;
} {
  return {
    trackedTraderCount: trackedTraders.length,
    historySize: history.length,
    quoteAssetCount: quoteByAsset.size,
    websocketConnected: Boolean(wsConnection && wsConnection.readyState === WebSocket.OPEN),
    websocketReconnectCount: wsReconnectCount,
    lastIngestAt,
    lastIngestError,
    lastTrackedRefreshAt,
    trackedRefreshError,
    totalIngestedEvents,
    tradersCopyBaselineCompleteCount: tradersCopyBaselineComplete.size,
  };
}
