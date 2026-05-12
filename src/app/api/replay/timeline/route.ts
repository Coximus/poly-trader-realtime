import { getReplayTimeline } from "@/lib/activity/activityStore";
import { NextRequest, NextResponse } from "next/server";

function parseTimestampMs(input: string | null, fallback: number): number {
  if (!input) return fallback;
  const asNumber = Number(input);
  if (Number.isFinite(asNumber)) return asNumber;
  const asDate = Date.parse(input);
  return Number.isFinite(asDate) ? asDate : fallback;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const now = Date.now();
  const fromMs = parseTimestampMs(
    request.nextUrl.searchParams.get("fromMs") ?? request.nextUrl.searchParams.get("from"),
    now - 24 * 60 * 60 * 1000,
  );
  const toMs = parseTimestampMs(
    request.nextUrl.searchParams.get("toMs") ?? request.nextUrl.searchParams.get("to"),
    now,
  );
  const assetId = request.nextUrl.searchParams.get("assetId") ?? undefined;

  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    return NextResponse.json({ error: "Invalid replay window. Expected fromMs < toMs." }, { status: 400 });
  }

  const timeline = await getReplayTimeline({ fromMs, toMs, assetId });
  return NextResponse.json({
    window: { fromMs, toMs, assetId: assetId ?? null },
    counts: { events: timeline.events.length, quotes: timeline.quotes.length },
    ...timeline,
  });
}
