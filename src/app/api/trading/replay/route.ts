import { runReplay } from "@/lib/replay/replayRunner";
import { getCopyRules, hydrateRuleEngineState } from "@/lib/strategy/ruleEngine";
import { CopyRule } from "@/lib/strategy/types";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const replayRequestSchema = z.object({
  fromMs: z.number().int().optional(),
  toMs: z.number().int().optional(),
  assetId: z.string().optional(),
  startingBalanceUsd: z.number().positive().optional(),
  slippageBps: z.number().nonnegative().optional(),
  entryLatencyMs: z.number().int().nonnegative().optional(),
  exitLatencyMs: z.number().int().nonnegative().optional(),
  rules: z.array(z.custom<CopyRule>()).optional(),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  const payload = (await request.json()) as unknown;
  const parsed = replayRequestSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid replay payload" }, { status: 400 });
  }

  const now = Date.now();
  const fromMs = parsed.data.fromMs ?? now - 24 * 60 * 60 * 1000;
  const toMs = parsed.data.toMs ?? now;
  if (fromMs >= toMs) {
    return NextResponse.json({ error: "fromMs must be less than toMs" }, { status: 400 });
  }

  await hydrateRuleEngineState();
  const rules = parsed.data.rules ?? getCopyRules();

  const result = await runReplay({
    fromMs,
    toMs,
    assetId: parsed.data.assetId,
    rules,
    startingBalanceUsd: parsed.data.startingBalanceUsd,
    slippageBps: parsed.data.slippageBps,
    entryLatencyMs: parsed.data.entryLatencyMs,
    exitLatencyMs: parsed.data.exitLatencyMs,
  });

  return NextResponse.json(result);
}
