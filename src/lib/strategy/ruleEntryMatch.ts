import { traderHasAllCategoryAssignments } from "../scoring/traderScoring";
import type { TraderProfile } from "../types";
import type { CopyEntryConditions } from "./types";

export function traderSatisfiedEntryConditions(
  entry: CopyEntryConditions,
  profitPct: number,
  trades24h: number,
  trader: TraderProfile,
): boolean {
  const required = entry.bypassMinFiltersWhenAllCategoriesMatch;
  const hasBypassCategories =
    required !== undefined && required.length > 0 && traderHasAllCategoryAssignments(trader, required);

  if (entry.requireBypassMatch) {
    return Boolean(required?.length && hasBypassCategories);
  }

  if (hasBypassCategories) {
    return true;
  }
  if (entry.minProfitPct !== undefined && profitPct < entry.minProfitPct) return false;
  if (entry.minTrades24h !== undefined && trades24h < entry.minTrades24h) return false;
  return true;
}
