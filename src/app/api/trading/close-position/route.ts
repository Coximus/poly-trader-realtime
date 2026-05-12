import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import { isCopyTradingEnabled } from "@/lib/config/featureFlags";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const closePositionSchema = z.object({
  tokenId: z.string().min(1),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isCopyTradingEnabled()) {
    return NextResponse.json(
      { error: "Copy trading is disabled (set COPY_TRADING_ENABLED=true to enable)." },
      { status: 403 },
    );
  }
  const body = (await request.json()) as unknown;
  const parsed = closePositionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid close-position payload" }, { status: 400 });
  }

  const adapter = getTradingAdapter();
  const trades = await adapter.closePosition(parsed.data.tokenId);
  return NextResponse.json({ mode: getTradingMode(), trades });
}
