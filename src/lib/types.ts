export type TraderCategory =
  | "ConsistentlyProfitable"
  | "HighConvictionOutlier"
  | "RecentMomentum"
  | "HighAccuracySmallSample"
  | "CopyabilityPreferred";

export type Confidence = "high" | "medium" | "low";

export interface TraderProfile {
  id: string;
  address: string;
  realizedPnlUsd: number;
  wageredUsd: number;
  winRate: number;
  tradeCount: number;
  activeDays: number;
  recent30dPnlUsd: number;
  recent30dTrades: number;
  trades24h: number;
  avgSpreadBps: number;
  lastTradeAtMs?: number;
}

export interface TraderScoreBreakdown {
  profitability: number;
  consistency: number;
  confidence: number;
  copyability: number;
  total: number;
}

export interface TraderCategoryAssignment {
  category: TraderCategory;
  confidence: Confidence;
  reason: string;
}

export interface RankedTrader {
  profile: TraderProfile;
  score: TraderScoreBreakdown;
  categories: TraderCategoryAssignment[];
}

export interface MarketTradeEvent {
  id: string;
  traderAddress: string;
  market: string;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  timestamp: string;
  /** Polymarket condition id when present (same for both outcome tokens in a binary market). */
  conditionId?: string;
  assetId?: string;
  bestBid?: number;
  bestAsk?: number;
  spread?: number;
  feeRateBps?: number;
}

/** One conditional-token leg inside an ERC-1155 transfer log (parallel to tokenIds[i] / amounts[i]). */
export interface OnchainTradeLeg {
  tokenId: string;
  amount: string;
  /** Per-token Gamma resolution (batch logs can touch multiple outcomes / markets). */
  polymarketEventSlug?: string;
  polymarketMarketTitle?: string;
  polymarketOutcomeLabel?: string | null;
}

export interface OnchainWalletTradeEvent {
  id: string;
  blockNumber: number;
  txHash: string;
  logIndex: number;
  timestamp: string;
  traderAddress: string;
  transferType: "TransferSingle" | "TransferBatch";
  from: string;
  to: string;
  tokenIds: string[];
  amounts: string[];
  contractAddress: string;
  /** Populated per token ID; simplifies grouping and labeling vs tokenIds[] alone. */
  legs?: OnchainTradeLeg[];
  /** Resolved via Gamma API from the first token ID in this log (batches may span multiple markets). */
  polymarketEventSlug?: string;
  polymarketMarketTitle?: string;
  polymarketOutcomeLabel?: string;
}
