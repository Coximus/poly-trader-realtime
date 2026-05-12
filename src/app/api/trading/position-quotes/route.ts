import {
  buildOpenPositionQuoteRows,
  primeQuotesForAssetsIfStale,
  startLiveFeed,
  syncOpenPositionQuoteSubscriptions,
} from "@/lib/activity/liveFeed";
import { PaperTradingAdapter } from "@/lib/trading/paperTradingAdapter";
import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import { NextResponse } from "next/server";

startLiveFeed();

export async function GET(): Promise<NextResponse> {
  if (getTradingMode() !== "paper") {
    return NextResponse.json(
      { ok: false, error: "Position quotes are only available in paper mode." },
      { status: 400 },
    );
  }
  const adapter = getTradingAdapter();
  if (!(adapter instanceof PaperTradingAdapter)) {
    return NextResponse.json({ ok: false, error: "Paper trading adapter is not active." }, { status: 400 });
  }

  const positions = await adapter.getOpenPositions();
  const tokenIds = positions.map((p) => p.tokenId);
  syncOpenPositionQuoteSubscriptions(tokenIds);
  await primeQuotesForAssetsIfStale(tokenIds, { staleMs: 3500, maxRest: 24 });

  const rows = buildOpenPositionQuoteRows(positions);
  return NextResponse.json({ ok: true, positions: rows, polledAtMs: Date.now() });
}
