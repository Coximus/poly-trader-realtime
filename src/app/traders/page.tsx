"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { MarketTradeEvent, RankedTrader, TraderCategory } from "@/lib/types";
import {
  calculateProfitPercent,
  formatLastTrade,
  formatWallet,
  resolveWalletAddress,
  spreadClass,
} from "@/lib/ui/traderTableUtils";

type SortKey = "trader" | "score" | "profit" | "lastTrade" | "liveEvents";
type SortDirection = "asc" | "desc";
type LeaderboardTimePeriod = "DAY" | "WEEK" | "MONTH" | "ALL";
type LeaderboardOrderBy = "PNL" | "VOL";

const TRADER_CATEGORY_OPTIONS: TraderCategory[] = [
  "ConsistentlyProfitable",
  "HighConvictionOutlier",
  "RecentMomentum",
  "HighAccuracySmallSample",
  "CopyabilityPreferred",
];

function categoryOptionLabel(c: TraderCategory): string {
  return c.replace(/([A-Z])/g, " $1").trim();
}

export default function TradersPage() {
  const [traders, setTraders] = useState<RankedTrader[]>([]);
  const [events, setEvents] = useState<MarketTradeEvent[]>([]);
  const [status, setStatus] = useState("connecting");
  const [expandedTrader, setExpandedTrader] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>("liveEvents");
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");
  const [timePeriod, setTimePeriod] = useState<LeaderboardTimePeriod>("DAY");
  const [orderBy, setOrderBy] = useState<LeaderboardOrderBy>("PNL");
  const [limit, setLimit] = useState<number>(50);
  /** Empty = no filter (show all). Otherwise show traders who have at least one selected category. */
  const [selectedCategories, setSelectedCategories] = useState<TraderCategory[]>([]);

  useEffect(() => {
    fetch(`/api/traders?timePeriod=${timePeriod}&orderBy=${orderBy}&limit=${limit}`)
      .then((res) => res.json())
      .then((data: { traders: RankedTrader[] }) => setTraders(data.traders));
  }, [timePeriod, orderBy, limit]);

  useEffect(() => {
    const source = new EventSource("/api/activity/stream");
    source.onopen = () => setStatus("connected");
    source.onerror = () => setStatus("reconnecting");
    source.onmessage = (message) => {
      const data = JSON.parse(message.data) as { events: MarketTradeEvent[] };
      setEvents(data.events);
    };
    return () => source.close();
  }, []);

  const eventsByTrader = useMemo(() => {
    const grouped = new Map<string, MarketTradeEvent[]>();
    for (const event of events) {
      const existing = grouped.get(event.traderAddress);
      if (existing) existing.push(event);
      else grouped.set(event.traderAddress, [event]);
    }
    return grouped;
  }, [events]);

  const filteredTraders = useMemo(() => {
    if (selectedCategories.length === 0) return traders;
    const want = new Set(selectedCategories);
    return traders.filter((t) => t.categories.some((a) => want.has(a.category)));
  }, [traders, selectedCategories]);

  const sortedRows = useMemo(() => {
    const direction = sortDirection === "asc" ? 1 : -1;
    const rows = filteredTraders.map((trader) => {
      const traderAddress = trader.profile.address;
      const traderEvents = eventsByTrader.get(traderAddress) ?? [];
      const eventCount = traderEvents.length;
      const latestEventTradeMs = traderEvents.length > 0 ? Date.parse(traderEvents[0].timestamp) : undefined;
      const lastTradeMs = trader.profile.lastTradeAtMs ?? latestEventTradeMs;
      const profitPct = calculateProfitPercent(trader.profile.realizedPnlUsd, trader.profile.wageredUsd);
      return { trader, traderAddress, traderEvents, eventCount, lastTradeMs, profitPct };
    });
    rows.sort((a, b) => {
      if (sortKey === "trader") return direction * a.traderAddress.localeCompare(b.traderAddress);
      if (sortKey === "score") return direction * (a.trader.score.total - b.trader.score.total);
      if (sortKey === "profit")
        return direction * ((a.profitPct ?? Number.NEGATIVE_INFINITY) - (b.profitPct ?? Number.NEGATIVE_INFINITY));
      if (sortKey === "lastTrade") return direction * ((a.lastTradeMs ?? 0) - (b.lastTradeMs ?? 0));
      return direction * (a.eventCount - b.eventCount);
    });
    return rows;
  }, [filteredTraders, eventsByTrader, sortDirection, sortKey]);

  const onSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
      return;
    }
    setSortKey(key);
    setSortDirection("desc");
  };

  const sortMarker = (key: SortKey) => (sortKey !== key ? "" : sortDirection === "asc" ? " ▲" : " ▼");

  return (
    <main className="page">
      <h1>Traders</h1>
      <p>Stream status: {status}</p>
      <section className="card">
        <div className="controls-row">
          <label>
            Period
            <select value={timePeriod} onChange={(event) => setTimePeriod(event.target.value as LeaderboardTimePeriod)}>
              <option value="DAY">1D</option>
              <option value="WEEK">1W</option>
              <option value="MONTH">1M</option>
              <option value="ALL">ALL</option>
            </select>
          </label>
          <label>
            Order
            <select value={orderBy} onChange={(event) => setOrderBy(event.target.value as LeaderboardOrderBy)}>
              <option value="PNL">PnL</option>
              <option value="VOL">Volume</option>
            </select>
          </label>
          <label>
            Limit
            <select value={limit} onChange={(event) => setLimit(Number(event.target.value))}>
              <option value={20}>20</option>
              <option value={50}>50</option>
            </select>
          </label>
        </div>
        <div className="category-filter-row">
          <span className="category-filter-label">Categories</span>
          {TRADER_CATEGORY_OPTIONS.map((cat) => (
            <label key={cat} className="category-filter-chip">
              <input
                type="checkbox"
                checked={selectedCategories.includes(cat)}
                onChange={() => {
                  setSelectedCategories((prev) =>
                    prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
                  );
                }}
              />
              {categoryOptionLabel(cat)}
            </label>
          ))}
          {selectedCategories.length > 0 && (
            <button type="button" className="sort-button" onClick={() => setSelectedCategories([])}>
              Clear filters
            </button>
          )}
        </div>
        <p className="category-filter-meta">
          Showing {sortedRows.length} of {traders.length} trader{traders.length === 1 ? "" : "s"}
          {selectedCategories.length > 0 ? ` (has any of: ${selectedCategories.map(categoryOptionLabel).join(", ")})` : ""}
        </p>
      </section>
      <section className="card">
        <table>
          <thead>
            <tr>
              <th><button className="sort-button" onClick={() => onSort("trader")}>Trader{sortMarker("trader")}</button></th>
              <th><button className="sort-button" onClick={() => onSort("score")}>Score{sortMarker("score")}</button></th>
              <th><button className="sort-button" onClick={() => onSort("profit")}>Profit %{sortMarker("profit")}</button></th>
              <th><button className="sort-button" onClick={() => onSort("lastTrade")}>Last Trade{sortMarker("lastTrade")}</button></th>
              <th><button className="sort-button" onClick={() => onSort("liveEvents")}>Live Events{sortMarker("liveEvents")}</button></th>
              <th>Trades 24h</th>
              <th>Categories</th>
            </tr>
          </thead>
          <tbody>
            {sortedRows.map(({ trader, traderAddress, traderEvents, eventCount, lastTradeMs, profitPct }) => {
              const traderWallet = resolveWalletAddress(trader);
              const isExpanded = expandedTrader === traderAddress;
              return (
                <Fragment key={trader.profile.id}>
                  <tr className="clickable-row" onClick={() => setExpandedTrader((current) => (current === traderAddress ? null : traderAddress))}>
                    <td>
                      {traderWallet ? (
                        <a href={`https://polymarket.com/profile/${traderWallet}`} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
                          {formatWallet(traderWallet)}
                        </a>
                      ) : (
                        formatWallet(traderAddress)
                      )}
                    </td>
                    <td>{trader.score.total.toFixed(1)}</td>
                    <td>{profitPct !== null ? `${profitPct.toFixed(2)}%` : "-"}</td>
                    <td>{formatLastTrade(lastTradeMs)}</td>
                    <td>{eventCount}</td>
                    <td>{trader.profile.trades24h}</td>
                    <td>{trader.categories.map((category) => <span key={category.category} className="badge">{category.category}</span>)}</td>
                  </tr>
                  {isExpanded && (
                    <tr>
                      <td colSpan={7}>
                        <strong>Recent Activity</strong>
                        {traderEvents.length === 0 && <p>No live events yet for this trader.</p>}
                        {traderEvents.length > 0 && (
                          <table>
                            <thead>
                              <tr>
                                <th>Time</th><th>Market</th><th>Side</th><th>Price</th><th>Size</th><th>Best Bid</th><th>Best Ask</th><th>Spread</th><th>Fee</th>
                              </tr>
                            </thead>
                            <tbody>
                              {traderEvents.map((event) => (
                                <tr key={event.id}>
                                  <td>{new Date(event.timestamp).toLocaleTimeString()}</td>
                                  <td>{event.market}</td>
                                  <td>{event.side}</td>
                                  <td>{event.price.toFixed(3)}</td>
                                  <td>{event.size.toFixed(2)}</td>
                                  <td>{event.bestBid !== undefined ? event.bestBid.toFixed(3) : "-"}</td>
                                  <td>{event.bestAsk !== undefined ? event.bestAsk.toFixed(3) : "-"}</td>
                                  <td className={spreadClass(event.spread)}>{event.spread !== undefined ? event.spread.toFixed(3) : "-"}</td>
                                  <td>{event.feeRateBps !== undefined ? event.feeRateBps.toFixed(2) : "-"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </section>
    </main>
  );
}
