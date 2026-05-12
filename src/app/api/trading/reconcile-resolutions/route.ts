import { sweepAllPaperMarketResolutionsFromGamma } from "@/lib/strategy/ruleEngine";
import { getTradingMode } from "@/lib/trading/runtime";
import { NextResponse } from "next/server";

export async function POST(): Promise<NextResponse> {
  if (getTradingMode() !== "paper") {
    return NextResponse.json({ ok: false, error: "Resolution sweep is only supported in paper mode." }, { status: 400 });
  }
  const result = await sweepAllPaperMarketResolutionsFromGamma({
    maxTokens: 25_000,
    batchSize: 12,
    pauseMs: 60,
  });
  return NextResponse.json({ ok: true, ...result });
}
