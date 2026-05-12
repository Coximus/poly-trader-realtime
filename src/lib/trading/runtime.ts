import { LiveTradingAdapter } from "./liveTradingAdapter";
import { PaperTradingAdapter } from "./paperTradingAdapter";
import { PolymarketTradingAdapter } from "./polymarketAdapter";
import { TradingMode } from "./types";

const requestedMode = (process.env.TRADING_MODE ?? "paper").toLowerCase();
const tradingMode: TradingMode = requestedMode === "live" ? "live" : "paper";
const hardLockPaper = process.env.ALLOW_LIVE_TRADING === "true" ? false : true;

let adapter: PolymarketTradingAdapter | null = null;

export function getTradingMode(): TradingMode {
  if (hardLockPaper) return "paper";
  return tradingMode;
}

export function getTradingAdapter(): PolymarketTradingAdapter {
  if (!adapter) {
    if (getTradingMode() === "live") {
      adapter = new LiveTradingAdapter();
    } else {
      adapter = new PaperTradingAdapter();
    }
  }
  return adapter;
}
