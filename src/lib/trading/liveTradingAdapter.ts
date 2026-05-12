import { PolymarketTradingAdapter } from "./polymarketAdapter";
import {
  LifecycleReason,
  OrderRecord,
  PositionRecord,
  PostOrderRequest,
  TradeRecord,
  TradingAccountSnapshot,
  WalletBalance,
} from "./types";

export class LiveTradingAdapter implements PolymarketTradingAdapter {
  async postOrder(_input: PostOrderRequest): Promise<OrderRecord> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async cancelOrder(_orderId: string): Promise<OrderRecord | null> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async getUserOrders(): Promise<OrderRecord[]> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async getTrades(): Promise<TradeRecord[]> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async getOpenPositions(): Promise<PositionRecord[]> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async getWalletBalance(): Promise<WalletBalance> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async getAccountSnapshot(): Promise<TradingAccountSnapshot> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async closePosition(
    _tokenId: string,
    _reason?: LifecycleReason,
    _options?: { size?: number; price?: number; feeRateBps?: number },
  ): Promise<TradeRecord[]> {
    throw new Error("Live trading adapter is not implemented yet");
  }
  async resetPaperState(): Promise<void> {
    throw new Error("Live trading adapter does not support paper reset");
  }
}
