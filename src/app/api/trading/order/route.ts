import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import { isCopyTradingEnabled } from "@/lib/config/featureFlags";
import { PostOrderRequest } from "@/lib/trading/types";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const postOrderSchema = z.object({
  tokenId: z.string().min(1),
  side: z.enum(["BUY", "SELL"]),
  price: z.number().positive(),
  size: z.number().positive(),
  market: z.string().optional(),
  outcomeLabel: z.string().min(1).optional(),
  sourceTrader: z.string().min(1).optional(),
  marketCategory: z.string().min(1).optional(),
  feeRateBps: z.number().nonnegative().optional(),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isCopyTradingEnabled()) {
    return NextResponse.json(
      { error: "Copy trading is disabled (set COPY_TRADING_ENABLED=true to enable)." },
      { status: 403 },
    );
  }
  const body = (await request.json()) as unknown;
  const parsed = postOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid order payload" }, { status: 400 });
  }

  const adapter = getTradingAdapter();
  const order = await adapter.postOrder(parsed.data as PostOrderRequest);
  return NextResponse.json({ mode: getTradingMode(), order });
}
