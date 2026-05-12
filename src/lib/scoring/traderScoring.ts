import {
  RankedTrader,
  TraderCategory,
  TraderCategoryAssignment,
  TraderProfile,
  TraderScoreBreakdown,
} from "../types";

const clamp = (value: number, min = 0, max = 100): number =>
  Math.min(max, Math.max(min, value));

function computeBreakdown(profile: TraderProfile): TraderScoreBreakdown {
  const roi = profile.wageredUsd > 0 ? profile.realizedPnlUsd / profile.wageredUsd : 0;

  const profitability = clamp(roi * 280 + 50);
  const consistency = clamp(profile.winRate * 100 * 0.8 + Math.min(20, profile.tradeCount / 5));
  const confidence = clamp(
    Math.min(60, profile.tradeCount / 2) + Math.min(40, profile.activeDays / 3),
  );
  const copyability = clamp(100 - profile.avgSpreadBps);

  const total =
    profitability * 0.4 + consistency * 0.25 + confidence * 0.2 + copyability * 0.15;

  return {
    profitability,
    consistency,
    confidence,
    copyability,
    total: clamp(total),
  };
}

function categorize(profile: TraderProfile, score: TraderScoreBreakdown): TraderCategoryAssignment[] {
  const categories: TraderCategoryAssignment[] = [];

  if (score.total >= 70 && profile.tradeCount >= 50) {
    categories.push({
      category: "ConsistentlyProfitable",
      confidence: profile.activeDays >= 7 ? "high" : "medium",
      reason: "Strong performance score with a broad trade sample.",
    });
  }

  const outlierRatio = profile.wageredUsd > 0 ? profile.realizedPnlUsd / profile.wageredUsd : 0;
  if (outlierRatio >= 3 && profile.tradeCount <= 15) {
    categories.push({
      category: "HighConvictionOutlier",
      confidence: profile.tradeCount >= 8 ? "medium" : "low",
      reason: "Large upside relative to wagered capital with small sample size.",
    });
  }

  if (profile.recent30dPnlUsd > 0 && profile.recent30dTrades >= 5 && profile.tradeCount >= 20) {
    categories.push({
      category: "RecentMomentum",
      confidence: "medium",
      reason: "Recent performance acceleration in active trading window.",
    });
  }

  if (profile.winRate >= 0.7 && profile.tradeCount < 40) {
    categories.push({
      category: "HighAccuracySmallSample",
      confidence: "low",
      reason: "High hit-rate but limited history.",
    });
  }

  if (profile.avgSpreadBps <= 40) {
    categories.push({
      category: "CopyabilityPreferred",
      confidence: profile.avgSpreadBps <= 30 ? "high" : "medium",
      reason: "Lower spread profile suggests easier copy execution.",
    });
  }

  // Keep one explanatory label even when strict specialist buckets do not match.
  if (categories.length === 0 && profile.tradeCount > 0) {
    categories.push({
      category: "CopyabilityPreferred",
      confidence: "low",
      reason: "Tracked candidate with sufficient trade history.",
    });
  }

  return categories;
}

export function rankTraders(profiles: TraderProfile[]): RankedTrader[] {
  return profiles
    .map((profile) => {
      const score = computeBreakdown(profile);
      return {
        profile,
        score,
        categories: categorize(profile, score),
      };
    })
    .sort((a, b) => b.score.total - a.score.total);
}

/** True when `profile` receives every listed category from the same scoring rules as the Traders UI. */
export function traderHasAllCategoryAssignments(profile: TraderProfile, required: TraderCategory[]): boolean {
  if (required.length === 0) return false;
  const score = computeBreakdown(profile);
  const assigned = new Set(categorize(profile, score).map((entry) => entry.category));
  return required.every((category) => assigned.has(category));
}
