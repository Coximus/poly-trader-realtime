import type { TraderCategory, TraderProfile } from "../types";

export type EntrySizingMode = "percent_wallet" | "fixed_usd";
export type ExitMode = "tp_sl" | "follow_trader_exit";

/**
 * - `legacy_per_trade` (default): first BUY on an outcome token opens one position; later BUYs on same token skipped.
 * - `proportional_market`: first BUY in a **condition/market** seeds scale = our_first_usd / their_first_usd (capped by
 *   maxFirstEntryPctOfWallet); further BUY/SELL in that market mirror at `scale * source_notional`.
 */
export type CopyStrategy = "legacy_per_trade" | "proportional_market";

/** Tracks proportional copy state per source trader + market (condition). */
export interface ProportionalMarketSession {
  sourceTrader: string;
  /** Polymarket condition id or `token:${assetId}` fallback. */
  marketKey: string;
  ruleId: string;
  /** our_first_usd / source_first_usd */
  scale: number;
  sourceFirstNotionalUsd: number;
  ourFirstNotionalUsd: number;
  createdAtMs: number;
}

export interface CopyEntryConditions {
  minProfitPct?: number;
  minTrades24h?: number;
  /**
   * When set, traders who have **all** of these category assignments (same logic as the
   * Traders leaderboard) skip `minProfitPct` and `minTrades24h` for this rule only.
   */
  bypassMinFiltersWhenAllCategoriesMatch?: TraderCategory[];
  /**
   * When true together with `bypassMinFiltersWhenAllCategoriesMatch`, this rule matches **only**
   * those traders (mins are ignored). Traders who do not get every category continue to the
   * next rule in the list.
   */
  requireBypassMatch?: boolean;
}

export interface CopyExitPolicy {
  defaultTakeProfitPct: number;
  defaultStopLossPct: number;
  followTraderExitAlways?: boolean;
  followTraderExitMinProfitPct?: number;
}

export interface CopyRiskPolicy {
  maxConcurrentPositions?: number;
  maxExposurePerTraderUsd?: number;
  maxExposurePerTokenUsd?: number;
  cooldownAfterStopLossMinutes?: number;
}

export interface CopyRule {
  id: string;
  name: string;
  enabled: boolean;
  entry: CopyEntryConditions;
  sizing: {
    mode: EntrySizingMode;
    value: number;
  };
  exit: CopyExitPolicy;
  risk?: CopyRiskPolicy;
  /** Defaults to legacy one-position-per-token behavior. */
  copyStrategy?: CopyStrategy;
  /**
   * For `proportional_market`: max fraction of **total** wallet equity (paper: available + MTM) for the
   * first copied BUY in a new market. Later trades use `scale * source_trade_usd`.
   */
  maxFirstEntryPctOfWallet?: number;
}

export interface ActiveCopiedPosition {
  tokenId: string;
  sourceTrader: string;
  ruleId: string;
  exitMode: ExitMode;
  entryPrice: number;
  size: number;
  createdAtMs: number;
}

/**
 * When Gamma `endDate` is &gt;24h away, we can take paper profit at 20% unrealized and then stop mirroring
 * that source in that market (barrier key = source + condition / token).
 */
export interface LongHorizonMarketPolicy {
  barrierKey: string;
  sourceTrader: string;
  marketKey: string;
  conditionId: string | null;
  endDateMs: number | null;
  /** Eligible for 20% mark-to-exit + permanent stop-copy for this trader+market. */
  takeProfit20PctEnabled: boolean;
  /** We closed at target and will not mirror further trades for this barrier key. */
  stoppedCopying: boolean;
}

export interface RuleDecisionContext {
  trader: TraderProfile;
}
