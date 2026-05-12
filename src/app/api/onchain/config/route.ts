import {
  applyWalletSelectionPreset,
  getWalletSelectionConfig,
  getWalletSelectionPresets,
  refreshTrackedWallets,
  startWalletActivityMonitor,
  updateWalletSelectionConfig,
} from "@/lib/onchain/walletActivityMonitor";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

startWalletActivityMonitor();

const updateConfigSchema = z.object({
  minScore: z.number().min(0).max(100).optional(),
  minProfitPct: z.number().min(-100).optional(),
  minTrades24h: z.number().int().min(0).optional(),
  maxWallets: z.number().int().min(1).max(50).optional(),
  requireConsistentlyProfitableCategory: z.boolean().optional(),
  leaderboardTimePeriod: z.enum(["DAY", "WEEK", "MONTH", "ALL"]).optional(),
  leaderboardOrderBy: z.enum(["PNL", "VOL"]).optional(),
  leaderboardLimit: z.number().int().min(1).max(50).optional(),
  presetId: z.enum(["conservative", "balanced", "aggressive"]).optional(),
});

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    config: getWalletSelectionConfig(),
    presets: getWalletSelectionPresets(),
  });
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  const payload = (await request.json()) as unknown;
  const parsed = updateConfigSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid wallet selection config" }, { status: 400 });
  }
  const { presetId, ...patch } = parsed.data;
  const config = presetId
    ? await applyWalletSelectionPreset(presetId)
    : await updateWalletSelectionConfig(patch);
  return NextResponse.json({ config });
}

export async function POST(): Promise<NextResponse> {
  await refreshTrackedWallets();
  return NextResponse.json({ ok: true, config: getWalletSelectionConfig() });
}
