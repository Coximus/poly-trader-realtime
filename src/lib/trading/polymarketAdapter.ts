import {
  LifecycleReason,
  OrderRecord,
  PostOrderRequest,
  PositionRecord,
  TradeRecord,
  TradingAccountSnapshot,
  WalletBalance,
} from "./types";

export interface PolymarketTradingAdapter {
  postOrder(input: PostOrderRequest): Promise<OrderRecord>;
  cancelOrder(orderId: string): Promise<OrderRecord | null>;
  getUserOrders(): Promise<OrderRecord[]>;
  getTrades(): Promise<TradeRecord[]>;
  getOpenPositions(): Promise<PositionRecord[]>;
  getWalletBalance(): Promise<WalletBalance>;
  getAccountSnapshot(): Promise<TradingAccountSnapshot>;
  closePosition(
    tokenId: string,
    reason?: LifecycleReason,
    options?: { size?: number; price?: number; feeRateBps?: number },
  ): Promise<TradeRecord[]>;
  resetPaperState(input?: { startingBalance?: number }): Promise<void>;
}
