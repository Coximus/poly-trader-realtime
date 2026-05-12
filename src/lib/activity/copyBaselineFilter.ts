import { MarketTradeEvent } from "../types";

/**
 * On a trader's first ingested activity batch, returns no events for rule copy (baseline only).
 * After that, all new events for that trader are eligible for copy rules.
 */
export function filterFreshEventsForRuleCopy(
  fresh: MarketTradeEvent[],
  baselineCompleteTraders: Set<string>,
): MarketTradeEvent[] {
  const firstBatchTraders = new Set<string>();
  for (const event of fresh) {
    if (!baselineCompleteTraders.has(event.traderAddress)) {
      firstBatchTraders.add(event.traderAddress);
    }
  }
  for (const trader of firstBatchTraders) {
    baselineCompleteTraders.add(trader);
  }
  return fresh.filter((event) => !firstBatchTraders.has(event.traderAddress));
}
