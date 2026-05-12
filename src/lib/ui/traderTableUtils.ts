import { RankedTrader } from "../types";

export function spreadClass(spread?: number): string {
  if (spread === undefined) return "";
  if (spread <= 0.02) return "spread-tight";
  if (spread <= 0.06) return "spread-medium";
  return "spread-wide";
}

export function formatWallet(address: string): string {
  if (address.length <= 14) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function isFullWalletAddress(value: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(value);
}

export function resolveWalletAddress(trader: RankedTrader): string | null {
  if (isFullWalletAddress(trader.profile.address)) return trader.profile.address;
  if (isFullWalletAddress(trader.profile.id)) return trader.profile.id;
  return null;
}

export function formatLastTrade(lastTradeAtMs?: number): string {
  if (!lastTradeAtMs) return "No trade data";
  const diffMs = Date.now() - lastTradeAtMs;
  const diffDays = Math.floor(diffMs / (24 * 60 * 60 * 1000));
  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "1 day ago";
  return `${diffDays} days ago`;
}

export function calculateProfitPercent(realizedPnlUsd: number, wageredUsd: number): number | null {
  if (wageredUsd <= 0) return null;
  return (realizedPnlUsd / wageredUsd) * 100;
}
