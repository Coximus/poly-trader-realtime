import { getCopyRules, getRuleEngineState, hydrateRuleEngineState, setCopyRules } from "@/lib/strategy/ruleEngine";
import { CopyRule } from "@/lib/strategy/types";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const traderCategorySchema = z.enum([
  "ConsistentlyProfitable",
  "HighConvictionOutlier",
  "RecentMomentum",
  "HighAccuracySmallSample",
  "CopyabilityPreferred",
]);

const copyRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  entry: z.object({
    minProfitPct: z.number().optional(),
    minTrades24h: z.number().int().optional(),
    bypassMinFiltersWhenAllCategoriesMatch: z.array(traderCategorySchema).optional(),
    requireBypassMatch: z.boolean().optional(),
  }),
  sizing: z.object({
    mode: z.enum(["percent_wallet", "fixed_usd"]),
    value: z.number().positive(),
  }),
  exit: z.object({
    defaultTakeProfitPct: z.number().positive(),
    defaultStopLossPct: z.number().positive(),
    followTraderExitAlways: z.boolean().optional(),
    followTraderExitMinProfitPct: z.number().optional(),
  }),
  risk: z
    .object({
      maxConcurrentPositions: z.number().int().nonnegative().optional(),
      maxExposurePerTraderUsd: z.number().nonnegative().optional(),
      maxExposurePerTokenUsd: z.number().nonnegative().optional(),
      cooldownAfterStopLossMinutes: z.number().int().nonnegative().optional(),
    })
    .optional(),
  copyStrategy: z.enum(["legacy_per_trade", "proportional_market"]).optional(),
  maxFirstEntryPctOfWallet: z.number().min(0).max(100).optional(),
});

const copyRulesSchema = z.array(copyRuleSchema).min(1);

export async function GET(): Promise<NextResponse> {
  await hydrateRuleEngineState();
  return NextResponse.json({
    rules: getCopyRules(),
    engine: getRuleEngineState(),
  });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  await hydrateRuleEngineState();
  const payload = (await request.json()) as unknown;
  const parsed = copyRulesSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid rules payload" }, { status: 400 });
  }
  const existingRules = getCopyRules();
  const nextRules = parsed.data as CopyRule[];
  const removedRuleIds = new Set(
    existingRules
      .map((rule) => rule.id)
      .filter((ruleId) => !nextRules.some((rule) => rule.id === ruleId)),
  );
  if (removedRuleIds.size > 0) {
    const engine = getRuleEngineState();
    const blocked = engine.activeCopiedPositions.filter((position) => removedRuleIds.has(position.ruleId));
    const blockedProportional = engine.proportionalMarketSessions.filter((session) =>
      removedRuleIds.has(session.ruleId),
    );
    if (blocked.length > 0) {
      const blockedRuleIds = Array.from(new Set(blocked.map((position) => position.ruleId)));
      return NextResponse.json(
        {
          error: `Cannot delete rules with open positions: ${blockedRuleIds.join(", ")}`,
          blockedRuleIds,
          openPositionsCount: blocked.length,
        },
        { status: 409 },
      );
    }
    if (blockedProportional.length > 0) {
      const blockedRuleIds = Array.from(new Set(blockedProportional.map((s) => s.ruleId)));
      return NextResponse.json(
        {
          error: `Cannot delete rules with active proportional-market sessions: ${blockedRuleIds.join(", ")}`,
          blockedRuleIds,
          proportionalSessionsCount: blockedProportional.length,
        },
        { status: 409 },
      );
    }
  }

  setCopyRules(nextRules);
  return NextResponse.json({
    rules: getCopyRules(),
    engine: getRuleEngineState(),
  });
}
