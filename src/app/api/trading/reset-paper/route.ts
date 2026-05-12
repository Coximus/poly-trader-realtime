import { getTradingAdapter, getTradingMode } from "@/lib/trading/runtime";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const resetSchema = z.object({
  startingBalance: z.number().positive().optional(),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (getTradingMode() !== "paper") {
    return NextResponse.json({ error: "Reset is only allowed in paper mode" }, { status: 400 });
  }

  let parsedInput: { startingBalance?: number } = {};
  const text = await request.text();
  if (text.trim().length > 0) {
    const parsed = resetSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid reset payload" }, { status: 400 });
    }
    parsedInput = parsed.data;
  }

  const adapter = getTradingAdapter();
  await adapter.resetPaperState(parsedInput);
  return NextResponse.json({ mode: getTradingMode(), ok: true });
}
