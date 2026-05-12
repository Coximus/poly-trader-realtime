import { clearIngestedEvents } from "@/lib/activity/activityStore";
import { clearLiveFeedMemory } from "@/lib/activity/liveFeed";
import { NextResponse } from "next/server";

export async function POST(): Promise<NextResponse> {
  clearLiveFeedMemory();
  await clearIngestedEvents();
  return NextResponse.json({ ok: true });
}
