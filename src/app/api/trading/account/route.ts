import { startLiveFeed, syncOpenPositionQuoteSubscriptions } from "@/lib/activity/liveFeed";
import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import { NextResponse } from "next/server";

startLiveFeed();

export async function GET(): Promise<NextResponse> {
  const adapter = getTradingAdapter();
  const snapshot = await adapter.getAccountSnapshot();
  syncOpenPositionQuoteSubscriptions(snapshot.openPositions.map((p) => p.tokenId));
  return NextResponse.json({ mode: getTradingMode(), account: snapshot });
}
