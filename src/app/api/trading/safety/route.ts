import { getRuleEngineState, getSafetyConfig, hydrateRuleEngineState, setSafetyConfig } from "@/lib/strategy/ruleEngine";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const safetySchema = z.object({
  armed: z.boolean().optional(),
  killSwitch: z.boolean().optional(),
  maxDailyLossUsd: z.number().nonnegative().optional(),
  maxTradesPerHour: z.number().int().nonnegative().optional(),
  pauseNewMarketEntries: z.boolean().optional(),
});

export async function GET(): Promise<NextResponse> {
  await hydrateRuleEngineState();
  return NextResponse.json({
    safety: getSafetyConfig(),
    engine: getRuleEngineState(),
  });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  await hydrateRuleEngineState();
  const payload = (await request.json()) as unknown;
  const parsed = safetySchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid safety payload" }, { status: 400 });
  }
  await setSafetyConfig(parsed.data);
  return NextResponse.json({
    safety: getSafetyConfig(),
    engine: getRuleEngineState(),
  });
}
