import {
  fetchTraderProfiles,
  LeaderboardOrderBy,
  LeaderboardTimePeriod,
} from "@/lib/polymarket/restClient";
import { rankTraders } from "@/lib/scoring/traderScoring";
import { NextRequest, NextResponse } from "next/server";

const periods: LeaderboardTimePeriod[] = ["DAY", "WEEK", "MONTH", "ALL"];
const orderByValues: LeaderboardOrderBy[] = ["PNL", "VOL"];

export async function GET(request: NextRequest): Promise<NextResponse> {
  const timePeriodParam = request.nextUrl.searchParams.get("timePeriod");
  const orderByParam = request.nextUrl.searchParams.get("orderBy");
  const limitParam = request.nextUrl.searchParams.get("limit");

  const timePeriod = periods.includes(timePeriodParam as LeaderboardTimePeriod)
    ? (timePeriodParam as LeaderboardTimePeriod)
    : "DAY";
  const orderBy = orderByValues.includes(orderByParam as LeaderboardOrderBy)
    ? (orderByParam as LeaderboardOrderBy)
    : "PNL";
  const limit = limitParam ? Number(limitParam) : 50;

  const profiles = await fetchTraderProfiles({ timePeriod, orderBy, limit });
  const ranked = rankTraders(profiles);
  return NextResponse.json({ traders: ranked, query: { timePeriod, orderBy, limit } });
}
