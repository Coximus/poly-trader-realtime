import { MarketTradeEvent, TraderProfile } from "../types";
import {
  fetchClobBidAsk,
  fetchClobBinaryTokenPair,
  inferBinaryTokenSettlementFromBidAsk,
} from "../polymarket/clobOutcomeResolution";
import {
  extractPolymarketEventSlug,
  fetchConditionIdByClobToken,
  fetchGammaMarketForClobToken,
  isClosedMarket,
  outcomeLabelForClobToken,
  parseClobTokenIdsFromMarket,
  parseGammaConditionId,
  parseGammaMarketEndDateMs,
  winningClobTokenIdFromClosedGammaMarket,
} from "../polymarket/gammaMarketResolution";
import { isCopyTradingEnabled } from "../config/featureFlags";
import { PolymarketTradingAdapter } from "../trading/polymarketAdapter";
import { getTradingAdapter, getTradingMode } from "../trading/runtime";
import { inferMarketCategory } from "../trading/marketCategory";
import { ActiveCopiedPosition, CopyRule, ExitMode, type LongHorizonMarketPolicy, type ProportionalMarketSession } from "./types";
import { loadRuleEngineState, saveRuleEngineState } from "./ruleEngineStateStore";
import { traderSatisfiedEntryConditions } from "./ruleEntryMatch";

/** Shipped defaults; any rule id here that is missing from persisted state is prepended on load. */
const BUILTIN_COPY_RULES: CopyRule[] = [
  {
    id: "builtin-proportional-market",
    name: "Proportional market copy (first BUY in a condition caps entry; later trades at fixed scale)",
    enabled: false,
    copyStrategy: "proportional_market",
    maxFirstEntryPctOfWallet: 5,
    entry: {
      minProfitPct: 10,
      minTrades24h: 5,
      bypassMinFiltersWhenAllCategoriesMatch: ["ConsistentlyProfitable", "CopyabilityPreferred"],
      requireBypassMatch: false,
    },
    sizing: { mode: "percent_wallet", value: 2 },
    exit: {
      defaultTakeProfitPct: 20,
      defaultStopLossPct: 5,
      followTraderExitAlways: true,
    },
  },
  {
    id: "priority-copy-follow-exit-tier1-categories",
    name: "Consistently profitable + copyable (bypass min PnL/trades, follow exit)",
    enabled: true,
    entry: {
      minProfitPct: 10,
      minTrades24h: 5,
      bypassMinFiltersWhenAllCategoriesMatch: ["ConsistentlyProfitable", "CopyabilityPreferred"],
      requireBypassMatch: true,
    },
    sizing: {
      mode: "percent_wallet",
      value: 2,
    },
    exit: {
      defaultTakeProfitPct: 20,
      defaultStopLossPct: 5,
      followTraderExitAlways: true,
    },
  },
  {
    id: "default-copy-rule",
    name: "Default profitable active traders",
    enabled: true,
    entry: {
      minProfitPct: 10,
      minTrades24h: 5,
    },
    sizing: {
      mode: "percent_wallet",
      value: 2,
    },
    exit: {
      defaultTakeProfitPct: 20,
      defaultStopLossPct: 5,
      followTraderExitMinProfitPct: 100,
    },
  },
  {
    id: "default-copy-rule-follow-exit",
    name: "Default profitable active traders (always follow exit)",
    enabled: true,
    entry: {
      minProfitPct: 10,
      minTrades24h: 5,
    },
    sizing: {
      mode: "percent_wallet",
      value: 2,
    },
    exit: {
      defaultTakeProfitPct: 20,
      defaultStopLossPct: 5,
      followTraderExitAlways: true,
    },
  },
];

function cloneBuiltins(): CopyRule[] {
  return structuredClone(BUILTIN_COPY_RULES);
}

/** Prepend built-in rules the user has not persisted yet (e.g. new rules added in an app update). */
function mergePersistedRulesWithBuiltins(persisted: CopyRule[]): CopyRule[] {
  const persistedIds = new Set(persisted.map((r) => r.id));
  const missing = BUILTIN_COPY_RULES.filter((b) => !persistedIds.has(b.id)).map((b) => structuredClone(b));
  return [...missing, ...persisted.map((r) => structuredClone(r))];
}

const rules: CopyRule[] = cloneBuiltins();

/** Per-source-trader + market (condition id) proportional scaling for `proportional_market` strategy. */
const proportionalSessions = new Map<string, ProportionalMarketSession>();

/** Same key as proportional session (`traderLower:marketKey`); first entries skipped forever after low available balance. */
const foregoneLowBalanceMarketKeys = new Set<string>();

/** Trader+market keys observed on Polygon (ERC-1155) before allowing first paper entry on that market (unless skipped via env). */
const chainConfirmedMarketKeys = new Set<string>();

/** Long-horizon market take-profit (20% unrealized) then permanent stop-copy for that trader+market. */
const longHorizonPoliciesByBarrierKey = new Map<string, LongHorizonMarketPolicy>();

let lastLongHorizonProfitEvalMs = 0;

const activePositions = new Map<string, ActiveCopiedPosition>();
const copiedFromEvents = new Set<string>();
const appliedRulesCount = new Map<string, number>();
const rejectedReasonCount = new Map<string, number>();
const stopLossAtByTrader = new Map<string, number>();
const decisionLog: RuleDecisionLogEntry[] = [];
const DECISION_LOG_LIMIT = 500;
let loaded = false;
const safetyConfig = {
  armed: true,
  killSwitch: false,
  maxDailyLossUsd: 500,
  maxTradesPerHour: 20,
  /** Block first-time entries into markets; keep mirroring where paper already has exposure to that trader+market. */
  pauseNewMarketEntries: false,
};
const safetyState = {
  currentDay: todayUtcDateString(),
  dailyRealizedPnlUsd: 0,
  recentEntryTimestamps: [] as number[],
};

const MIN_VALID_CALENDAR_YEAR = 2000;
const MAX_VALID_CALENDAR_YEAR = 2100;
const MIN_VALID_ENTRY_TS_MS = Date.UTC(MIN_VALID_CALENDAR_YEAR, 0, 1);

function todayUtcDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

function normalizePersistedCurrentDay(day: string | undefined): string {
  const today = todayUtcDateString();
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return today;
  const parsed = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return today;
  const year = new Date(parsed).getUTCFullYear();
  if (year < MIN_VALID_CALENDAR_YEAR || year > MAX_VALID_CALENDAR_YEAR) return today;
  return day;
}

interface RuleDecisionLogEntry {
  timestamp: string;
  eventId: string;
  traderAddress: string;
  tokenId?: string;
  side: "BUY" | "SELL";
  action:
    | "skip"
    | "copy_entry"
    | "close_follow_trader_exit"
    | "close_take_profit"
    | "close_stop_loss"
    | "close_market_resolution";
  ruleId?: string;
  reason: string;
}

function rollSafetyDay(nowMs: number): void {
  if (!Number.isFinite(nowMs)) return;
  const day = new Date(nowMs).toISOString().slice(0, 10);
  if (safetyState.currentDay !== day) {
    safetyState.currentDay = day;
    safetyState.dailyRealizedPnlUsd = 0;
    safetyState.recentEntryTimestamps = [];
  }
}

function incrementReject(reason: string): void {
  rejectedReasonCount.set(reason, (rejectedReasonCount.get(reason) ?? 0) + 1);
}

function logDecision(entry: RuleDecisionLogEntry): void {
  decisionLog.unshift(entry);
  if (decisionLog.length > DECISION_LOG_LIMIT) {
    decisionLog.length = DECISION_LOG_LIMIT;
  }
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  const state = await loadRuleEngineState();
  let safetyStateSanitized = false;
  if (state) {
    const merged = mergePersistedRulesWithBuiltins(state.rules);
    const hadAllBuiltins = BUILTIN_COPY_RULES.every((b) => state.rules.some((r) => r.id === b.id));
    rules.length = 0;
    rules.push(...merged);
    activePositions.clear();
    for (const position of state.activePositions) {
      activePositions.set(positionKey(position.sourceTrader, position.tokenId), position);
    }
    proportionalSessions.clear();
    for (const session of state.proportionalMarketSessions ?? []) {
      if (!session?.sourceTrader || !session?.marketKey) continue;
      proportionalSessions.set(proportionalSessionKey(session.sourceTrader, session.marketKey), session);
    }
    foregoneLowBalanceMarketKeys.clear();
    for (const key of state.foregoneNewMarketLowBalanceKeys ?? []) {
      if (typeof key === "string" && key.length > 0) foregoneLowBalanceMarketKeys.add(key);
    }
    chainConfirmedMarketKeys.clear();
    for (const key of state.chainConfirmedMarketKeys ?? []) {
      if (typeof key === "string" && key.length > 0) chainConfirmedMarketKeys.add(key);
    }
    longHorizonPoliciesByBarrierKey.clear();
    for (const pol of state.longHorizonMarketPolicies ?? []) {
      if (pol?.barrierKey && typeof pol.barrierKey === "string") {
        longHorizonPoliciesByBarrierKey.set(pol.barrierKey, pol as LongHorizonMarketPolicy);
      }
    }
    copiedFromEvents.clear();
    for (const eventId of state.copiedEventIds) {
      copiedFromEvents.add(eventId);
    }
    appliedRulesCount.clear();
    for (const [ruleId, count] of Object.entries(state.appliedRulesCount)) {
      appliedRulesCount.set(ruleId, count);
    }
    rejectedReasonCount.clear();
    for (const [reason, count] of Object.entries(state.rejectedReasonCount)) {
      rejectedReasonCount.set(reason, count);
    }
    stopLossAtByTrader.clear();
    for (const [traderAddress, timestampMs] of Object.entries(state.stopLossAtByTrader)) {
      stopLossAtByTrader.set(traderAddress, timestampMs);
    }
    decisionLog.length = 0;
    decisionLog.push(...state.decisionLog.slice(0, DECISION_LOG_LIMIT));
    if (state.safetyConfig) {
      safetyConfig.armed = Boolean(state.safetyConfig.armed);
      safetyConfig.killSwitch = Boolean(state.safetyConfig.killSwitch);
      safetyConfig.maxDailyLossUsd = Number(state.safetyConfig.maxDailyLossUsd ?? safetyConfig.maxDailyLossUsd);
      safetyConfig.maxTradesPerHour = Number(state.safetyConfig.maxTradesPerHour ?? safetyConfig.maxTradesPerHour);
      safetyConfig.pauseNewMarketEntries = Boolean(state.safetyConfig.pauseNewMarketEntries);
    }
    if (state.safetyState) {
      const rawDay = state.safetyState.currentDay;
      const rawTs = Array.isArray(state.safetyState.recentEntryTimestamps)
        ? state.safetyState.recentEntryTimestamps
        : [];
      const normalizedDay = normalizePersistedCurrentDay(
        typeof rawDay === "string" ? rawDay : todayUtcDateString(),
      );
      const coerced = rawTs.map((value) => Number(value));
      const normalizedTs = coerced.filter(
        (value) => Number.isFinite(value) && value >= MIN_VALID_ENTRY_TS_MS,
      );
      const dayDirty = typeof rawDay === "string" && normalizedDay !== rawDay;
      const tsDirty = coerced.some((v) => !Number.isFinite(v) || v < MIN_VALID_ENTRY_TS_MS);
      if (dayDirty || tsDirty) {
        safetyStateSanitized = true;
      }
      safetyState.currentDay = normalizedDay;
      safetyState.dailyRealizedPnlUsd = Number(state.safetyState.dailyRealizedPnlUsd ?? 0);
      safetyState.recentEntryTimestamps = normalizedTs;
    }
    if (!hadAllBuiltins) {
      await persistState();
    }
  }
  if (state && safetyStateSanitized) {
    await persistState();
  }
  loaded = true;
}

async function persistState(): Promise<void> {
  await saveRuleEngineState({
    rules: rules.slice(),
    activePositions: Array.from(activePositions.values()),
    copiedEventIds: Array.from(copiedFromEvents.values()),
    proportionalMarketSessions: Array.from(proportionalSessions.values()),
    appliedRulesCount: Object.fromEntries(appliedRulesCount.entries()),
    rejectedReasonCount: Object.fromEntries(rejectedReasonCount.entries()),
    stopLossAtByTrader: Object.fromEntries(stopLossAtByTrader.entries()),
    decisionLog: decisionLog.slice(0, DECISION_LOG_LIMIT),
    safetyConfig: { ...safetyConfig },
    safetyState: { ...safetyState, recentEntryTimestamps: safetyState.recentEntryTimestamps.slice() },
    foregoneNewMarketLowBalanceKeys: [...foregoneLowBalanceMarketKeys].sort(),
    chainConfirmedMarketKeys: [...chainConfirmedMarketKeys].sort(),
    longHorizonMarketPolicies: [...longHorizonPoliciesByBarrierKey.values()].sort((a, b) =>
      a.barrierKey.localeCompare(b.barrierKey),
    ),
  });
}

function traderProfitPct(trader: TraderProfile): number {
  if (trader.wageredUsd <= 0) return 0;
  return (trader.realizedPnlUsd / trader.wageredUsd) * 100;
}

function chooseRule(trader: TraderProfile): CopyRule | null {
  const profitPct = traderProfitPct(trader);
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!traderSatisfiedEntryConditions(rule.entry, profitPct, trader.trades24h, trader)) continue;
    return rule;
  }
  return null;
}

function positionKey(sourceTrader: string, tokenId: string): string {
  return `${sourceTrader}:${tokenId}`;
}

/** Paper positions for this copied-from wallet: same outcome token or same Polymarket condition / event slug. */
async function sourceHasOpenPaperMarketExposure(
  adapter: PolymarketTradingAdapter,
  sourceTrader: string,
  event: MarketTradeEvent,
): Promise<boolean> {
  const trader = sourceTrader.toLowerCase();
  const open = await adapter.getOpenPositions();
  const ours = open.filter((p) => (p.sourceTrader ?? "").toLowerCase() === trader);
  if (ours.length === 0) return false;
  const aid = event.assetId;
  if (!aid) return false;
  if (ours.some((p) => p.tokenId === aid)) return true;
  const targetCond =
    (typeof event.conditionId === "string" && event.conditionId.trim().length > 0
      ? event.conditionId.trim()
      : null) ?? (await fetchConditionIdByClobToken(aid));
  if (targetCond) {
    for (const p of ours) {
      const c = await fetchConditionIdByClobToken(p.tokenId);
      if (c && c === targetCond) return true;
    }
  }
  try {
    const gammaRow = await fetchGammaMarketForClobToken(aid);
    const slug = gammaRow ? extractPolymarketEventSlug(gammaRow) : null;
    if (slug) return ours.some((p) => p.eventSlug === slug);
  } catch {
    // best-effort
  }
  return false;
}

function normalizeMarketKeyForSession(marketKey: string): string {
  const t = marketKey.trim();
  if (t.startsWith("token:")) {
    const rest = t.slice("token:".length).trim();
    return `token:${rest}`;
  }
  if (/^0x[a-fA-F0-9]+$/.test(t)) return t.toLowerCase();
  return t;
}

function proportionalSessionKey(sourceTrader: string, marketKey: string): string {
  return `${sourceTrader.toLowerCase()}:${normalizeMarketKeyForSession(marketKey)}`;
}

function canonicalMarketKey(event: MarketTradeEvent): string | null {
  if (!event.assetId) return null;
  const cid = event.conditionId?.trim();
  if (cid && cid.length > 0) {
    return normalizeMarketKeyForSession(cid);
  }
  return `token:${event.assetId}`;
}

/** When unset: require Polygon log confirmation before first paper entry on a trader+market. Tests set POLY_SKIP_CHAIN_CONFIRMATION_FOR_NEW_MARKET=1. */
function chainConfirmationRequired(): boolean {
  return process.env.POLY_SKIP_CHAIN_CONFIRMATION_FOR_NEW_MARKET !== "1";
}

/** Stable trader+market id for proportional session / foregone-new-market bookkeeping. */
function sessionKeyFromEvent(sourceTrader: string, event: MarketTradeEvent): string {
  const marketKey = canonicalMarketKey(event) ?? `token:${event.assetId}`;
  return proportionalSessionKey(sourceTrader, marketKey);
}

const MIN_AVAILABLE_USD_FOR_NEW_MARKET = 200;
const MIN_SOURCE_NOTIONAL_USD = 0.05;
/** Gamma scheduled end must be at least this far in the future to enable 20% take-profit + stop-copy (paper). */
const LONG_HORIZON_ENDDATE_MIN_FUTURE_MS = 24 * 60 * 60 * 1000;
const LONG_HORIZON_TP_UNREALIZED_FRACTION = 0.2;
const LONG_HORIZON_EVAL_INTERVAL_MS = 12_000;

function ruleCopyStrategy(rule: CopyRule): "legacy_per_trade" | "proportional_market" {
  return rule.copyStrategy ?? "legacy_per_trade";
}

async function computeCopySizeUsd(rule: CopyRule): Promise<number> {
  if (rule.sizing.mode === "fixed_usd") return rule.sizing.value;
  const wallet = await getTradingAdapter().getWalletBalance();
  return (wallet.available * rule.sizing.value) / 100;
}

function getRuleById(ruleId: string): CopyRule | undefined {
  return rules.find((rule) => rule.id === ruleId);
}

function getActivePositionsForRule(ruleId: string): ActiveCopiedPosition[] {
  return Array.from(activePositions.values()).filter((position) => position.ruleId === ruleId);
}

function sumExposureUsdByRule(ruleId: string, sourceTrader?: string, tokenId?: string): number {
  return getActivePositionsForRule(ruleId)
    .filter((position) => (sourceTrader ? position.sourceTrader === sourceTrader : true))
    .filter((position) => (tokenId ? position.tokenId === tokenId : true))
    .reduce((sum, position) => sum + position.entryPrice * position.size, 0);
}

async function registerLongHorizonPolicyOnFirstEntry(
  sourceTrader: string,
  marketKey: string,
  tokenId: string,
): Promise<void> {
  const barrierKey = proportionalSessionKey(sourceTrader, marketKey);
  if (longHorizonPoliciesByBarrierKey.has(barrierKey)) return;

  let endDateMs: number | null = null;
  let conditionId: string | null = null;
  try {
    const gammaRow = await fetchGammaMarketForClobToken(tokenId);
    if (gammaRow) {
      endDateMs = parseGammaMarketEndDateMs(gammaRow);
      conditionId = parseGammaConditionId(gammaRow);
    }
    if (!conditionId) {
      conditionId = await fetchConditionIdByClobToken(tokenId);
    }
  } catch {
    conditionId = await fetchConditionIdByClobToken(tokenId).catch(() => null);
  }

  const now = Date.now();
  const takeProfit20PctEnabled =
    endDateMs !== null && endDateMs - now > LONG_HORIZON_ENDDATE_MIN_FUTURE_MS;

  longHorizonPoliciesByBarrierKey.set(barrierKey, {
    barrierKey,
    sourceTrader,
    marketKey,
    conditionId,
    endDateMs,
    takeProfit20PctEnabled,
    stoppedCopying: false,
  });
  await persistState();
}

async function evaluateLongHorizonProfitExits(adapter: PolymarketTradingAdapter): Promise<void> {
  if (getTradingMode() !== "paper") return;
  const now = Date.now();
  if (now - lastLongHorizonProfitEvalMs < LONG_HORIZON_EVAL_INTERVAL_MS) return;
  lastLongHorizonProfitEvalMs = now;

  const candidatePolicies = [...longHorizonPoliciesByBarrierKey.values()].filter(
    (p) => p.takeProfit20PctEnabled && !p.stoppedCopying,
  );
  if (candidatePolicies.length === 0) return;

  for (const policy of candidatePolicies) {
    const open = await adapter.getOpenPositions();
    const traderLower = policy.sourceTrader.toLowerCase();
    const relevant = [];
    for (const p of open) {
      if ((p.sourceTrader ?? "").toLowerCase() !== traderLower) continue;
      if (policy.conditionId) {
        const c = await fetchConditionIdByClobToken(p.tokenId);
        if (c !== policy.conditionId) continue;
      } else {
        const mk = policy.marketKey.startsWith("token:") ? policy.marketKey.slice("token:".length) : null;
        if (!mk || p.tokenId !== mk) continue;
      }
      relevant.push(p);
    }

    if (relevant.length === 0) continue;

    let cost = 0;
    let markValue = 0;
    let quotesOk = true;
    for (const p of relevant) {
      const { bid } = await fetchClobBidAsk(p.tokenId);
      if (bid === undefined || !Number.isFinite(bid)) {
        quotesOk = false;
        break;
      }
      cost += p.averagePrice * p.size;
      markValue += bid * p.size;
    }
    if (!quotesOk || cost <= 0) continue;

    const unrealizedFrac = (markValue - cost) / cost;
    if (unrealizedFrac < LONG_HORIZON_TP_UNREALIZED_FRACTION - 1e-9) continue;

    for (const p of relevant) {
      const { bid } = await fetchClobBidAsk(p.tokenId);
      const closePrice = bid ?? p.averagePrice;
      const tradesOut = await adapter.closePosition(p.tokenId, "tp", {
        size: p.size,
        price: closePrice,
        feeRateBps: 0,
      });
      const pnlSum = tradesOut.reduce((acc, t) => acc + t.pnlRealized, 0);
      safetyState.dailyRealizedPnlUsd += pnlSum;
      activePositions.delete(positionKey(policy.sourceTrader, p.tokenId));
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: `long-horizon-tp:${policy.barrierKey}:${p.tokenId}`,
        traderAddress: policy.sourceTrader,
        tokenId: p.tokenId,
        side: "SELL",
        action: "close_take_profit",
        ruleId: undefined,
        reason: "long_horizon_20pct_unrealized_take_profit",
      });
    }

    policy.stoppedCopying = true;
    proportionalSessions.delete(policy.barrierKey);
    await persistState();
  }
}

/**
 * First BUY in a condition (market): spend up to `maxFirstEntryPctOfWallet` of **total** paper equity; set
 * `scale = our_usd / source_usd`. Later BUY/SELL in that condition mirror at `scale * source_notional` (paper only).
 */
async function handleProportionalMarketCopy(
  event: MarketTradeEvent,
  rule: CopyRule,
  adapter: PolymarketTradingAdapter,
  nowMs: number,
): Promise<void> {
  const sourceTrader = event.traderAddress;
  const assetId = event.assetId;
  if (!assetId) return;

  if (copiedFromEvents.has(event.id)) {
    incrementReject("duplicate_event");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "duplicate_event",
    });
    await persistState();
    return;
  }

  if (getTradingMode() !== "paper") {
    incrementReject("proportional_paper_only");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "proportional_paper_only",
    });
    await persistState();
    return;
  }

  const marketKey = canonicalMarketKey(event);
  if (!marketKey) return;
  const sessKey = proportionalSessionKey(sourceTrader, marketKey);
  const session = proportionalSessions.get(sessKey);

  const longHorizonPolicy = longHorizonPoliciesByBarrierKey.get(sessKey);
  if (longHorizonPolicy?.stoppedCopying) {
    if (!copiedFromEvents.has(event.id)) {
      incrementReject("long_horizon_copy_stopped");
      copiedFromEvents.add(event.id);
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "long_horizon_copy_stopped",
      });
      await persistState();
    }
    return;
  }

  if (!safetyConfig.armed) {
    incrementReject("safety_not_armed");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "safety_not_armed",
    });
    await persistState();
    return;
  }
  if (safetyConfig.killSwitch) {
    incrementReject("safety_kill_switch");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "safety_kill_switch",
    });
    await persistState();
    return;
  }
  if (
    safetyConfig.maxDailyLossUsd > 0 &&
    safetyState.dailyRealizedPnlUsd <= -Math.abs(safetyConfig.maxDailyLossUsd)
  ) {
    incrementReject("safety_max_daily_loss");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "safety_max_daily_loss",
    });
    await persistState();
    return;
  }

  const sourceNotionalUsd = event.price * event.size;
  if (!Number.isFinite(sourceNotionalUsd) || event.price <= 0) {
    incrementReject("invalid_source_notional");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "invalid_source_notional",
    });
    await persistState();
    return;
  }
  if (sourceNotionalUsd < MIN_SOURCE_NOTIONAL_USD) {
    incrementReject("source_notional_too_small");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "source_notional_too_small",
    });
    await persistState();
    return;
  }

  const ruleRisk = rule.risk;
  if (ruleRisk?.cooldownAfterStopLossMinutes !== undefined && ruleRisk.cooldownAfterStopLossMinutes > 0) {
    const lastStopLossAt = stopLossAtByTrader.get(sourceTrader);
    if (lastStopLossAt) {
      const elapsedMinutes = (Date.now() - lastStopLossAt) / (60 * 1000);
      if (elapsedMinutes < ruleRisk.cooldownAfterStopLossMinutes) {
        incrementReject("cooldown_after_stop_loss");
        logDecision({
          timestamp: new Date().toISOString(),
          eventId: event.id,
          traderAddress: sourceTrader,
          tokenId: event.assetId,
          side: event.side,
          action: "skip",
          ruleId: rule.id,
          reason: "cooldown_after_stop_loss",
        });
        await persistState();
        return;
      }
    }
  }

  if (event.side === "SELL") {
    if (!session) {
      incrementReject("proportional_no_market_session");
      copiedFromEvents.add(event.id);
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "proportional_no_market_session",
      });
      await persistState();
      return;
    }

    const positions = await adapter.getOpenPositions();
    const pos = positions.find((p) => p.tokenId === event.assetId);
    if (!pos || pos.size <= 0) {
      incrementReject("proportional_no_local_position");
      copiedFromEvents.add(event.id);
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "proportional_no_local_position",
      });
      await persistState();
      return;
    }

    const ourUsdRaw = session.scale * sourceNotionalUsd;
    const desiredSize = ourUsdRaw / event.price;
    const sellSize = Math.min(pos.size, desiredSize);
    if (sellSize <= 1e-12) {
      incrementReject("proportional_sell_too_small");
      copiedFromEvents.add(event.id);
      await persistState();
      return;
    }

    const closePrice = event.bestBid ?? event.price;
    const tradesOut = await adapter.closePosition(assetId, "follow_trader_exit", {
      size: sellSize,
      price: closePrice,
      feeRateBps: event.feeRateBps,
    });
    const pnlSum = tradesOut.reduce((acc, t) => acc + t.pnlRealized, 0);
    safetyState.dailyRealizedPnlUsd += pnlSum;

    copiedFromEvents.add(event.id);
    appliedRulesCount.set(rule.id, (appliedRulesCount.get(rule.id) ?? 0) + 1);
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "close_follow_trader_exit",
      ruleId: rule.id,
      reason: "proportional_mirror_sell",
    });
    await persistState();
    return;
  }

  if (event.side !== "BUY") {
    copiedFromEvents.add(event.id);
    await persistState();
    return;
  }

  if (
    safetyConfig.maxTradesPerHour > 0 &&
    safetyState.recentEntryTimestamps.length >= safetyConfig.maxTradesPerHour
  ) {
    incrementReject("safety_max_trades_per_hour");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "safety_max_trades_per_hour",
    });
    await persistState();
    return;
  }

  if (!session && foregoneLowBalanceMarketKeys.has(sessKey)) {
    incrementReject("foregone_new_market_low_balance");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "foregone_new_market_low_balance",
    });
    await persistState();
    return;
  }

  const paperExposure = !session ? await sourceHasOpenPaperMarketExposure(adapter, sourceTrader, event) : false;

  if (
    chainConfirmationRequired() &&
    !session &&
    !paperExposure &&
    !chainConfirmedMarketKeys.has(sessKey)
  ) {
    incrementReject("awaiting_chain_market_confirmation");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "awaiting_chain_market_confirmation",
    });
    await persistState();
    return;
  }

  if (safetyConfig.pauseNewMarketEntries && !session) {
    if (!paperExposure) {
      incrementReject("pause_new_market_entries");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "pause_new_market_entries",
      });
      await persistState();
      return;
    }
  }

  const wallet = await adapter.getWalletBalance();

  if (
    !session &&
    !paperExposure &&
    wallet.available + 1e-9 < MIN_AVAILABLE_USD_FOR_NEW_MARKET
  ) {
    foregoneLowBalanceMarketKeys.add(sessKey);
    incrementReject("insufficient_available_new_market_foregone");
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "skip",
      ruleId: rule.id,
      reason: "insufficient_available_new_market_foregone",
    });
    await persistState();
    return;
  }
  let ourUsd: number;
  let createdSession: ProportionalMarketSession | null = null;

  if (!session) {
    const pct = rule.maxFirstEntryPctOfWallet ?? 5;
    const capUsd = (wallet.total * pct) / 100;
    ourUsd = Math.min(capUsd, wallet.available);
    if (ourUsd <= 0) {
      incrementReject("proportional_insufficient_wallet");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "proportional_insufficient_wallet",
      });
      await persistState();
      return;
    }
    const scale = ourUsd / sourceNotionalUsd;
    if (!Number.isFinite(scale) || scale <= 0) {
      incrementReject("proportional_invalid_scale");
      await persistState();
      return;
    }
    createdSession = {
      sourceTrader,
      marketKey,
      ruleId: rule.id,
      scale,
      sourceFirstNotionalUsd: sourceNotionalUsd,
      ourFirstNotionalUsd: ourUsd,
      createdAtMs: Date.now(),
    };
  } else {
    ourUsd = session.scale * sourceNotionalUsd;
    ourUsd = Math.min(ourUsd, wallet.available);
    if (ourUsd <= 0) {
      incrementReject("proportional_insufficient_wallet");
      copiedFromEvents.add(event.id);
      await persistState();
      return;
    }
  }

  if (ruleRisk?.maxConcurrentPositions !== undefined && ruleRisk.maxConcurrentPositions > 0) {
    const open = await adapter.getOpenPositions();
    if (open.length >= ruleRisk.maxConcurrentPositions) {
      incrementReject("max_concurrent_positions");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "max_concurrent_positions",
      });
      await persistState();
      return;
    }
  }

  if (ruleRisk?.maxExposurePerTraderUsd !== undefined && ruleRisk.maxExposurePerTraderUsd > 0) {
    const open = await adapter.getOpenPositions();
    const traderExposure = open
      .filter((p) => p.sourceTrader === sourceTrader)
      .reduce((sum, p) => sum + p.averagePrice * p.size, 0);
    if (traderExposure + ourUsd > ruleRisk.maxExposurePerTraderUsd) {
      incrementReject("max_exposure_per_trader");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "max_exposure_per_trader",
      });
      await persistState();
      return;
    }
  }

  if (ruleRisk?.maxExposurePerTokenUsd !== undefined && ruleRisk.maxExposurePerTokenUsd > 0) {
    const forToken = await adapter.getOpenPositions();
    const tokenExposure = forToken
      .filter((p) => p.tokenId === event.assetId)
      .reduce((sum, p) => sum + p.averagePrice * p.size, 0);
    if (tokenExposure + ourUsd > ruleRisk.maxExposurePerTokenUsd) {
      incrementReject("max_exposure_per_token");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "max_exposure_per_token",
      });
      await persistState();
      return;
    }
  }

  const size = ourUsd / event.price;
  if (size <= 0) {
    incrementReject("invalid_notional_or_price");
    await persistState();
    return;
  }

  let eventSlug: string | undefined;
  let outcomeLabel: string | undefined;
  let marketCategory = inferMarketCategory({ market: event.market });
  try {
    const gammaRow = await fetchGammaMarketForClobToken(assetId);
    if (gammaRow) {
      const slug = extractPolymarketEventSlug(gammaRow);
      if (slug) eventSlug = slug;
      const label = outcomeLabelForClobToken(gammaRow, assetId);
      if (label) outcomeLabel = label;
      marketCategory = inferMarketCategory({
        market: event.market,
        eventSlug: slug ?? undefined,
        question:
          typeof gammaRow.question === "string"
            ? gammaRow.question
            : typeof gammaRow.title === "string"
              ? gammaRow.title
              : undefined,
      });
    }
  } catch {
    // Best-effort link metadata only.
  }

  await adapter.postOrder({
    tokenId: assetId,
    side: "BUY",
    price: event.price,
    size,
    market: event.market,
    eventSlug,
    outcomeLabel,
    sourceTrader,
    marketCategory,
    feeRateBps: event.feeRateBps,
    lifecycleReason: "entry",
    ruleId: rule.id,
  });

  if (createdSession) {
    proportionalSessions.set(sessKey, createdSession);
    await registerLongHorizonPolicyOnFirstEntry(sourceTrader, marketKey, assetId);
  }

  copiedFromEvents.add(event.id);
  appliedRulesCount.set(rule.id, (appliedRulesCount.get(rule.id) ?? 0) + 1);
  safetyState.recentEntryTimestamps.push(nowMs);
  logDecision({
    timestamp: new Date().toISOString(),
    eventId: event.id,
    traderAddress: sourceTrader,
    tokenId: assetId,
    side: event.side,
    action: "copy_entry",
    ruleId: rule.id,
    reason: createdSession ? "proportional_first_in_market" : "proportional_scaled_add",
  });
  await persistState();
}

export async function processCopyRules(
  events: MarketTradeEvent[],
  traderProfilesByAddress: Map<string, TraderProfile>,
): Promise<void> {
  if (!isCopyTradingEnabled()) return;
  await ensureLoaded();
  const adapter = getTradingAdapter();
  if (getTradingMode() === "paper") {
    try {
      await evaluateLongHorizonProfitExits(adapter);
    } catch {
      // Best-effort; do not block activity ingestion if Gamma/CLOB lookups fail.
    }
  }

  for (const event of events) {
    const nowMs = Date.parse(event.timestamp);
    rollSafetyDay(nowMs);
    safetyState.recentEntryTimestamps = safetyState.recentEntryTimestamps.filter((ts) => nowMs - ts <= 60 * 60 * 1000);
    if (!event.assetId) continue;
    const sourceTrader = event.traderAddress;
    const traderProfile = traderProfilesByAddress.get(sourceTrader);
    const primaryRule = traderProfile ? chooseRule(traderProfile) : null;
    if (primaryRule && ruleCopyStrategy(primaryRule) === "proportional_market") {
      await handleProportionalMarketCopy(event, primaryRule, adapter, nowMs);
      continue;
    }

    const key = positionKey(sourceTrader, event.assetId);
    const existing = activePositions.get(key);
    const legacyLhBarrier = sessionKeyFromEvent(sourceTrader, event);
    const legacyLhStopped = longHorizonPoliciesByBarrierKey.get(legacyLhBarrier)?.stoppedCopying;

    // Follow-trader exit behavior: if source exits, we close if mapped to that strategy.
    if (event.side === "SELL" && existing?.exitMode === "follow_trader_exit") {
      if (legacyLhStopped) {
        if (!copiedFromEvents.has(event.id)) {
          incrementReject("long_horizon_copy_stopped");
          copiedFromEvents.add(event.id);
          logDecision({
            timestamp: new Date().toISOString(),
            eventId: event.id,
            traderAddress: sourceTrader,
            tokenId: event.assetId,
            side: event.side,
            action: "skip",
            ruleId: existing.ruleId,
            reason: "long_horizon_copy_stopped",
          });
          await persistState();
        }
        continue;
      }
      const closePrice = event.bestBid ?? event.price;
      const estimatedPnl =
        (closePrice - existing.entryPrice) * existing.size -
        closePrice * existing.size * ((event.feeRateBps ?? 0) / 10_000);
      await adapter.closePosition(existing.tokenId, "follow_trader_exit", {
        size: existing.size,
        price: closePrice,
        feeRateBps: event.feeRateBps,
      });
      safetyState.dailyRealizedPnlUsd += estimatedPnl;
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "close_follow_trader_exit",
        ruleId: existing.ruleId,
        reason: "source_trader_sell_follow_exit",
      });
      activePositions.delete(key);
      await persistState();
      continue;
    }

    // Price-based exit checks for tp/sl rules.
    if (existing?.exitMode === "tp_sl") {
      const rule = getRuleById(existing.ruleId);
      if (rule) {
        const exitPriceForTakeProfit = event.bestBid ?? event.price;
        const exitPriceForStopLoss = event.bestAsk ?? event.price;
        const deltaPctTakeProfit = ((exitPriceForTakeProfit - existing.entryPrice) / existing.entryPrice) * 100;
        const deltaPctStopLoss = ((exitPriceForStopLoss - existing.entryPrice) / existing.entryPrice) * 100;
        if (
          deltaPctTakeProfit >= rule.exit.defaultTakeProfitPct ||
          deltaPctStopLoss <= -rule.exit.defaultStopLossPct
        ) {
          const isTp = deltaPctTakeProfit >= rule.exit.defaultTakeProfitPct;
          const closePrice = isTp ? exitPriceForTakeProfit : exitPriceForStopLoss;
          await adapter.closePosition(
            existing.tokenId,
            isTp ? "tp" : "sl",
            {
              size: existing.size,
              price: closePrice,
              feeRateBps: event.feeRateBps,
            },
          );
          const estimatedPnl =
            (closePrice - existing.entryPrice) * existing.size -
            closePrice * existing.size * ((event.feeRateBps ?? 0) / 10_000);
          safetyState.dailyRealizedPnlUsd += estimatedPnl;
          if (!isTp) {
            stopLossAtByTrader.set(existing.sourceTrader, Date.now());
          }
          logDecision({
            timestamp: new Date().toISOString(),
            eventId: event.id,
            traderAddress: sourceTrader,
            tokenId: event.assetId,
            side: event.side,
            action: isTp ? "close_take_profit" : "close_stop_loss",
            ruleId: existing.ruleId,
            reason: isTp ? "tp_threshold_hit" : "sl_threshold_hit",
          });
          activePositions.delete(key);
          await persistState();
          continue;
        }
      }
    }

    // Entry behavior on BUY events only.
    if (event.side !== "BUY") continue;
    if (legacyLhStopped) {
      if (!copiedFromEvents.has(event.id)) {
        incrementReject("long_horizon_copy_stopped");
        copiedFromEvents.add(event.id);
        logDecision({
          timestamp: new Date().toISOString(),
          eventId: event.id,
          traderAddress: sourceTrader,
          tokenId: event.assetId,
          side: event.side,
          action: "skip",
          reason: "long_horizon_copy_stopped",
        });
        await persistState();
      }
      continue;
    }
    if (copiedFromEvents.has(event.id)) {
      incrementReject("duplicate_event");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "duplicate_event",
      });
      await persistState();
      continue;
    }
    if (existing) {
      incrementReject("position_already_open");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "position_already_open",
      });
      await persistState();
      continue;
    }

    const legacyNewMarketExposure = await sourceHasOpenPaperMarketExposure(adapter, sourceTrader, event);
    const legacyNewMarketBarrierKey = sessionKeyFromEvent(sourceTrader, event);
    if (!legacyNewMarketExposure && foregoneLowBalanceMarketKeys.has(legacyNewMarketBarrierKey)) {
      incrementReject("foregone_new_market_low_balance");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "foregone_new_market_low_balance",
      });
      await persistState();
      continue;
    }
    if (!legacyNewMarketExposure && chainConfirmationRequired() && !chainConfirmedMarketKeys.has(legacyNewMarketBarrierKey)) {
      incrementReject("awaiting_chain_market_confirmation");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "awaiting_chain_market_confirmation",
      });
      await persistState();
      continue;
    }
    if (safetyConfig.pauseNewMarketEntries && !legacyNewMarketExposure) {
      incrementReject("pause_new_market_entries");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "pause_new_market_entries",
      });
      await persistState();
      continue;
    }

    if (!traderProfile) {
      incrementReject("missing_trader_profile");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "missing_trader_profile",
      });
      await persistState();
      continue;
    }

    const rule = chooseRule(traderProfile);
    if (!safetyConfig.armed) {
      incrementReject("safety_not_armed");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "safety_not_armed",
      });
      await persistState();
      continue;
    }
    if (safetyConfig.killSwitch) {
      incrementReject("safety_kill_switch");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "safety_kill_switch",
      });
      await persistState();
      continue;
    }
    if (
      safetyConfig.maxDailyLossUsd > 0 &&
      safetyState.dailyRealizedPnlUsd <= -Math.abs(safetyConfig.maxDailyLossUsd)
    ) {
      incrementReject("safety_max_daily_loss");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "safety_max_daily_loss",
      });
      await persistState();
      continue;
    }
    if (
      safetyConfig.maxTradesPerHour > 0 &&
      safetyState.recentEntryTimestamps.length >= safetyConfig.maxTradesPerHour
    ) {
      incrementReject("safety_max_trades_per_hour");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "safety_max_trades_per_hour",
      });
      await persistState();
      continue;
    }
    if (!rule) {
      incrementReject("no_matching_rule");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        reason: "no_matching_rule",
      });
      await persistState();
      continue;
    }

    const ruleRisk = rule.risk;
    if (ruleRisk?.maxConcurrentPositions !== undefined && ruleRisk.maxConcurrentPositions > 0) {
      const activeCount = getActivePositionsForRule(rule.id).length;
      if (activeCount >= ruleRisk.maxConcurrentPositions) {
        incrementReject("max_concurrent_positions");
        logDecision({
          timestamp: new Date().toISOString(),
          eventId: event.id,
          traderAddress: sourceTrader,
          tokenId: event.assetId,
          side: event.side,
          action: "skip",
          ruleId: rule.id,
          reason: "max_concurrent_positions",
        });
        await persistState();
        continue;
      }
    }

    if (ruleRisk?.cooldownAfterStopLossMinutes !== undefined && ruleRisk.cooldownAfterStopLossMinutes > 0) {
      const lastStopLossAt = stopLossAtByTrader.get(sourceTrader);
      if (lastStopLossAt) {
        const elapsedMinutes = (Date.now() - lastStopLossAt) / (60 * 1000);
        if (elapsedMinutes < ruleRisk.cooldownAfterStopLossMinutes) {
          incrementReject("cooldown_after_stop_loss");
          logDecision({
            timestamp: new Date().toISOString(),
            eventId: event.id,
            traderAddress: sourceTrader,
            tokenId: event.assetId,
            side: event.side,
            action: "skip",
            ruleId: rule.id,
            reason: "cooldown_after_stop_loss",
          });
          await persistState();
          continue;
        }
      }
    }

    if (!legacyNewMarketExposure) {
      const walletForNewMarket = await adapter.getWalletBalance();
      if (walletForNewMarket.available + 1e-9 < MIN_AVAILABLE_USD_FOR_NEW_MARKET) {
        foregoneLowBalanceMarketKeys.add(legacyNewMarketBarrierKey);
        incrementReject("insufficient_available_new_market_foregone");
        logDecision({
          timestamp: new Date().toISOString(),
          eventId: event.id,
          traderAddress: sourceTrader,
          tokenId: event.assetId,
          side: event.side,
          action: "skip",
          ruleId: rule.id,
          reason: "insufficient_available_new_market_foregone",
        });
        await persistState();
        continue;
      }
    }

    const copyNotional = await computeCopySizeUsd(rule);
    if (copyNotional <= 0 || event.price <= 0) {
      incrementReject("invalid_notional_or_price");
      logDecision({
        timestamp: new Date().toISOString(),
        eventId: event.id,
        traderAddress: sourceTrader,
        tokenId: event.assetId,
        side: event.side,
        action: "skip",
        ruleId: rule.id,
        reason: "invalid_notional_or_price",
      });
      await persistState();
      continue;
    }

    if (ruleRisk?.maxExposurePerTraderUsd !== undefined && ruleRisk.maxExposurePerTraderUsd > 0) {
      const traderExposure = sumExposureUsdByRule(rule.id, sourceTrader);
      if (traderExposure + copyNotional > ruleRisk.maxExposurePerTraderUsd) {
        incrementReject("max_exposure_per_trader");
        logDecision({
          timestamp: new Date().toISOString(),
          eventId: event.id,
          traderAddress: sourceTrader,
          tokenId: event.assetId,
          side: event.side,
          action: "skip",
          ruleId: rule.id,
          reason: "max_exposure_per_trader",
        });
        await persistState();
        continue;
      }
    }

    if (ruleRisk?.maxExposurePerTokenUsd !== undefined && ruleRisk.maxExposurePerTokenUsd > 0) {
      const tokenExposure = sumExposureUsdByRule(rule.id, undefined, event.assetId);
      if (tokenExposure + copyNotional > ruleRisk.maxExposurePerTokenUsd) {
        incrementReject("max_exposure_per_token");
        logDecision({
          timestamp: new Date().toISOString(),
          eventId: event.id,
          traderAddress: sourceTrader,
          tokenId: event.assetId,
          side: event.side,
          action: "skip",
          ruleId: rule.id,
          reason: "max_exposure_per_token",
        });
        await persistState();
        continue;
      }
    }

    const size = copyNotional / event.price;

    let eventSlug: string | undefined;
    let outcomeLabel: string | undefined;
    let marketCategory = inferMarketCategory({ market: event.market });
    try {
      const gammaRow = await fetchGammaMarketForClobToken(event.assetId);
      if (gammaRow) {
        const slug = extractPolymarketEventSlug(gammaRow);
        if (slug) eventSlug = slug;
        const label = outcomeLabelForClobToken(gammaRow, event.assetId);
        if (label) outcomeLabel = label;
        marketCategory = inferMarketCategory({
          market: event.market,
          eventSlug: slug ?? undefined,
          question:
            typeof gammaRow.question === "string"
              ? gammaRow.question
              : typeof gammaRow.title === "string"
                ? gammaRow.title
                : undefined,
        });
      }
    } catch {
      // Best-effort link metadata only.
    }

    await adapter.postOrder({
      tokenId: event.assetId,
      side: "BUY",
      price: event.price,
      size,
      market: event.market,
      eventSlug,
      outcomeLabel,
      sourceTrader,
      marketCategory,
      feeRateBps: event.feeRateBps,
      lifecycleReason: "entry",
      ruleId: rule.id,
    });

    const profitPct = traderProfitPct(traderProfile);
    const exitMode: ExitMode =
      rule.exit.followTraderExitAlways ||
      (rule.exit.followTraderExitMinProfitPct !== undefined &&
        profitPct >= rule.exit.followTraderExitMinProfitPct)
        ? "follow_trader_exit"
        : "tp_sl";

    activePositions.set(key, {
      tokenId: event.assetId,
      sourceTrader,
      ruleId: rule.id,
      exitMode,
      entryPrice: event.price,
      size,
      createdAtMs: Date.now(),
    });
    const legacyMarketKey = event.conditionId?.trim() || `token:${event.assetId}`;
    await registerLongHorizonPolicyOnFirstEntry(sourceTrader, legacyMarketKey, event.assetId);
    copiedFromEvents.add(event.id);
    appliedRulesCount.set(rule.id, (appliedRulesCount.get(rule.id) ?? 0) + 1);
    safetyState.recentEntryTimestamps.push(nowMs);
    logDecision({
      timestamp: new Date().toISOString(),
      eventId: event.id,
      traderAddress: sourceTrader,
      tokenId: event.assetId,
      side: event.side,
      action: "copy_entry",
      ruleId: rule.id,
      reason: "entry_conditions_matched",
    });
    await persistState();
  }
}

const MAX_RESOLUTION_POLL_TOKENS = 60;
let resolutionPollCursor = 0;

async function probeResolutionForToken(tokenId: string): Promise<void> {
  const market = await fetchGammaMarketForClobToken(tokenId);
  if (market) {
    const winning = winningClobTokenIdFromClosedGammaMarket(market);
    const assetIds = parseClobTokenIdsFromMarket(market);
    if (winning && assetIds.length >= 2) {
      const conditionId =
        typeof market.conditionId === "string"
          ? market.conditionId
          : typeof market.condition_id === "string"
            ? market.condition_id
            : undefined;
      await settlePaperMarketResolution({
        winningTokenId: winning,
        assetIds,
        source: "poll",
        conditionId,
      });
      return;
    }
  }

  // Do not infer settlement from CLOB prices alone while Gamma still shows the market open.
  // Long-shot outcomes (e.g. <2% implied) have tight books near 0 and would match "settled loser"
  // heuristics even though the event is still trading (see inferBinaryTokenSettlementFromBidAsk).
  const gammaClosed = Boolean(market && isClosedMarket(market));
  if (!gammaClosed) {
    return;
  }

  const sides = await fetchClobBidAsk(tokenId);
  const inferred = inferBinaryTokenSettlementFromBidAsk(sides.bid, sides.ask);
  if (inferred === null) return;

  const pair = await fetchClobBinaryTokenPair(tokenId);
  if (!pair) return;
  const { primaryTokenId: a, secondaryTokenId: b, conditionId: clobCondition } = pair;
  if (tokenId !== a && tokenId !== b) return;
  const other = tokenId === a ? b : a;
  const winningTokenId = inferred === 1 ? tokenId : other;
  await settlePaperMarketResolution({
    winningTokenId,
    assetIds: [a, b],
    source: "poll",
    conditionId: clobCondition,
    decisionReason: "clob_mid_resolved",
  });
}

export async function settlePaperMarketResolution(params: {
  winningTokenId: string;
  assetIds: string[];
  source: "websocket" | "poll";
  conditionId?: string;
  /** Overrides default gamma/clob decision log reason when set. */
  decisionReason?: string;
}): Promise<void> {
  if (!isCopyTradingEnabled()) return;
  await ensureLoaded();
  if (getTradingMode() !== "paper") return;
  const winning = params.winningTokenId;
  const assetSet = new Set(params.assetIds.filter(Boolean));
  if (!winning || assetSet.size === 0) return;
  assetSet.add(winning);

  const adapter = getTradingAdapter();
  const openPaper = await adapter.getOpenPositions();
  const paperByToken = new Map(openPaper.map((p) => [p.tokenId, p]));

  const tokenIdsToTouch = new Set<string>();
  for (const pos of activePositions.values()) {
    if (assetSet.has(pos.tokenId)) tokenIdsToTouch.add(pos.tokenId);
  }
  for (const p of openPaper) {
    if (assetSet.has(p.tokenId)) tokenIdsToTouch.add(p.tokenId);
  }
  if (tokenIdsToTouch.size === 0) return;

  const nowMs = Date.now();
  rollSafetyDay(nowMs);
  const nowIso = new Date(nowMs).toISOString();
  const eventId = `resolution:${params.conditionId ?? "unknown"}:${winning}:${params.source}`;

  for (const tokenId of tokenIdsToTouch) {
    const resolutionPrice = tokenId === winning ? 1 : 0;
    const paperPos = paperByToken.get(tokenId);
    const ruleEntries = [...activePositions.entries()].filter(([, p]) => p.tokenId === tokenId);
    const ruleSample = ruleEntries[0]?.[1];
    const entry = paperPos?.averagePrice ?? ruleSample?.entryPrice ?? 0;
    const size = paperPos?.size ?? ruleSample?.size ?? 0;
    const estimatedPnl = (resolutionPrice - entry) * size;

    if (paperPos && paperPos.size > 0) {
      await adapter.closePosition(tokenId, "market_resolution", {
        price: resolutionPrice,
        size: paperPos.size,
        feeRateBps: 0,
      });
    }
    if (Number.isFinite(estimatedPnl)) {
      safetyState.dailyRealizedPnlUsd += estimatedPnl;
    }

    for (const [key, pos] of ruleEntries) {
      activePositions.delete(key);
      logDecision({
        timestamp: nowIso,
        eventId,
        traderAddress: pos.sourceTrader,
        tokenId,
        side: "SELL",
        action: "close_market_resolution",
        ruleId: pos.ruleId,
        reason:
          params.decisionReason ??
          (params.source === "poll" ? "gamma_market_resolved" : "clob_market_resolved"),
      });
    }
  }

  await persistState();
}

export async function pollPaperMarketResolutionsFromGamma(): Promise<void> {
  if (!isCopyTradingEnabled()) return;
  if (getTradingMode() !== "paper") return;
  await ensureLoaded();
  const adapter = getTradingAdapter();
  const openPaper = await adapter.getOpenPositions();
  const tokenIds = new Set<string>();
  for (const p of openPaper) {
    tokenIds.add(p.tokenId);
  }
  for (const pos of activePositions.values()) {
    tokenIds.add(pos.tokenId);
  }
  const all = [...tokenIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = all.length;
  if (n === 0) return;
  const start = resolutionPollCursor % n;
  const rotated = [...all.slice(start), ...all.slice(0, start)];
  const take = Math.min(MAX_RESOLUTION_POLL_TOKENS, n);
  const list = rotated.slice(0, take);
  resolutionPollCursor = (resolutionPollCursor + list.length) % n;
  const batchSize = 6;
  for (let i = 0; i < list.length; i += batchSize) {
    const batch = list.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (tokenId) => {
        try {
          await probeResolutionForToken(tokenId);
        } catch {
          // Ignore per-token Gamma failures during background poll.
        }
      }),
    );
  }
}

export async function sweepAllPaperMarketResolutionsFromGamma(options?: {
  maxTokens?: number;
  batchSize?: number;
  pauseMs?: number;
}): Promise<{ attempted: number }> {
  if (!isCopyTradingEnabled()) return { attempted: 0 };
  if (getTradingMode() !== "paper") return { attempted: 0 };
  await ensureLoaded();
  const adapter = getTradingAdapter();
  const openPaper = await adapter.getOpenPositions();
  const tokenIds = new Set<string>();
  for (const p of openPaper) {
    tokenIds.add(p.tokenId);
  }
  for (const pos of activePositions.values()) {
    tokenIds.add(pos.tokenId);
  }
  const list = [...tokenIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const cap = options?.maxTokens ?? 50_000;
  const toScan = list.slice(0, Math.min(cap, list.length));
  const batchSize = options?.batchSize ?? 12;
  const pauseMs = options?.pauseMs ?? 80;

  for (let i = 0; i < toScan.length; i += batchSize) {
    const batch = toScan.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (tokenId) => {
        try {
          await probeResolutionForToken(tokenId);
        } catch {
          // ignore
        }
      }),
    );
    if (i + batchSize < toScan.length && pauseMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }
  return { attempted: toScan.length };
}

export function getCopyRules(): CopyRule[] {
  return rules.slice();
}

export function setCopyRules(next: CopyRule[]): void {
  rules.length = 0;
  rules.push(...next);
  loaded = true;
  void persistState();
}

export async function hydrateRuleEngineState(): Promise<void> {
  await ensureLoaded();
}

/** Called when Polygon ERC-1155 logs show activity for a tracked wallet + outcome token (before mirroring from the activity API). */
export async function recordChainConfirmedMarketForTrader(rawTrader: string, tokenId: string): Promise<void> {
  await ensureLoaded();
  const sourceTrader = rawTrader.toLowerCase();
  let changed = false;
  let cond: string | null = null;
  try {
    cond = await fetchConditionIdByClobToken(tokenId);
  } catch {
    cond = null;
  }
  const trimmed = cond?.trim();
  if (trimmed) {
    const mk = normalizeMarketKeyForSession(trimmed);
    const k = proportionalSessionKey(sourceTrader, mk);
    if (!chainConfirmedMarketKeys.has(k)) {
      chainConfirmedMarketKeys.add(k);
      changed = true;
    }
  }
  const tk = proportionalSessionKey(sourceTrader, `token:${tokenId}`);
  if (!chainConfirmedMarketKeys.has(tk)) {
    chainConfirmedMarketKeys.add(tk);
    changed = true;
  }
  if (changed) await persistState();
}

export function getRuleEngineState(): {
  activeCopiedPositions: ActiveCopiedPosition[];
  proportionalMarketSessions: ProportionalMarketSession[];
  longHorizonMarketPolicies: LongHorizonMarketPolicy[];
  appliedRulesCount: Record<string, number>;
  rejectedReasonCount: Record<string, number>;
  recentDecisions: RuleDecisionLogEntry[];
  safety: {
    config: typeof safetyConfig;
    state: typeof safetyState;
  };
} {
  return {
    activeCopiedPositions: Array.from(activePositions.values()),
    proportionalMarketSessions: Array.from(proportionalSessions.values()),
    longHorizonMarketPolicies: [...longHorizonPoliciesByBarrierKey.values()],
    appliedRulesCount: Object.fromEntries(appliedRulesCount.entries()),
    rejectedReasonCount: Object.fromEntries(rejectedReasonCount.entries()),
    recentDecisions: decisionLog.slice(0, 100),
    safety: {
      config: { ...safetyConfig },
      state: { ...safetyState, recentEntryTimestamps: safetyState.recentEntryTimestamps.slice() },
    },
  };
}

export function getSafetyConfig(): typeof safetyConfig {
  return { ...safetyConfig };
}

export async function setSafetyConfig(next: Partial<typeof safetyConfig>): Promise<void> {
  await ensureLoaded();
  if (next.armed !== undefined) safetyConfig.armed = Boolean(next.armed);
  if (next.killSwitch !== undefined) safetyConfig.killSwitch = Boolean(next.killSwitch);
  if (next.maxDailyLossUsd !== undefined) safetyConfig.maxDailyLossUsd = Math.max(0, Number(next.maxDailyLossUsd));
  if (next.maxTradesPerHour !== undefined) safetyConfig.maxTradesPerHour = Math.max(0, Math.floor(Number(next.maxTradesPerHour)));
  if (next.pauseNewMarketEntries !== undefined) {
    safetyConfig.pauseNewMarketEntries = Boolean(next.pauseNewMarketEntries);
  }
  await persistState();
}
