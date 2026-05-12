import { getRecentActivity, startLiveFeed } from "@/lib/activity/liveFeed";
import { NextRequest, NextResponse } from "next/server";

startLiveFeed();

export async function GET(request: NextRequest): Promise<NextResponse> {
  const tradersParam = request.nextUrl.searchParams.get("traders");
  const traders = tradersParam ? tradersParam.split(",").filter(Boolean) : undefined;
  const events = getRecentActivity(50, traders);
  return NextResponse.json({ events });
}
