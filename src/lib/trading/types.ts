export type TradingMode = "paper" | "live";
export type PolymarketOrderSide = "BUY" | "SELL";
export type LifecycleReason =
  | "entry"
  | "manual_close"
  | "tp"
  | "sl"
  | "follow_trader_exit"
  | "market_resolution";

export interface PostOrderRequest {
  tokenId: string;
  side: PolymarketOrderSide;
  price: number;
  size: number;
  market?: string;
  /** Polymarket event path slug for `https://polymarket.com/event/{slug}` when present. */
  eventSlug?: string;
  /** Gamma outcome name for this token (e.g. Yes / No), aligned with `clobTokenIds`. */
  outcomeLabel?: string;
  /** Trader wallet copied for this position when created by a copy rule. */
  sourceTrader?: string;
  marketCategory?: string;
  feeRateBps?: number;
  lifecycleReason?: LifecycleReason;
  ruleId?: string;
}

export interface OrderRecord {
  id: string;
  tokenId: string;
  market?: string;
  eventSlug?: string;
  outcomeLabel?: string;
  sourceTrader?: string;
  marketCategory?: string;
  side: PolymarketOrderSide;
  price: number;
  size: number;
  notional: number;
  feePaid: number;
  status: "FILLED" | "CANCELLED";
  createdAtMs: number;
}

export interface PositionRecord {
  tokenId: string;
  market?: string;
  /** Polymarket event slug for deep links (see PostOrderRequest.eventSlug). */
  eventSlug?: string;
  /** Which outcome this `tokenId` represents (e.g. Yes / No on a binary market). */
  outcomeLabel?: string;
  sourceTrader?: string;
  marketCategory?: string;
  /** Order side that opened this position (copy entries are BUY). */
  side: PolymarketOrderSide;
  size: number;
  averagePrice: number;
  openedAtMs: number;
  ruleId?: string;
}

export interface TradeRecord {
  id: string;
  orderId: string;
  tokenId: string;
  market?: string;
  /** Polymarket `/event/{slug}` segment when known (same as positions). */
  eventSlug?: string;
  outcomeLabel?: string;
  sourceTrader?: string;
  marketCategory?: string;
  side: PolymarketOrderSide;
  price: number;
  size: number;
  notional: number;
  feePaid: number;
  pnlRealized: number;
  lifecycleReason: LifecycleReason;
  createdAtMs: number;
}

export interface WalletBalance {
  available: number;
  total: number;
  currency: "USD";
}

export interface TradingAccountSnapshot {
  mode: TradingMode;
  wallet: WalletBalance;
  openPositions: PositionRecord[];
  openOrders: OrderRecord[];
  trades: TradeRecord[];
  realizedPnl: number;
}
