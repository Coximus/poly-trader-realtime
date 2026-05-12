import type { PolymarketOrderSide } from "./types";

export type OutcomeBook = { bestBid?: number; bestAsk?: number };

/**
 * Mark price for unrealized PnL: mid when both sides exist; otherwise bid-first for
 * long (BUY) and ask-first for short (SELL) openings.
 */
export function markForUnrealizedPnl(side: PolymarketOrderSide, book: OutcomeBook | undefined): number | undefined {
  if (!book) return undefined;
  if (book.bestBid !== undefined && book.bestAsk !== undefined) {
    return (book.bestBid + book.bestAsk) / 2;
  }
  if (side === "BUY") {
    return book.bestBid ?? book.bestAsk;
  }
  return book.bestAsk ?? book.bestBid;
}

export function unrealizedPnlUsd(
  side: PolymarketOrderSide,
  size: number,
  averagePrice: number,
  mark: number | undefined,
): number | undefined {
  if (mark === undefined || !Number.isFinite(mark) || !Number.isFinite(size) || !Number.isFinite(averagePrice)) {
    return undefined;
  }
  if (side === "BUY") {
    return (mark - averagePrice) * size;
  }
  return (averagePrice - mark) * size;
}
