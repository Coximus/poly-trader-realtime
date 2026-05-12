import { polygonErc1155LogAddressFilter, polygonHttpRpcUrl, polygonWsRpcUrl } from "@/lib/config/featureFlags";
import {
  extractPolymarketEventSlug,
  fetchGammaMarketForClobToken,
  outcomeLabelForClobToken,
} from "@/lib/polymarket/gammaMarketResolution";
import {
  type LeaderboardOrderBy,
  type LeaderboardTimePeriod,
  fetchTraderProfiles,
} from "@/lib/polymarket/restClient";
import { rankTraders } from "@/lib/scoring/traderScoring";
import { OnchainTradeLeg, OnchainWalletTradeEvent } from "@/lib/types";
import { recordChainConfirmedMarketForTrader } from "@/lib/strategy/ruleEngine";
import { loadWalletSelectionConfig, saveWalletSelectionConfig } from "./walletSelectionStore";

const TRANSFER_SINGLE_TOPIC =
  "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH_TOPIC =
  "0x4a39dc06d4c0dbc64b70acf3c938e9c9259c5d4c91d5d4c4c94c92c93c927c71";
const ZERO_TOPIC = "0x0000000000000000000000000000000000000000000000000000000000000000";
const ADDRESS_TOPIC_PREFIX = "0x000000000000000000000000";
const HISTORY_LIMIT = 2000;

let rpcReqSeq = 0;
const pendingEthBlockNumberIds = new Set<number>();

function nextJsonRpcId(): number {
  rpcReqSeq += 1;
  return rpcReqSeq;
}

let started = false;
let ws: WebSocket | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let walletRefreshTimer: ReturnType<typeof setInterval> | null = null;
let reconnectCount = 0;
let connected = false;
let latestBlock = 0;
let lastChainTickAt: string | null = null;
let chainTickCount = 0;
let lastError: string | null = null;
let lastEventAt: string | null = null;
let lastWalletRefreshAt: string | null = null;
let walletRefreshError: string | null = null;

const trackedWallets = new Set<string>();
const history: OnchainWalletTradeEvent[] = [];
const listeners = new Set<() => void>();
const seenEventIds = new Set<string>();
const walletTopics = new Set<string>();
/** Avoid stacking identical `eth_subscribe` filters on periodic wallet refresh. */
let lastSubscribedWalletTopicsFingerprint = "";
const blockTimestampCache = new Map<number, number>();
/** Gamma lookup by CLOB / conditional token id */
const gammaMetaByTokenId = new Map<
  string,
  { slug: string | null; title?: string; outcome?: string }
>();

const GAMMA_CACHE_MAX = 400;

function trimGammaCache(): void {
  if (gammaMetaByTokenId.size <= GAMMA_CACHE_MAX) return;
  const drop = gammaMetaByTokenId.size - GAMMA_CACHE_MAX;
  const keys = [...gammaMetaByTokenId.keys()].slice(0, drop);
  for (const key of keys) {
    gammaMetaByTokenId.delete(key);
  }
}

function applyGammaMetaToEvent(event: OnchainWalletTradeEvent, meta: { slug: string | null; title?: string; outcome?: string }): void {
  if (meta.slug) {
    event.polymarketEventSlug = meta.slug;
  }
  if (meta.title) {
    event.polymarketMarketTitle = meta.title;
  }
  if (meta.outcome) {
    event.polymarketOutcomeLabel = meta.outcome;
  }
}

function applyGammaMetaToLeg(leg: OnchainTradeLeg, meta: { slug: string | null; title?: string; outcome?: string }): void {
  if (meta.slug) {
    leg.polymarketEventSlug = meta.slug;
  }
  if (meta.title) {
    leg.polymarketMarketTitle = meta.title;
  }
  if (meta.outcome) {
    leg.polymarketOutcomeLabel = meta.outcome;
  }
}

function syncEventHeaderPolymarketFromLegs(event: OnchainWalletTradeEvent): void {
  const legs = event.legs;
  if (!legs?.length) return;
  const donor = legs.find((l) => l.polymarketEventSlug || l.polymarketMarketTitle || l.polymarketOutcomeLabel);
  if (!donor) return;
  if (donor.polymarketEventSlug) event.polymarketEventSlug = donor.polymarketEventSlug;
  if (donor.polymarketMarketTitle) event.polymarketMarketTitle = donor.polymarketMarketTitle;
  if (donor.polymarketOutcomeLabel) event.polymarketOutcomeLabel = donor.polymarketOutcomeLabel ?? undefined;
}

function applyCachedMetaToLegsForToken(
  event: OnchainWalletTradeEvent,
  tokenId: string,
  meta: { slug: string | null; title?: string; outcome?: string },
): void {
  for (const leg of event.legs ?? []) {
    if (leg.tokenId === tokenId) {
      applyGammaMetaToLeg(leg, meta);
    }
  }
}

function resolveGammaMetaForToken(tokenId: string): Promise<{ slug: string | null; title?: string; outcome?: string }> {
  const cached = gammaMetaByTokenId.get(tokenId);
  if (cached) return Promise.resolve(cached);

  return fetchGammaMarketForClobToken(tokenId)
    .then((market) => {
      if (!market) {
        const empty = { slug: null as string | null };
        gammaMetaByTokenId.set(tokenId, empty);
        trimGammaCache();
        return empty;
      }
      const slug = extractPolymarketEventSlug(market);
      const outcome = outcomeLabelForClobToken(market, tokenId) ?? undefined;
      const titleRaw =
        typeof market.question === "string"
          ? market.question
          : typeof market.title === "string"
            ? market.title
            : undefined;
      const meta = { slug: slug ?? null, title: titleRaw, outcome };
      gammaMetaByTokenId.set(tokenId, meta);
      trimGammaCache();
      return meta;
    })
    .catch(() => ({ slug: null as string | null }));
}

/** Resolve Gamma metadata for every distinct token ID in `event.legs` (best-effort, cached). */
function enrichEventPolymarketFromLegs(event: OnchainWalletTradeEvent): void {
  const legs = event.legs;
  if (!legs?.length) {
    enrichEventPolymarketFromFirstToken(event);
    return;
  }

  const uniqueTokens = [...new Set(legs.map((l) => l.tokenId))];

  for (const tokenId of uniqueTokens) {
    const cached = gammaMetaByTokenId.get(tokenId);
    if (cached) {
      applyCachedMetaToLegsForToken(event, tokenId, cached);
    } else {
      void resolveGammaMetaForToken(tokenId).then((meta) => {
        applyCachedMetaToLegsForToken(event, tokenId, meta);
        syncEventHeaderPolymarketFromLegs(event);
        emit();
      });
    }
  }

  syncEventHeaderPolymarketFromLegs(event);
}

function enrichEventPolymarketFromFirstToken(event: OnchainWalletTradeEvent): void {
  const tokenId = event.tokenIds[0];
  if (!tokenId) return;
  const cached = gammaMetaByTokenId.get(tokenId);
  if (cached) {
    applyGammaMetaToEvent(event, cached);
    return;
  }

  void fetchGammaMarketForClobToken(tokenId)
    .then((market) => {
      if (!market) {
        gammaMetaByTokenId.set(tokenId, { slug: null });
        trimGammaCache();
        return;
      }
      const slug = extractPolymarketEventSlug(market);
      const outcome = outcomeLabelForClobToken(market, tokenId) ?? undefined;
      const titleRaw =
        typeof market.question === "string"
          ? market.question
          : typeof market.title === "string"
            ? market.title
            : undefined;
      const meta = { slug: slug ?? null, title: titleRaw, outcome };
      gammaMetaByTokenId.set(tokenId, meta);
      trimGammaCache();
      applyGammaMetaToEvent(event, meta);
      emit();
    })
    .catch(() => {
      // Best-effort enrichment only
    });
}

export interface WalletSelectionConfig {
  /** Same Data API leaderboard as `/traders` — determines the pool we rank & filter. */
  leaderboardTimePeriod: LeaderboardTimePeriod;
  leaderboardOrderBy: LeaderboardOrderBy;
  /** How many leaderboard rows to fetch (1–50, same cap as Traders page). */
  leaderboardLimit: number;
  minScore: number;
  minProfitPct: number;
  minTrades24h: number;
  maxWallets: number;
  requireConsistentlyProfitableCategory: boolean;
}

export type WalletSelectionPresetId = "conservative" | "balanced" | "aggressive";

const selectionConfig: WalletSelectionConfig = {
  leaderboardTimePeriod: "DAY",
  leaderboardOrderBy: "PNL",
  leaderboardLimit: 50,
  minScore: 70,
  minProfitPct: 10,
  minTrades24h: 3,
  maxWallets: 20,
  requireConsistentlyProfitableCategory: true,
};
let selectionConfigLoaded = false;

const walletSelectionPresets: Record<WalletSelectionPresetId, WalletSelectionConfig> = {
  conservative: {
    leaderboardTimePeriod: "DAY",
    leaderboardOrderBy: "PNL",
    leaderboardLimit: 50,
    minScore: 80,
    minProfitPct: 20,
    minTrades24h: 8,
    maxWallets: 10,
    requireConsistentlyProfitableCategory: true,
  },
  balanced: {
    leaderboardTimePeriod: "DAY",
    leaderboardOrderBy: "PNL",
    leaderboardLimit: 50,
    minScore: 70,
    minProfitPct: 10,
    minTrades24h: 3,
    maxWallets: 20,
    requireConsistentlyProfitableCategory: true,
  },
  aggressive: {
    leaderboardTimePeriod: "DAY",
    leaderboardOrderBy: "PNL",
    leaderboardLimit: 50,
    minScore: 55,
    minProfitPct: 2,
    minTrades24h: 1,
    maxWallets: 35,
    requireConsistentlyProfitableCategory: false,
  },
};

interface RpcEnvelope {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
  params?: { result?: unknown; subscription?: string };
}

function toAddressTopic(wallet: string): string {
  return `${ADDRESS_TOPIC_PREFIX}${wallet.toLowerCase().slice(2)}`;
}

function normalizeAddress(value: string): string {
  return value.toLowerCase();
}

function parseHexInt(value: string | undefined): number {
  if (!value) return 0;
  return Number.parseInt(value, 16);
}

function parseAddressFromTopic(topic: string | undefined): string {
  if (!topic || topic.length < 66) return "";
  return `0x${topic.slice(26).toLowerCase()}`;
}

function decodeWordArray(data: string): string[] {
  const clean = data.startsWith("0x") ? data.slice(2) : data;
  const words: string[] = [];
  for (let i = 0; i < clean.length; i += 64) {
    words.push(clean.slice(i, i + 64));
  }
  return words;
}

function decodeTransferSingle(data: string): { tokenId: string; amount: string } | null {
  const words = decodeWordArray(data);
  if (words.length < 2) return null;
  return {
    tokenId: BigInt(`0x${words[0]}`).toString(),
    amount: BigInt(`0x${words[1]}`).toString(),
  };
}

function decodeTransferBatch(data: string): { tokenIds: string[]; amounts: string[] } | null {
  const words = decodeWordArray(data);
  if (words.length < 4) return null;
  const idsOffset = Number(BigInt(`0x${words[0]}`) / 32n);
  const amountsOffset = Number(BigInt(`0x${words[1]}`) / 32n);
  const idsLength = Number(BigInt(`0x${words[idsOffset] ?? "0"}`));
  const amountsLength = Number(BigInt(`0x${words[amountsOffset] ?? "0"}`));
  if (idsLength <= 0 || amountsLength <= 0) return null;
  const tokenIds: string[] = [];
  const amounts: string[] = [];
  for (let i = 0; i < idsLength; i += 1) {
    const word = words[idsOffset + 1 + i];
    if (!word) break;
    tokenIds.push(BigInt(`0x${word}`).toString());
  }
  for (let i = 0; i < amountsLength; i += 1) {
    const word = words[amountsOffset + 1 + i];
    if (!word) break;
    amounts.push(BigInt(`0x${word}`).toString());
  }
  if (tokenIds.length === 0 || amounts.length === 0) return null;
  return { tokenIds, amounts };
}

async function jsonRpc<T>(method: string, params: unknown[]): Promise<T | null> {
  const httpUrl = polygonHttpRpcUrl();
  if (!httpUrl) return null;
  const response = await fetch(httpUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    cache: "no-store",
  });
  if (!response.ok) return null;
  const payload = (await response.json()) as { result?: T };
  return payload.result ?? null;
}

async function blockTimestampMs(blockNumber: number): Promise<number> {
  const cached = blockTimestampCache.get(blockNumber);
  if (cached) return cached;
  const hexBlock = `0x${blockNumber.toString(16)}`;
  const block = await jsonRpc<{ timestamp?: string }>("eth_getBlockByNumber", [hexBlock, false]);
  const timestampSec = parseHexInt(block?.timestamp);
  const timestampMs = timestampSec > 0 ? timestampSec * 1000 : Date.now();
  blockTimestampCache.set(blockNumber, timestampMs);
  return timestampMs;
}

async function ensureSelectionConfigLoaded(): Promise<void> {
  if (selectionConfigLoaded) return;
  selectionConfigLoaded = true;
  try {
    const persisted = await loadWalletSelectionConfig();
    if (!persisted) return;
    selectionConfig.minScore = Number.isFinite(persisted.minScore) ? persisted.minScore : selectionConfig.minScore;
    selectionConfig.minProfitPct = Number.isFinite(persisted.minProfitPct)
      ? persisted.minProfitPct
      : selectionConfig.minProfitPct;
    selectionConfig.minTrades24h = Number.isFinite(persisted.minTrades24h)
      ? persisted.minTrades24h
      : selectionConfig.minTrades24h;
    selectionConfig.maxWallets = Number.isFinite(persisted.maxWallets)
      ? persisted.maxWallets
      : selectionConfig.maxWallets;
    selectionConfig.requireConsistentlyProfitableCategory =
      persisted.requireConsistentlyProfitableCategory ?? selectionConfig.requireConsistentlyProfitableCategory;
    const periods: LeaderboardTimePeriod[] = ["DAY", "WEEK", "MONTH", "ALL"];
    if (persisted.leaderboardTimePeriod && periods.includes(persisted.leaderboardTimePeriod)) {
      selectionConfig.leaderboardTimePeriod = persisted.leaderboardTimePeriod;
    }
    const orders: LeaderboardOrderBy[] = ["PNL", "VOL"];
    if (persisted.leaderboardOrderBy && orders.includes(persisted.leaderboardOrderBy)) {
      selectionConfig.leaderboardOrderBy = persisted.leaderboardOrderBy;
    }
    if (Number.isFinite(persisted.leaderboardLimit)) {
      selectionConfig.leaderboardLimit = Math.max(1, Math.min(50, Math.floor(Number(persisted.leaderboardLimit))));
    }
  } catch {
    // Keep defaults when DB is unavailable.
  }
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function recordChainTick(blockNumber?: number): void {
  if (blockNumber && Number.isFinite(blockNumber)) {
    latestBlock = Math.max(latestBlock, blockNumber);
  }
  chainTickCount += 1;
  lastChainTickAt = new Date().toISOString();
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectCount += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startSocket();
  }, 5000);
}

function stopSocket(): void {
  pendingEthBlockNumberIds.clear();
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  connected = false;
  ws?.close();
  ws = null;
}

function walletTopicsFingerprint(): string {
  return [...walletTopics].sort().join("|");
}

function subscribeWalletTopics(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (walletTopics.size === 0) {
    lastSubscribedWalletTopicsFingerprint = "";
    return;
  }
  const allWalletTopics = Array.from(walletTopics);
  const logAddress = polygonErc1155LogAddressFilter();
  const sendSub = (topic0: string, addressPosition: 2 | 3) => {
    const filter: {
      address?: string;
      topics: (string | string[] | null)[];
    } = {
      topics: [
        topic0,
        null,
        addressPosition === 2 ? allWalletTopics : null,
        addressPosition === 3 ? allWalletTopics : null,
      ],
    };
    if (logAddress) filter.address = logAddress;
    ws?.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: nextJsonRpcId(),
        method: "eth_subscribe",
        params: ["logs", filter],
      }),
    );
  };
  for (const topic0 of [TRANSFER_SINGLE_TOPIC, TRANSFER_BATCH_TOPIC]) {
    sendSub(topic0, 2);
    sendSub(topic0, 3);
  }
  lastSubscribedWalletTopicsFingerprint = walletTopicsFingerprint();
}

async function handleLog(logLike: {
  address?: string;
  blockNumber?: string;
  logIndex?: string;
  transactionHash?: string;
  topics?: string[];
  data?: string;
}): Promise<void> {
  const topics = logLike.topics ?? [];
  const topic0 = topics[0]?.toLowerCase();
  if (!topic0 || !logLike.transactionHash || !logLike.blockNumber || !logLike.data) return;
  if (topic0 !== TRANSFER_SINGLE_TOPIC && topic0 !== TRANSFER_BATCH_TOPIC) return;
  const from = parseAddressFromTopic(topics[2]);
  const to = parseAddressFromTopic(topics[3]);
  const isTracked = trackedWallets.has(from) || trackedWallets.has(to);
  if (!isTracked) return;
  if (topics[2] === ZERO_TOPIC || topics[3] === ZERO_TOPIC) return;

  const blockNumber = parseHexInt(logLike.blockNumber);
  const logIndex = parseHexInt(logLike.logIndex);
  const eventId = `${logLike.transactionHash}:${logIndex}`;
  if (seenEventIds.has(eventId)) return;
  seenEventIds.add(eventId);

  let tokenIds: string[] = [];
  let amounts: string[] = [];
  if (topic0 === TRANSFER_SINGLE_TOPIC) {
    const decoded = decodeTransferSingle(logLike.data);
    if (!decoded) return;
    tokenIds = [decoded.tokenId];
    amounts = [decoded.amount];
  } else {
    const decoded = decodeTransferBatch(logLike.data);
    if (!decoded) return;
    tokenIds = decoded.tokenIds;
    amounts = decoded.amounts;
  }

  const traderAddress = trackedWallets.has(from) ? from : to;
  const timestampMs = await blockTimestampMs(blockNumber);
  const legCount = Math.min(tokenIds.length, amounts.length);
  const legs: OnchainTradeLeg[] = [];
  for (let i = 0; i < legCount; i += 1) {
    legs.push({ tokenId: tokenIds[i]!, amount: amounts[i]! });
  }

  const evt: OnchainWalletTradeEvent = {
    id: eventId,
    blockNumber,
    txHash: logLike.transactionHash,
    logIndex,
    timestamp: new Date(timestampMs).toISOString(),
    traderAddress,
    transferType: topic0 === TRANSFER_SINGLE_TOPIC ? "TransferSingle" : "TransferBatch",
    from,
    to,
    tokenIds,
    amounts,
    contractAddress: normalizeAddress(logLike.address ?? ""),
    legs,
  };
  history.unshift(evt);
  if (history.length > HISTORY_LIMIT) history.length = HISTORY_LIMIT;
  recordChainTick(blockNumber);
  lastEventAt = new Date().toISOString();
  const uniqueChainTokens = [...new Set(tokenIds)];
  for (const tid of uniqueChainTokens) {
    void recordChainConfirmedMarketForTrader(traderAddress, tid).catch(() => undefined);
  }
  enrichEventPolymarketFromLegs(evt);
  emit();
}

function startSocket(): void {
  const wsUrl = polygonWsRpcUrl();
  if (!wsUrl) {
    lastError = "POLYGON_WS_RPC_URL not configured";
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  stopSocket();
  try {
    ws = new WebSocket(wsUrl);
  } catch (error) {
    lastError = error instanceof Error ? error.message : "Unable to open websocket";
    scheduleReconnect();
    return;
  }

  ws.addEventListener("open", () => {
    connected = true;
    lastError = null;
    lastSubscribedWalletTopicsFingerprint = "";
    subscribeWalletTopics();
    if (ws?.readyState === WebSocket.OPEN) {
      const id = nextJsonRpcId();
      pendingEthBlockNumberIds.add(id);
      ws.send(
        JSON.stringify({ jsonrpc: "2.0", id, method: "eth_blockNumber", params: [] }),
      );
    }
    heartbeat = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        const id = nextJsonRpcId();
        pendingEthBlockNumberIds.add(id);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "eth_blockNumber",
            params: [],
          }),
        );
      }
    }, 15000);
  });

  ws.addEventListener("message", (evt) => {
    if (typeof evt.data !== "string") return;
    try {
      const msg = JSON.parse(evt.data) as RpcEnvelope;
      if (msg.error) {
        lastError = msg.error.message ?? JSON.stringify(msg.error);
        emit();
        return;
      }
      if (typeof msg.id === "number" && pendingEthBlockNumberIds.has(msg.id)) {
        pendingEthBlockNumberIds.delete(msg.id);
        if (typeof msg.result === "string" && msg.result.startsWith("0x")) {
          const blockNumber = parseHexInt(msg.result);
          if (blockNumber > 0) {
            recordChainTick(blockNumber);
            emit();
          }
        }
        return;
      }
      const method = msg.method;
      if (method !== "eth_subscription") return;
      const result = msg.params?.result;
      if (!result || typeof result !== "object") return;
      void handleLog(result as never).catch(() => undefined);
    } catch {
      // Ignore malformed payloads
    }
  });

  ws.addEventListener("error", () => {
    lastError = "Websocket error from Polygon RPC";
  });

  ws.addEventListener("close", () => {
    connected = false;
    stopSocket();
    scheduleReconnect();
  });
}

export async function refreshTrackedWallets(): Promise<void> {
  await ensureSelectionConfigLoaded();
  try {
    const profiles = await fetchTraderProfiles({
      timePeriod: selectionConfig.leaderboardTimePeriod,
      orderBy: selectionConfig.leaderboardOrderBy,
      limit: Math.max(1, Math.min(50, Math.floor(selectionConfig.leaderboardLimit))),
    });
    const ranked = rankTraders(profiles);
    const maxWallets = Math.max(1, Math.min(50, Math.floor(selectionConfig.maxWallets)));
    const nextWallets = ranked
      .filter((t) => t.score.total >= selectionConfig.minScore)
      .filter((t) => {
        const wagered = t.profile.wageredUsd;
        if (wagered <= 0) return false;
        const profitPct = (t.profile.realizedPnlUsd / wagered) * 100;
        return profitPct >= selectionConfig.minProfitPct;
      })
      .filter((t) => t.profile.trades24h >= selectionConfig.minTrades24h)
      .filter((t) =>
        selectionConfig.requireConsistentlyProfitableCategory
          ? t.categories.some((c) => c.category === "ConsistentlyProfitable")
          : true,
      )
      .slice(0, maxWallets)
      .map((t) => normalizeAddress(t.profile.address))
      .filter((wallet) => /^0x[a-f0-9]{40}$/.test(wallet));

    trackedWallets.clear();
    walletTopics.clear();
    for (const wallet of nextWallets) {
      trackedWallets.add(wallet);
      walletTopics.add(toAddressTopic(wallet));
    }
    lastWalletRefreshAt = new Date().toISOString();
    walletRefreshError = null;
    const fp = walletTopicsFingerprint();
    if (
      walletTopics.size > 0 &&
      fp !== lastSubscribedWalletTopicsFingerprint &&
      ws?.readyState === WebSocket.OPEN
    ) {
      subscribeWalletTopics();
    }
  } catch (error) {
    walletRefreshError = error instanceof Error ? error.message : "Failed to refresh wallets";
  }
}

export function startWalletActivityMonitor(): void {
  if (started) return;
  started = true;
  void ensureSelectionConfigLoaded().then(() => refreshTrackedWallets());
  startSocket();
  walletRefreshTimer = setInterval(() => {
    void refreshTrackedWallets();
  }, 60000);
}

export function subscribeWalletActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRecentWalletActivity(limit = 50, traders?: string[]): OnchainWalletTradeEvent[] {
  if (!traders || traders.length === 0) return history.slice(0, limit);
  const allow = new Set(traders.map((t) => t.toLowerCase()));
  return history.filter((event) => allow.has(event.traderAddress)).slice(0, limit);
}

export function getTrackedWallets(): string[] {
  return [...trackedWallets].sort((a, b) => a.localeCompare(b));
}

export function getWalletMonitorHealth(): {
  connected: boolean;
  reconnectCount: number;
  trackedWalletCount: number;
  latestBlock: number;
  lastChainTickAt: string | null;
  chainTickCount: number;
  lastEventAt: string | null;
  lastWalletRefreshAt: string | null;
  lastError: string | null;
  walletRefreshError: string | null;
  selectionConfig: WalletSelectionConfig;
} {
  return {
    connected,
    reconnectCount,
    trackedWalletCount: trackedWallets.size,
    latestBlock,
    lastChainTickAt,
    chainTickCount,
    lastEventAt,
    lastWalletRefreshAt,
    lastError,
    walletRefreshError,
    selectionConfig: getWalletSelectionConfig(),
  };
}

export function getWalletSelectionConfig(): WalletSelectionConfig {
  return { ...selectionConfig };
}

export function getWalletSelectionPresets(): Record<WalletSelectionPresetId, WalletSelectionConfig> {
  return {
    conservative: { ...walletSelectionPresets.conservative },
    balanced: { ...walletSelectionPresets.balanced },
    aggressive: { ...walletSelectionPresets.aggressive },
  };
}

export async function updateWalletSelectionConfig(
  patch: Partial<WalletSelectionConfig>,
): Promise<WalletSelectionConfig> {
  await ensureSelectionConfigLoaded();
  if (patch.minScore !== undefined) {
    selectionConfig.minScore = Math.max(0, Math.min(100, Number(patch.minScore)));
  }
  if (patch.minProfitPct !== undefined) {
    selectionConfig.minProfitPct = Math.max(-100, Number(patch.minProfitPct));
  }
  if (patch.minTrades24h !== undefined) {
    selectionConfig.minTrades24h = Math.max(0, Math.floor(Number(patch.minTrades24h)));
  }
  if (patch.maxWallets !== undefined) {
    selectionConfig.maxWallets = Math.max(1, Math.min(50, Math.floor(Number(patch.maxWallets))));
  }
  if (patch.requireConsistentlyProfitableCategory !== undefined) {
    selectionConfig.requireConsistentlyProfitableCategory = Boolean(
      patch.requireConsistentlyProfitableCategory,
    );
  }
  const periods: LeaderboardTimePeriod[] = ["DAY", "WEEK", "MONTH", "ALL"];
  if (patch.leaderboardTimePeriod !== undefined && periods.includes(patch.leaderboardTimePeriod)) {
    selectionConfig.leaderboardTimePeriod = patch.leaderboardTimePeriod;
  }
  const orders: LeaderboardOrderBy[] = ["PNL", "VOL"];
  if (patch.leaderboardOrderBy !== undefined && orders.includes(patch.leaderboardOrderBy)) {
    selectionConfig.leaderboardOrderBy = patch.leaderboardOrderBy;
  }
  if (patch.leaderboardLimit !== undefined) {
    selectionConfig.leaderboardLimit = Math.max(1, Math.min(50, Math.floor(Number(patch.leaderboardLimit))));
  }
  await saveWalletSelectionConfig(getWalletSelectionConfig());
  await refreshTrackedWallets();
  return getWalletSelectionConfig();
}

export async function applyWalletSelectionPreset(
  presetId: WalletSelectionPresetId,
): Promise<WalletSelectionConfig> {
  await ensureSelectionConfigLoaded();
  const preset = walletSelectionPresets[presetId];
  if (!preset) return getWalletSelectionConfig();
  selectionConfig.leaderboardTimePeriod = preset.leaderboardTimePeriod;
  selectionConfig.leaderboardOrderBy = preset.leaderboardOrderBy;
  selectionConfig.leaderboardLimit = preset.leaderboardLimit;
  selectionConfig.minScore = preset.minScore;
  selectionConfig.minProfitPct = preset.minProfitPct;
  selectionConfig.minTrades24h = preset.minTrades24h;
  selectionConfig.maxWallets = preset.maxWallets;
  selectionConfig.requireConsistentlyProfitableCategory = preset.requireConsistentlyProfitableCategory;
  await saveWalletSelectionConfig(getWalletSelectionConfig());
  await refreshTrackedWallets();
  return getWalletSelectionConfig();
}
