import { getIngestionHealth, startLiveFeed } from "@/lib/activity/liveFeed";
import { getRuleEngineState, hydrateRuleEngineState } from "@/lib/strategy/ruleEngine";
import { NextResponse } from "next/server";

startLiveFeed();

export async function GET(): Promise<NextResponse> {
  await hydrateRuleEngineState();
  return NextResponse.json({
    health: getIngestionHealth(),
    ruleEngine: getRuleEngineState(),
    now: new Date().toISOString(),
  });
}
