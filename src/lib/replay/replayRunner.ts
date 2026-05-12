import { getReplayTimeline } from "../activity/activityStore";
import { traderSatisfiedEntryConditions } from "../strategy/ruleEntryMatch";
import { CopyRule, ExitMode } from "../strategy/types";
import type { TraderProfile } from "../types";

interface ReplayPosition {
  sourceTrader: string;
  tokenId: string;
  ruleId: string;
  exitMode: ExitMode;
  entryPrice: number;
  size: number;
  entryFeePaid: number;
}

interface RuleReplayStats {
  entries: number;
  exitsTp: number;
  exitsSl: number;
  exitsFollowTrader: number;
  skips: number;
  realizedPnl: number;
  rejectReasons: Record<string, number>;
}

interface ReplayTraderStats {
  wageredUsd: number;
  realizedPnlUsd: number;
  tradeTimestamps: number[];
}

export interface ReplayRunResult {
  window: { fromMs: number; toMs: number; assetId?: string };
  equityCurve: Array<{
    timestampMs: number;
    equity: number;
    availableBalance: number;
    realizedPnl: number;
    unrealizedPnl: number;
  }>;
  totals: {
    eventsProcessed: number;
    quoteUpdatesProcessed: number;
    entries: number;
    exits: number;
    openPositions: number;
    realizedPnl: number;
    endingAvailableBalance: number;
    endingEquity: number;
    maxDrawdownUsd: number;
    maxDrawdownPct: number;
    closedTrades: number;
    winRate: number;
    averageWin: number;
    averageLoss: number;
    profitFactor: number | null;
  };
  perRule: Record<string, RuleReplayStats>;
}

function positionKey(sourceTrader: string, tokenId: string): string {
  return `${sourceTrader}:${tokenId}`;
}

function traderProfitPct(trader: ReplayTraderStats): number {
  if (trader.wageredUsd <= 0) return 0;
  return (trader.realizedPnlUsd / trader.wageredUsd) * 100;
}

/** Approximate profile for category bypass checks during replay (live engine uses full profiles). */
function replayStatsAsTraderProfile(stats: ReplayTraderStats, trades24h: number): TraderProfile {
  const tradeCount = stats.tradeTimestamps.length;
  const lastTs = tradeCount > 0 ? stats.tradeTimestamps[tradeCount - 1] : undefined;
  return {
    id: "",
    address: "",
    realizedPnlUsd: stats.realizedPnlUsd,
    wageredUsd: stats.wageredUsd,
    winRate: 0.55,
    tradeCount: Math.max(tradeCount, 1),
    activeDays: Math.min(30, Math.max(1, Math.ceil(tradeCount / 5))),
    recent30dPnlUsd: stats.realizedPnlUsd > 0 ? stats.realizedPnlUsd * 0.3 : 0,
    recent30dTrades: Math.min(tradeCount, 40),
    trades24h,
    avgSpreadBps: 35,
    lastTradeAtMs: lastTs,
  };
}

function chooseRule(rules: CopyRule[], trader: ReplayTraderStats, trades24h: number): CopyRule | null {
  const profitPct = traderProfitPct(trader);
  const profile = replayStatsAsTraderProfile(trader, trades24h);
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!traderSatisfiedEntryConditions(rule.entry, profitPct, trades24h, profile)) continue;
    return rule;
  }
  return null;
}

function ensureRuleStats(store: Map<string, RuleReplayStats>, ruleId: string): RuleReplayStats {
  const existing = store.get(ruleId);
  if (existing) return existing;
  const created: RuleReplayStats = {
    entries: 0,
    exitsTp: 0,
    exitsSl: 0,
    exitsFollowTrader: 0,
    skips: 0,
    realizedPnl: 0,
    rejectReasons: {},
  };
  store.set(ruleId, created);
  return created;
}

function recordSkip(store: Map<string, RuleReplayStats>, ruleId: string, reason: string): void {
  const stats = ensureRuleStats(store, ruleId);
  stats.skips += 1;
  stats.rejectReasons[reason] = (stats.rejectReasons[reason] ?? 0) + 1;
}

export async function runReplay(input: {
  fromMs: number;
  toMs: number;
  assetId?: string;
  rules: CopyRule[];
  startingBalanceUsd?: number;
  slippageBps?: number;
  entryLatencyMs?: number;
  exitLatencyMs?: number;
}): Promise<ReplayRunResult> {
  const timeline = await getReplayTimeline({
    fromMs: input.fromMs,
    toMs: input.toMs,
    assetId: input.assetId,
  });
  const rules = input.rules.filter((rule) => rule.enabled);
  const slippageBps = Math.max(0, input.slippageBps ?? 0);
  const entryLatencyMs = Math.max(0, input.entryLatencyMs ?? 0);
  const exitLatencyMs = Math.max(0, input.exitLatencyMs ?? 0);
  const ruleStats = new Map<string, RuleReplayStats>();
  for (const rule of rules) {
    ensureRuleStats(ruleStats, rule.id);
  }

  const quoteByAsset = new Map<
    string,
    { bestBid?: number; bestAsk?: number; spread?: number; feeRateBps?: number }
  >();
  for (const quote of timeline.quotes) {
    const existing = quoteByAsset.get(quote.assetId) ?? {};
    quoteByAsset.set(quote.assetId, {
      bestBid: quote.bestBid ?? existing.bestBid,
      bestAsk: quote.bestAsk ?? existing.bestAsk,
      spread: quote.spread ?? existing.spread,
      feeRateBps: quote.feeRateBps ?? existing.feeRateBps,
    });
  }

  const activePositions = new Map<string, ReplayPosition>();
  const copiedEventIds = new Set<string>();
  const stopLossAtByTrader = new Map<string, number>();
  const traderStatsByAddress = new Map<string, ReplayTraderStats>();
  let availableBalance = input.startingBalanceUsd ?? 10_000;
  let realizedPnl = 0;
  let exits = 0;
  const closedPnls: number[] = [];
  const equityCurve: ReplayRunResult["equityCurve"] = [];
  let peakEquity = input.startingBalanceUsd ?? 10_000;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;

  const computeUnrealizedPnl = (): number => {
    let total = 0;
    for (const position of activePositions.values()) {
      const quote = quoteByAsset.get(position.tokenId);
      const markPrice = quote?.bestBid ?? quote?.bestAsk ?? position.entryPrice;
      const markNotional = markPrice * position.size;
      const entryCost = position.entryPrice * position.size + position.entryFeePaid;
      total += markNotional - entryCost;
    }
    return total;
  };

  const recordEquityPoint = (timestampMs: number): void => {
    const unrealizedPnl = computeUnrealizedPnl();
    const equity = availableBalance + unrealizedPnl;
    if (equity > peakEquity) peakEquity = equity;
    const drawdownUsd = Math.max(0, peakEquity - equity);
    const drawdownPct = peakEquity > 0 ? (drawdownUsd / peakEquity) * 100 : 0;
    if (drawdownUsd > maxDrawdownUsd) maxDrawdownUsd = drawdownUsd;
    if (drawdownPct > maxDrawdownPct) maxDrawdownPct = drawdownPct;
    equityCurve.push({
      timestampMs,
      equity,
      availableBalance,
      realizedPnl,
      unrealizedPnl,
    });
  };

  for (const event of timeline.events) {
    if (!event.assetId) continue;
    const eventTs = Date.parse(event.timestamp);
    const sourceTrader = event.traderAddress;
    const key = positionKey(sourceTrader, event.assetId);
    const existing = activePositions.get(key);
    const currentStats = traderStatsByAddress.get(sourceTrader) ?? {
      wageredUsd: 0,
      realizedPnlUsd: 0,
      tradeTimestamps: [],
    };
    const prunedTimestamps = currentStats.tradeTimestamps.filter(
      (timestamp) => timestamp >= eventTs - 24 * 60 * 60 * 1000,
    );
    const priorStats: ReplayTraderStats = {
      wageredUsd: currentStats.wageredUsd,
      realizedPnlUsd: currentStats.realizedPnlUsd,
      tradeTimestamps: prunedTimestamps,
    };
    const sideSign = event.side === "SELL" ? 1 : -1;
    traderStatsByAddress.set(sourceTrader, {
      wageredUsd: priorStats.wageredUsd + Math.max(0, event.price * event.size),
      realizedPnlUsd: priorStats.realizedPnlUsd + sideSign * Math.max(0, event.price * event.size),
      tradeTimestamps: [...priorStats.tradeTimestamps, eventTs],
    });
    const marketQuote = quoteByAsset.get(event.assetId);
    const bestBid = event.bestBid ?? marketQuote?.bestBid;
    const bestAsk = event.bestAsk ?? marketQuote?.bestAsk;
    const feeRateBps = event.feeRateBps ?? marketQuote?.feeRateBps ?? 0;

    if (event.side === "SELL" && existing?.exitMode === "follow_trader_exit") {
      const signalExitPrice = bestBid ?? event.price;
      const exitPenalty = (slippageBps / 10_000) + exitLatencyMs / 1_000_000;
      const exitPrice = signalExitPrice * Math.max(0, 1 - exitPenalty);
      const exitNotional = exitPrice * existing.size;
      const exitFee = exitNotional * (feeRateBps / 10_000);
      const costBasis = existing.entryPrice * existing.size + existing.entryFeePaid;
      const pnl = exitNotional - exitFee - costBasis;
      realizedPnl += pnl;
      closedPnls.push(pnl);
      availableBalance += exitNotional - exitFee;
      activePositions.delete(key);
      const stats = ensureRuleStats(ruleStats, existing.ruleId);
      stats.exitsFollowTrader += 1;
      stats.realizedPnl += pnl;
      exits += 1;
      recordEquityPoint(eventTs);
      continue;
    }

    if (existing?.exitMode === "tp_sl") {
      const rule = rules.find((item) => item.id === existing.ruleId);
      if (rule) {
        const tpExitPrice = bestBid ?? event.price;
        const slExitPrice = bestAsk ?? event.price;
        const tpPct = ((tpExitPrice - existing.entryPrice) / existing.entryPrice) * 100;
        const slPct = ((slExitPrice - existing.entryPrice) / existing.entryPrice) * 100;
        if (tpPct >= rule.exit.defaultTakeProfitPct || slPct <= -rule.exit.defaultStopLossPct) {
          const isTp = tpPct >= rule.exit.defaultTakeProfitPct;
          const signalExitPrice = isTp ? tpExitPrice : slExitPrice;
          const exitPenalty = (slippageBps / 10_000) + exitLatencyMs / 1_000_000;
          const exitPrice = signalExitPrice * Math.max(0, 1 - exitPenalty);
          const exitNotional = exitPrice * existing.size;
          const exitFee = exitNotional * (feeRateBps / 10_000);
          const costBasis = existing.entryPrice * existing.size + existing.entryFeePaid;
          const pnl = exitNotional - exitFee - costBasis;
          realizedPnl += pnl;
          closedPnls.push(pnl);
          availableBalance += exitNotional - exitFee;
          activePositions.delete(key);
          const stats = ensureRuleStats(ruleStats, existing.ruleId);
          if (isTp) {
            stats.exitsTp += 1;
          } else {
            stats.exitsSl += 1;
            stopLossAtByTrader.set(sourceTrader, eventTs);
          }
          stats.realizedPnl += pnl;
          exits += 1;
          recordEquityPoint(eventTs);
          continue;
        }
      }
    }

    if (event.side !== "BUY") continue;
    if (copiedEventIds.has(event.id)) continue;
    if (existing) continue;
    const rule = chooseRule(rules, priorStats, priorStats.tradeTimestamps.length);
    if (!rule) continue;

    const ruleRisk = rule.risk;
    const stats = ensureRuleStats(ruleStats, rule.id);
    const rulePositions = Array.from(activePositions.values()).filter((position) => position.ruleId === rule.id);
    if (
      ruleRisk?.maxConcurrentPositions !== undefined &&
      ruleRisk.maxConcurrentPositions > 0 &&
      rulePositions.length >= ruleRisk.maxConcurrentPositions
    ) {
      recordSkip(ruleStats, rule.id, "max_concurrent_positions");
      continue;
    }
    if (ruleRisk?.cooldownAfterStopLossMinutes !== undefined && ruleRisk.cooldownAfterStopLossMinutes > 0) {
      const lastSlAt = stopLossAtByTrader.get(sourceTrader);
      if (lastSlAt && (eventTs - lastSlAt) / (60 * 1000) < ruleRisk.cooldownAfterStopLossMinutes) {
        recordSkip(ruleStats, rule.id, "cooldown_after_stop_loss");
        continue;
      }
    }

    const copyNotional =
      rule.sizing.mode === "fixed_usd" ? rule.sizing.value : (availableBalance * rule.sizing.value) / 100;
    if (copyNotional <= 0 || event.price <= 0) {
      recordSkip(ruleStats, rule.id, "invalid_notional_or_price");
      continue;
    }
    if (copyNotional > availableBalance) {
      recordSkip(ruleStats, rule.id, "insufficient_balance");
      continue;
    }

    const traderExposure = rulePositions
      .filter((position) => position.sourceTrader === sourceTrader)
      .reduce((sum, position) => sum + position.entryPrice * position.size, 0);
    if (
      ruleRisk?.maxExposurePerTraderUsd !== undefined &&
      ruleRisk.maxExposurePerTraderUsd > 0 &&
      traderExposure + copyNotional > ruleRisk.maxExposurePerTraderUsd
    ) {
      recordSkip(ruleStats, rule.id, "max_exposure_per_trader");
      continue;
    }

    const tokenExposure = rulePositions
      .filter((position) => position.tokenId === event.assetId)
      .reduce((sum, position) => sum + position.entryPrice * position.size, 0);
    if (
      ruleRisk?.maxExposurePerTokenUsd !== undefined &&
      ruleRisk.maxExposurePerTokenUsd > 0 &&
      tokenExposure + copyNotional > ruleRisk.maxExposurePerTokenUsd
    ) {
      recordSkip(ruleStats, rule.id, "max_exposure_per_token");
      continue;
    }

    const latencyPenalty = 1 + (slippageBps / 10_000) + entryLatencyMs / 1_000_000;
    const executedEntryPrice = event.price * latencyPenalty;
    const size = copyNotional / executedEntryPrice;
    const executedNotional = executedEntryPrice * size;
    const entryFee = executedNotional * (feeRateBps / 10_000);
    availableBalance -= executedNotional + entryFee;
    copiedEventIds.add(event.id);
    const profitPct = traderProfitPct(priorStats);
    const exitMode: ExitMode =
      rule.exit.followTraderExitAlways ||
      (rule.exit.followTraderExitMinProfitPct !== undefined &&
      profitPct >= rule.exit.followTraderExitMinProfitPct)
        ? "follow_trader_exit"
        : "tp_sl";
    activePositions.set(key, {
      sourceTrader,
      tokenId: event.assetId,
      ruleId: rule.id,
      exitMode,
      entryPrice: executedEntryPrice,
      size,
      entryFeePaid: entryFee,
    });
    stats.entries += 1;
    recordEquityPoint(eventTs);

  }

  const perRule = Object.fromEntries(ruleStats.entries());
  if (equityCurve.length === 0) {
    recordEquityPoint(input.fromMs);
  }
  const wins = closedPnls.filter((pnl) => pnl > 0);
  const losses = closedPnls.filter((pnl) => pnl < 0);
  const totalWins = wins.reduce((sum, value) => sum + value, 0);
  const totalLossAbs = losses.reduce((sum, value) => sum + Math.abs(value), 0);
  const closedTrades = closedPnls.length;
  const winRate = closedTrades > 0 ? (wins.length / closedTrades) * 100 : 0;
  const averageWin = wins.length > 0 ? totalWins / wins.length : 0;
  const averageLoss = losses.length > 0 ? losses.reduce((sum, value) => sum + value, 0) / losses.length : 0;
  const profitFactor = totalLossAbs > 0 ? totalWins / totalLossAbs : wins.length > 0 ? Number.POSITIVE_INFINITY : null;
  const endingEquity = availableBalance + computeUnrealizedPnl();
  return {
    window: { fromMs: input.fromMs, toMs: input.toMs, assetId: input.assetId },
    equityCurve,
    totals: {
      eventsProcessed: timeline.events.length,
      quoteUpdatesProcessed: timeline.quotes.length,
      entries: Object.values(perRule).reduce((sum, stats) => sum + stats.entries, 0),
      exits,
      openPositions: activePositions.size,
      realizedPnl,
      endingAvailableBalance: availableBalance,
      endingEquity,
      maxDrawdownUsd,
      maxDrawdownPct,
      closedTrades,
      winRate,
      averageWin,
      averageLoss,
      profitFactor,
    },
    perRule,
  };
}
