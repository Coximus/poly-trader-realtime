export interface DataTrade {
  side: "BUY" | "SELL";
  size: number;
  price: number;
  timestamp: number;
}

export function toTimestampMs(timestamp: number): number {
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}

export function estimateRecentPnl(trades: DataTrade[]): number {
  return trades.reduce((sum, trade) => {
    const notional = trade.price * trade.size;
    return sum + (trade.side === "SELL" ? notional : -notional);
  }, 0);
}

export function calculateWinRate(trades: DataTrade[]): number {
  if (trades.length === 0) return 0.5;
  const profitable = trades.filter((trade) => trade.side === "SELL").length;
  return profitable / trades.length;
}

export function activeDaysFromTrades(trades: DataTrade[]): number {
  const days = new Set(trades.map((trade) => new Date(toTimestampMs(trade.timestamp)).toDateString()));
  return days.size;
}

export function getLastTradeAtMs(trades: DataTrade[]): number | undefined {
  if (trades.length === 0) return undefined;
  return trades.reduce((max, trade) => Math.max(max, toTimestampMs(trade.timestamp)), 0);
}

export function filterTradesInLastDays(trades: DataTrade[], nowMs: number, days: number): DataTrade[] {
  const windowMs = days * 24 * 60 * 60 * 1000;
  return trades.filter((trade) => nowMs - toTimestampMs(trade.timestamp) <= windowMs);
}

export function countTradesInLastHours(trades: DataTrade[], nowMs: number, hours: number): number {
  const startMs = nowMs - hours * 60 * 60 * 1000;
  return trades.filter((trade) => toTimestampMs(trade.timestamp) >= startMs).length;
}
