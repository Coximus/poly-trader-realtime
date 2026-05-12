import { PaperTradingAdapter } from "@/lib/trading/paperTradingAdapter";
import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import { NextResponse } from "next/server";

export async function POST(): Promise<NextResponse> {
  if (getTradingMode() !== "paper") {
    return NextResponse.json(
      { ok: false, error: "Refreshing event slugs is only supported in paper mode." },
      { status: 400 },
    );
  }
  const adapter = getTradingAdapter();
  if (!(adapter instanceof PaperTradingAdapter)) {
    return NextResponse.json({ ok: false, error: "Paper trading adapter is not active." }, { status: 400 });
  }
  const result = await adapter.refreshEventSlugsFromGamma({ batchSize: 8, pauseMs: 40 });
  return NextResponse.json({ ok: true, ...result });
}
