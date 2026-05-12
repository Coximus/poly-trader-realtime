"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { PositionRecord, TradeRecord, TradingAccountSnapshot } from "@/lib/trading/types";

interface IngestionHealth {
  lastIngestError: string | null;
  trackedRefreshError: string | null;
}

interface OpenPositionQuoteRow {
  tokenId: string;
  bestBid?: number;
  bestAsk?: number;
  mark?: number;
  updatedAt?: number;
  unrealizedPnlUsd?: number;
  hasQuote: boolean;
}

interface CategoryPerformanceRow {
  category: string;
  realizedUsd: number;
  unrealizedUsd: number;
  totalUsd: number;
  tradeCount: number;
  openPositions: number;
}

function openPositionPnlLabel(row: OpenPositionQuoteRow | undefined): { text: string; className: string } {
  if (!row?.hasQuote || row.unrealizedPnlUsd === undefined) {
    return { text: "No quote", className: "pnl-even" };
  }
  const u = row.unrealizedPnlUsd;
  if (Math.abs(u) < 1e-5) {
    return { text: "Even", className: "pnl-even" };
  }
  if (u > 0) {
    return { text: "Profit", className: "pnl-positive" };
  }
  return { text: "Loss", className: "pnl-negative" };
}

function unrealizedPct(unrealizedUsd: number | undefined, averagePrice: number, size: number): number | undefined {
  if (unrealizedUsd === undefined) return undefined;
  const costBasis = averagePrice * size;
  if (!Number.isFinite(costBasis) || Math.abs(costBasis) < 1e-9) return undefined;
  return (unrealizedUsd / costBasis) * 100;
}

function formatMarketWithOutcome(market: string | undefined, outcomeLabel: string | undefined): ReactNode {
  if (!market && !outcomeLabel) return "—";
  if (!outcomeLabel) return market ?? "—";
  if (!market) {
    return <span className="outcome-leg">{outcomeLabel}</span>;
  }
  return (
    <>
      {market}{" "}
      <span className="outcome-separator">—</span> <span className="outcome-leg">{outcomeLabel}</span>
    </>
  );
}

function formatCopiedFrom(sourceTrader: string | undefined): ReactNode {
  if (!sourceTrader) return "—";
  return (
    <a href={`https://polymarket.com/profile/${sourceTrader}`} target="_blank" rel="noopener noreferrer">
      {sourceTrader.slice(0, 6)}...{sourceTrader.slice(-4)}
    </a>
  );
}

function marketBookKey(r: { eventSlug?: string; market?: string; tokenId: string }): string {
  const slug = r.eventSlug?.trim();
  if (slug) return `slug:${slug}`;
  const m = r.market?.trim();
  if (m) return `mkt:${m}`;
  return `tok:${r.tokenId}`;
}

interface DashboardMarketGroup {
  key: string;
  title: string;
  eventSlug?: string;
  positions: PositionRecord[];
  trades: TradeRecord[];
  lastActivityMs: number;
  realizedInMarket: number;
}

function buildDashboardMarketGroups(account: TradingAccountSnapshot): DashboardMarketGroup[] {
  const map = new Map<
    string,
    { title: string; eventSlug?: string; positions: PositionRecord[]; trades: TradeRecord[] }
  >();

  const mergeTitle = (current: string, hint: { market?: string; eventSlug?: string }): string => {
    if (hint.market?.trim()) return hint.market.trim();
    if (current) return current;
    if (hint.eventSlug?.trim()) return hint.eventSlug.trim();
    return current;
  };

  const touch = (key: string, hint: { market?: string; eventSlug?: string }) => {
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        title: mergeTitle("", hint),
        eventSlug: hint.eventSlug?.trim() || undefined,
        positions: [],
        trades: [],
      });
      return;
    }
    existing.title = mergeTitle(existing.title, hint);
    if (!existing.eventSlug && hint.eventSlug?.trim()) {
      existing.eventSlug = hint.eventSlug.trim();
    }
  };

  for (const p of account.openPositions) {
    const key = marketBookKey(p);
    touch(key, p);
    map.get(key)!.positions.push(p);
  }
  for (const t of account.trades) {
    const key = marketBookKey(t);
    touch(key, t);
    map.get(key)!.trades.push(t);
  }

  const out: DashboardMarketGroup[] = [];
  for (const [key, g] of map.entries()) {
    const tradesSorted = [...g.trades].sort((a, b) => b.createdAtMs - a.createdAtMs);
    const times: number[] = [...g.positions.map((p) => p.openedAtMs), ...tradesSorted.map((t) => t.createdAtMs)];
    const lastActivityMs = times.length > 0 ? Math.max(...times) : 0;
    const realizedInMarket = tradesSorted.reduce((sum, tr) => sum + tr.pnlRealized, 0);
    const title =
      g.title ||
      g.eventSlug ||
      key.replace(/^slug:/, "").replace(/^mkt:/, "").replace(/^tok:/, "Token ");
    out.push({
      key,
      title,
      eventSlug: g.eventSlug,
      positions: g.positions,
      trades: tradesSorted,
      lastActivityMs,
      realizedInMarket,
    });
  }
  out.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return out;
}

function buildCategoryPerformance(
  paperAccount: TradingAccountSnapshot,
  quotesByToken: Record<string, OpenPositionQuoteRow>,
): CategoryPerformanceRow[] {
  const map = new Map<string, CategoryPerformanceRow>();
  const ensure = (category: string): CategoryPerformanceRow => {
    const key = category || "Uncategorized";
    const existing = map.get(key);
    if (existing) return existing;
    const next: CategoryPerformanceRow = {
      category: key,
      realizedUsd: 0,
      unrealizedUsd: 0,
      totalUsd: 0,
      tradeCount: 0,
      openPositions: 0,
    };
    map.set(key, next);
    return next;
  };

  for (const trade of paperAccount.trades) {
    const row = ensure(trade.marketCategory ?? "Uncategorized");
    row.realizedUsd += trade.pnlRealized;
    row.tradeCount += 1;
  }
  for (const position of paperAccount.openPositions) {
    const row = ensure(position.marketCategory ?? "Uncategorized");
    row.unrealizedUsd += quotesByToken[position.tokenId]?.unrealizedPnlUsd ?? 0;
    row.openPositions += 1;
  }
  for (const row of map.values()) {
    row.totalUsd = row.realizedUsd + row.unrealizedUsd;
  }
  return [...map.values()].sort((a, b) => b.totalUsd - a.totalUsd);
}

function lifecycleReasonLabel(reason: TradingAccountSnapshot["trades"][number]["lifecycleReason"]): string {
  switch (reason) {
    case "entry":
      return "Entry";
    case "manual_close":
      return "Manual Close";
    case "tp":
      return "Take Profit";
    case "sl":
      return "Stop Loss";
    case "follow_trader_exit":
      return "Follow Trader Exit";
    case "market_resolution":
      return "Market Resolution";
    default:
      return reason;
  }
}

export default function HomePage() {
  const [showPaperLifecyclePanel, setShowPaperLifecyclePanel] = useState(true);
  const [paperAccount, setPaperAccount] = useState<TradingAccountSnapshot | null>(null);
  const [paperAccountError, setPaperAccountError] = useState<string | null>(null);
  const [paperActionBusy, setPaperActionBusy] = useState(false);
  const [lastAccountRefreshAt, setLastAccountRefreshAt] = useState<string | null>(null);
  const [ingestionError, setIngestionError] = useState<string | null>(null);
  const [positionQuotesByToken, setPositionQuotesByToken] = useState<Record<string, OpenPositionQuoteRow>>({});
  const [pauseNewMarketEntries, setPauseNewMarketEntries] = useState(false);
  const [pauseNewMarketSaveError, setPauseNewMarketSaveError] = useState<string | null>(null);
  const [pauseNewMarketSaving, setPauseNewMarketSaving] = useState(false);

  const loadPaperAccount = async () => {
    try {
      const res = await fetch("/api/trading/account");
      const data = (await res.json()) as { account: TradingAccountSnapshot };
      setPaperAccount(data.account);
      setLastAccountRefreshAt(new Date().toISOString());
      setPaperAccountError(null);
    } catch {
      setPaperAccountError("Failed to load paper account");
    }
  };

  const loadCopySafetyFlags = async () => {
    try {
      const res = await fetch("/api/trading/safety");
      const data = (await res.json()) as { safety?: { pauseNewMarketEntries?: boolean } };
      setPauseNewMarketEntries(Boolean(data.safety?.pauseNewMarketEntries));
      setPauseNewMarketSaveError(null);
    } catch {
      setPauseNewMarketSaveError("Failed to load copy safety flags");
    }
  };

  const setPauseNewMarkets = async (next: boolean) => {
    setPauseNewMarketSaving(true);
    setPauseNewMarketSaveError(null);
    try {
      const res = await fetch("/api/trading/safety", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pauseNewMarketEntries: next }),
      });
      if (!res.ok) {
        setPauseNewMarketSaveError("Could not update pause-new-markets setting");
        return;
      }
      const data = (await res.json()) as { safety?: { pauseNewMarketEntries?: boolean } };
      setPauseNewMarketEntries(Boolean(data.safety?.pauseNewMarketEntries));
    } catch {
      setPauseNewMarketSaveError("Could not update pause-new-markets setting");
    } finally {
      setPauseNewMarketSaving(false);
    }
  };

  useEffect(() => {
    const poll = () => {
      void loadPaperAccount();
    };
    void loadCopySafetyFlags();
    poll();
    const interval = setInterval(poll, 4000);
    const safetyPoll = setInterval(() => void loadCopySafetyFlags(), 12_000);
    return () => {
      clearInterval(interval);
      clearInterval(safetyPoll);
    };
  }, []);

  const openPositionTokensKey =
    paperAccount?.openPositions
      .map((p) => p.tokenId)
      .sort()
      .join("|") ?? "";

  useEffect(() => {
    if (!openPositionTokensKey) {
      setPositionQuotesByToken({});
      return;
    }

    const tokenIds = openPositionTokensKey.split("|");
    const tokensParam = tokenIds.map((id) => encodeURIComponent(id)).join(",");
    const url = `/api/trading/position-quotes/stream?tokens=${tokensParam}`;

    const es = new EventSource(url);

    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type?: string; positions?: OpenPositionQuoteRow[] };
        if (msg.type === "quotes" && Array.isArray(msg.positions)) {
          setPositionQuotesByToken(
            Object.fromEntries(msg.positions.map((r) => [r.tokenId, r])) as Record<string, OpenPositionQuoteRow>,
          );
        }
      } catch {
        // Ignore malformed SSE payloads.
      }
    };

    return () => {
      es.close();
    };
  }, [openPositionTokensKey]);

  const marketGroups = useMemo(
    () => (paperAccount ? buildDashboardMarketGroups(paperAccount) : []),
    [paperAccount],
  );

  useEffect(() => {
    const pollHealth = () => {
      fetch("/api/activity/health")
        .then((res) => res.json())
        .then((data: { health?: IngestionHealth }) => {
          const health = data.health;
          if (!health) {
            setIngestionError("Unable to read ingestion health");
            return;
          }
          setIngestionError(health.trackedRefreshError ?? health.lastIngestError ?? null);
        })
        .catch(() => {
          setIngestionError("Unable to read ingestion health");
        });
    };
    pollHealth();
    const interval = setInterval(pollHealth, 8000);
    return () => clearInterval(interval);
  }, []);

  return (
    <main className="page">
      <h1>Dashboard</h1>
      <p>
        Focused operations view. Use <Link href="/traders">Traders</Link>, <Link href="/rules">Rules</Link>,{" "}
        <Link href="/replay">Replay</Link>, <Link href="/safety">Safety</Link>, and{" "}
        <Link href="/ingestion">Ingestion</Link> for detailed workflows.
      </p>
      {ingestionError && (
        <section className="card">
          <p className="error-text">Ingestion warning: {ingestionError}</p>
        </section>
      )}

      <section className="card">
        <button
          className="section-toggle"
          onClick={() => setShowPaperLifecyclePanel((current) => !current)}
        >
          Paper Position Lifecycle {showPaperLifecyclePanel ? "▼" : "▶"}
        </button>
        {showPaperLifecyclePanel && (
          <>
            <div className="controls-row">
              <label className="field-help" title="Still copies adds/sells where you already hold paper tied to that source wallet in this market (proportional or legacy). Uses activity feed rules, not Polygon.">
                <input
                  type="checkbox"
                  checked={pauseNewMarketEntries}
                  disabled={pauseNewMarketSaving || paperActionBusy}
                  onChange={(e) => void setPauseNewMarkets(e.target.checked)}
                />{" "}
                Pause entering new markets
              </label>
              {pauseNewMarketSaveError && (
                <span className="error-text" style={{ alignSelf: "center" }}>
                  {pauseNewMarketSaveError}
                </span>
              )}
              <button className="action-button" onClick={() => void loadPaperAccount()} disabled={paperActionBusy}>
                Refresh Paper Account
              </button>
              <button
                className="action-button danger"
                disabled={paperActionBusy}
                onClick={async () => {
                  setPaperActionBusy(true);
                  try {
                    await fetch("/api/trading/reset-paper", { method: "POST" });
                    await loadPaperAccount();
                  } finally {
                    setPaperActionBusy(false);
                  }
                }}
              >
                Reset Paper State
              </button>
              <button
                className="action-button"
                disabled={paperActionBusy}
                onClick={async () => {
                  setPaperActionBusy(true);
                  try {
                    const res = await fetch("/api/trading/reconcile-resolutions", { method: "POST" });
                    const data = (await res.json()) as { ok?: boolean; attempted?: number; error?: string };
                    if (!res.ok || !data.ok) {
                      setPaperAccountError(data.error ?? "Reconcile failed");
                    }
                    await loadPaperAccount();
                  } finally {
                    setPaperActionBusy(false);
                  }
                }}
              >
                Reconcile resolved markets
              </button>
              <button
                className="action-button"
                disabled={paperActionBusy}
                onClick={async () => {
                  setPaperActionBusy(true);
                  try {
                    const res = await fetch("/api/trading/refresh-event-slugs", { method: "POST" });
                    const data = (await res.json()) as {
                      ok?: boolean;
                      examined?: number;
                      updated?: number;
                      error?: string;
                    };
                    if (!res.ok || !data.ok) {
                      setPaperAccountError(data.error ?? "Refresh links failed");
                    } else {
                      setPaperAccountError(null);
                    }
                    await loadPaperAccount();
                  } finally {
                    setPaperActionBusy(false);
                  }
                }}
              >
                Refresh Polymarket links & outcomes
              </button>
            </div>

            {paperAccount && (
              <>
                {(() => {
                  const categoryRows = buildCategoryPerformance(paperAccount, positionQuotesByToken);
                  return (
                    <>
                      <h3>Category Performance</h3>
                      <table>
                        <thead>
                          <tr>
                            <th>Category</th>
                            <th>Realized PnL</th>
                            <th>Unrealized PnL</th>
                            <th>Total PnL</th>
                            <th>Trades</th>
                            <th>Open Positions</th>
                          </tr>
                        </thead>
                        <tbody>
                          {categoryRows.map((row) => (
                            <tr key={row.category}>
                              <td>{row.category}</td>
                              <td className={row.realizedUsd >= 0 ? "pnl-positive" : "pnl-negative"}>
                                ${row.realizedUsd.toFixed(2)}
                              </td>
                              <td className={row.unrealizedUsd >= 0 ? "pnl-positive" : "pnl-negative"}>
                                ${row.unrealizedUsd.toFixed(2)}
                              </td>
                              <td className={row.totalUsd >= 0 ? "pnl-positive" : "pnl-negative"}>
                                ${row.totalUsd.toFixed(2)}
                              </td>
                              <td>{row.tradeCount}</td>
                              <td>{row.openPositions}</td>
                            </tr>
                          ))}
                          {categoryRows.length === 0 && (
                            <tr>
                              <td colSpan={6}>No category data yet.</td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </>
                  );
                })()}

                <div className="kpi-strip">
                  <div className="kpi-card">
                    <div className="kpi-label">Total Equity</div>
                    <div className="kpi-value">${paperAccount.wallet.total.toFixed(2)}</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Available Balance</div>
                    <div className="kpi-value">${paperAccount.wallet.available.toFixed(2)}</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Realized PnL</div>
                    <div className={`kpi-value ${paperAccount.realizedPnl >= 0 ? "pnl-positive" : "pnl-negative"}`}>
                      ${paperAccount.realizedPnl.toFixed(2)}
                    </div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Open Positions</div>
                    <div className="kpi-value">{paperAccount.openPositions.length}</div>
                  </div>
                  <div className="kpi-card">
                    <div className="kpi-label">Trade Count</div>
                    <div className="kpi-value">{paperAccount.trades.length}</div>
                  </div>
                </div>

                <h3>Paper activity by market</h3>
                <p className="field-help" style={{ marginTop: 0 }}>
                  Grouped by Polymarket event slug when known, otherwise market title or outcome token. Same binary event
                  (Yes/No) appears once with both legs.
                </p>
                {marketGroups.length === 0 ? (
                  <p className="field-help">No paper positions or trades yet.</p>
                ) : (
                  marketGroups.map((group) => (
                    <div
                      key={group.key}
                      style={{
                        marginTop: 16,
                        paddingTop: 14,
                        borderTop: "1px solid rgba(148, 163, 184, 0.35)",
                      }}
                    >
                      <h4 style={{ margin: "0 0 6px", fontSize: "1.05rem", fontWeight: 600 }}>
                        {group.eventSlug ? (
                          <a
                            href={`https://polymarket.com/event/${encodeURIComponent(group.eventSlug)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {group.title.length > 90 ? `${group.title.slice(0, 89)}…` : group.title}
                          </a>
                        ) : (
                          (group.title.length > 90 ? `${group.title.slice(0, 89)}…` : group.title)
                        )}
                      </h4>
                      <p className="field-help" style={{ marginBottom: 10 }}>
                        Open legs: {group.positions.length} · Trades: {group.trades.length} · Realized PnL in market:{" "}
                        <span className={group.realizedInMarket >= 0 ? "pnl-positive" : "pnl-negative"}>
                          ${group.realizedInMarket.toFixed(2)}
                        </span>{" "}
                        · Last activity:{" "}
                        {group.lastActivityMs > 0
                          ? new Date(group.lastActivityMs).toLocaleString()
                          : "—"}
                      </p>

                      {group.positions.length > 0 ? (
                        <>
                          <div style={{ fontWeight: 600, marginBottom: 6, fontSize: "0.9rem" }}>Open in this market</div>
                          <div style={{ overflowX: "auto" }}>
                            <table>
                              <thead>
                                <tr>
                                  <th>Outcome</th>
                                  <th>Token</th>
                                  <th>Size</th>
                                  <th>Avg</th>
                                  <th>Mark</th>
                                  <th>Unrealized</th>
                                  <th>Copied from</th>
                                  <th></th>
                                </tr>
                              </thead>
                              <tbody>
                                {group.positions.map((position) => {
                                  const quoteRow = positionQuotesByToken[position.tokenId];
                                  const unrealized = quoteRow?.unrealizedPnlUsd;
                                  const unrealizedClass =
                                    unrealized === undefined
                                      ? undefined
                                      : Math.abs(unrealized) < 1e-5
                                        ? "pnl-even"
                                        : unrealized > 0
                                          ? "pnl-positive"
                                          : "pnl-negative";
                                  return (
                                    <tr key={position.tokenId}>
                                      <td>{position.outcomeLabel ?? "—"}</td>
                                      <td className="field-help" title={position.tokenId}>
                                        {position.tokenId.length > 14
                                          ? `${position.tokenId.slice(0, 10)}…`
                                          : position.tokenId}
                                      </td>
                                      <td>{position.size.toFixed(4)}</td>
                                      <td>{position.averagePrice.toFixed(4)}</td>
                                      <td>{quoteRow?.mark !== undefined ? quoteRow.mark.toFixed(4) : "—"}</td>
                                      <td className={unrealizedClass}>
                                        {unrealized !== undefined ? `$${unrealized.toFixed(2)}` : "—"}
                                      </td>
                                      <td>{formatCopiedFrom(position.sourceTrader)}</td>
                                      <td>
                                        <button
                                          className="action-button"
                                          disabled={paperActionBusy}
                                          onClick={async () => {
                                            setPaperActionBusy(true);
                                            try {
                                              await fetch("/api/trading/close-position", {
                                                method: "POST",
                                                headers: { "Content-Type": "application/json" },
                                                body: JSON.stringify({ tokenId: position.tokenId }),
                                              });
                                              await loadPaperAccount();
                                            } finally {
                                              setPaperActionBusy(false);
                                            }
                                          }}
                                        >
                                          Close
                                        </button>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </>
                      ) : (
                        <p className="field-help" style={{ marginBottom: 8 }}>
                          No open legs in this market (flat or resolved).
                        </p>
                      )}

                      {group.trades.length > 0 ? (
                        <>
                          <div style={{ fontWeight: 600, margin: "12px 0 6px", fontSize: "0.9rem" }}>
                            All trades in this market
                          </div>
                          <div style={{ overflowX: "auto", maxHeight: 320, overflowY: "auto" }}>
                            <table>
                              <thead>
                                <tr>
                                  <th>Time</th>
                                  <th>Side</th>
                                  <th>Outcome</th>
                                  <th>Price</th>
                                  <th>Size</th>
                                  <th>Notional</th>
                                  <th>Realized</th>
                                  <th>Reason</th>
                                </tr>
                              </thead>
                              <tbody>
                                {group.trades.map((trade) => (
                                  <tr key={trade.id}>
                                    <td>{new Date(trade.createdAtMs).toLocaleString()}</td>
                                    <td>{trade.side}</td>
                                    <td>{trade.outcomeLabel ?? "—"}</td>
                                    <td>{trade.price.toFixed(4)}</td>
                                    <td>{trade.size.toFixed(4)}</td>
                                    <td>${trade.notional.toFixed(2)}</td>
                                    <td className={trade.pnlRealized >= 0 ? "pnl-positive" : "pnl-negative"}>
                                      ${trade.pnlRealized.toFixed(2)}
                                    </td>
                                    <td>
                                      <span className="badge lifecycle-badge">
                                        {lifecycleReasonLabel(trade.lifecycleReason)}
                                      </span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      ) : null}
                    </div>
                  ))
                )}

                <h3 style={{ marginTop: 28 }}>All open positions (flat)</h3>
                <p className="field-help" style={{ marginTop: 0 }}>
                  One row per outcome token; same market may appear twice for Yes and No.
                </p>
                <p>
                  Last account refresh:{" "}
                  {lastAccountRefreshAt ? new Date(lastAccountRefreshAt).toLocaleTimeString() : "-"}
                </p>

                <div className="health-grid">
                  <div>Mode: {paperAccount.mode}</div>
                  <div>Available Balance: ${paperAccount.wallet.available.toFixed(2)}</div>
                  <div>Total Equity: ${paperAccount.wallet.total.toFixed(2)}</div>
                  <div>Realized PnL: ${paperAccount.realizedPnl.toFixed(2)}</div>
                  <div>Open Positions: {paperAccount.openPositions.length}</div>
                  <div>Trade History: {paperAccount.trades.length}</div>
                </div>

                <table>
                  <thead>
                    <tr>
                      <th>Token</th>
                      <th>Side</th>
                      <th>Copied From</th>
                      <th>Category</th>
                      <th>Rule</th>
                      <th>Market</th>
                      <th>Polymarket</th>
                      <th>Size</th>
                      <th>Avg Price</th>
                      <th>Mark</th>
                      <th>Unrealized</th>
                      <th>P/L</th>
                      <th>Opened</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paperAccount.openPositions.map((position) => {
                      const quoteRow = positionQuotesByToken[position.tokenId];
                      const pnlLabel = openPositionPnlLabel(quoteRow);
                      const unrealized = quoteRow?.unrealizedPnlUsd;
                      const unrealizedPercent = unrealizedPct(unrealized, position.averagePrice, position.size);
                      const unrealizedClass =
                        unrealized === undefined
                          ? undefined
                          : Math.abs(unrealized) < 1e-5
                            ? "pnl-even"
                            : unrealized > 0
                              ? "pnl-positive"
                              : "pnl-negative";
                      return (
                        <tr key={position.tokenId}>
                          <td>{position.tokenId}</td>
                          <td>{position.side}</td>
                          <td>{formatCopiedFrom(position.sourceTrader)}</td>
                          <td>{position.marketCategory ?? "—"}</td>
                          <td>{position.ruleId ?? "-"}</td>
                          <td>{formatMarketWithOutcome(position.market, position.outcomeLabel)}</td>
                          <td>
                            {position.eventSlug ? (
                              <a
                                href={`https://polymarket.com/event/${encodeURIComponent(position.eventSlug)}`}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                Open
                              </a>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>{position.size.toFixed(4)}</td>
                          <td>{position.averagePrice.toFixed(4)}</td>
                          <td>{quoteRow?.mark !== undefined ? quoteRow.mark.toFixed(4) : "—"}</td>
                          <td className={unrealizedClass}>
                            {unrealized !== undefined
                              ? `$${unrealized.toFixed(2)}${
                                  unrealizedPercent !== undefined
                                    ? ` (${unrealizedPercent >= 0 ? "+" : ""}${unrealizedPercent.toFixed(2)}%)`
                                    : ""
                                }`
                              : "—"}
                          </td>
                          <td>
                            <span className={pnlLabel.className}>{pnlLabel.text}</span>
                          </td>
                          <td>{new Date(position.openedAtMs).toLocaleTimeString()}</td>
                          <td>
                            <button
                              className="action-button"
                              disabled={paperActionBusy}
                              onClick={async () => {
                                setPaperActionBusy(true);
                                try {
                                  await fetch("/api/trading/close-position", {
                                    method: "POST",
                                    headers: { "Content-Type": "application/json" },
                                    body: JSON.stringify({ tokenId: position.tokenId }),
                                  });
                                  await loadPaperAccount();
                                } finally {
                                  setPaperActionBusy(false);
                                }
                              }}
                            >
                              Close
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                    {paperAccount.openPositions.length === 0 && (
                      <tr>
                        <td colSpan={14}>No open paper positions.</td>
                      </tr>
                    )}
                  </tbody>
                </table>

                <h3>All paper trades (chronological, latest 20)</h3>
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Token</th>
                      <th>Copied From</th>
                      <th>Category</th>
                      <th>Market</th>
                      <th>Side</th>
                      <th>Price</th>
                      <th>Size</th>
                      <th>Fee</th>
                      <th>Realized PnL</th>
                      <th>Lifecycle Reason</th>
                      <th>Polymarket</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paperAccount.trades.slice(0, 20).map((trade) => (
                      <tr key={trade.id}>
                        <td>{new Date(trade.createdAtMs).toLocaleTimeString()}</td>
                        <td>{trade.tokenId}</td>
                        <td>{formatCopiedFrom(trade.sourceTrader)}</td>
                        <td>{trade.marketCategory ?? "—"}</td>
                        <td>{formatMarketWithOutcome(trade.market, trade.outcomeLabel)}</td>
                        <td>{trade.side}</td>
                        <td>{trade.price.toFixed(4)}</td>
                        <td>{trade.size.toFixed(4)}</td>
                        <td>${trade.feePaid.toFixed(2)}</td>
                        <td>${trade.pnlRealized.toFixed(2)}</td>
                        <td>
                          <span className="badge lifecycle-badge">{lifecycleReasonLabel(trade.lifecycleReason)}</span>
                        </td>
                        <td>
                          {trade.eventSlug ? (
                            <a
                              href={`https://polymarket.com/event/${encodeURIComponent(trade.eventSlug)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              Open
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                    {paperAccount.trades.length === 0 && (
                      <tr>
                        <td colSpan={12}>No paper trades yet.</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </>
            )}
            {paperAccountError && <p className="error-text">{paperAccountError}</p>}
          </>
        )}
      </section>
    </main>
  );
}
