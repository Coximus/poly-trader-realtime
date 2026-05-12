"use client";

import { useMemo, useState } from "react";

interface ReplayResult {
  equityCurve: Array<{ timestampMs: number; equity: number }>;
  totals: {
    eventsProcessed: number;
    quoteUpdatesProcessed: number;
    entries: number;
    exits: number;
    openPositions: number;
    realizedPnl: number;
    endingAvailableBalance: number;
    endingEquity: number;
    maxDrawdownUsd: number;
    maxDrawdownPct: number;
    closedTrades: number;
    winRate: number;
    averageWin: number;
    averageLoss: number;
    profitFactor: number | null;
  };
  perRule: Record<string, { entries: number; exitsTp: number; exitsSl: number; exitsFollowTrader: number; skips: number; realizedPnl: number }>;
}

export default function ReplayPage() {
  const [replayFrom, setReplayFrom] = useState(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 16));
  const [replayTo, setReplayTo] = useState(new Date().toISOString().slice(0, 16));
  const [replayAssetId, setReplayAssetId] = useState("");
  const [replayStartingBalance, setReplayStartingBalance] = useState(10000);
  const [replaySlippageBps, setReplaySlippageBps] = useState(10);
  const [replayEntryLatencyMs, setReplayEntryLatencyMs] = useState(250);
  const [replayExitLatencyMs, setReplayExitLatencyMs] = useState(250);
  const [replayResult, setReplayResult] = useState<ReplayResult | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const [replayRunning, setReplayRunning] = useState(false);

  const runReplay = async () => {
    setReplayRunning(true);
    setReplayError(null);
    try {
      const res = await fetch("/api/trading/replay", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fromMs: Date.parse(replayFrom),
          toMs: Date.parse(replayTo),
          assetId: replayAssetId.trim() || undefined,
          startingBalanceUsd: replayStartingBalance,
          slippageBps: replaySlippageBps,
          entryLatencyMs: replayEntryLatencyMs,
          exitLatencyMs: replayExitLatencyMs,
        }),
      });
      if (!res.ok) throw new Error("Replay failed");
      setReplayResult((await res.json()) as ReplayResult);
    } catch {
      setReplayError("Replay failed to run");
    } finally {
      setReplayRunning(false);
    }
  };

  const sparkline = useMemo(() => {
    const points = replayResult?.equityCurve ?? [];
    if (points.length < 2) return null;
    const width = 640;
    const height = 140;
    const padding = 10;
    const values = points.map((point) => point.equity);
    const minValue = Math.min(...values);
    const maxValue = Math.max(...values);
    const range = Math.max(1e-9, maxValue - minValue);
    const stepX = (width - padding * 2) / Math.max(1, points.length - 1);
    const path = points.map((p, i) => `${i === 0 ? "M" : "L"} ${(padding + i * stepX).toFixed(2)} ${(padding + ((maxValue - p.equity) / range) * (height - padding * 2)).toFixed(2)}`).join(" ");
    return { width, height, path, minValue, maxValue };
  }, [replayResult]);

  return (
    <main className="page">
      <h1>Replay</h1>
      <section className="card">
        <div className="controls-row">
          <label>From<input type="datetime-local" value={replayFrom} onChange={(e) => setReplayFrom(e.target.value)} /></label>
          <label>To<input type="datetime-local" value={replayTo} onChange={(e) => setReplayTo(e.target.value)} /></label>
          <label>Asset ID<input value={replayAssetId} onChange={(e) => setReplayAssetId(e.target.value)} /></label>
          <label>Start Balance<input type="number" value={replayStartingBalance} onChange={(e) => setReplayStartingBalance(Number(e.target.value))} /></label>
          <label>Slippage bps<input type="number" value={replaySlippageBps} onChange={(e) => setReplaySlippageBps(Number(e.target.value))} /></label>
          <label>Entry latency ms<input type="number" value={replayEntryLatencyMs} onChange={(e) => setReplayEntryLatencyMs(Number(e.target.value))} /></label>
          <label>Exit latency ms<input type="number" value={replayExitLatencyMs} onChange={(e) => setReplayExitLatencyMs(Number(e.target.value))} /></label>
          <button className="action-button" onClick={() => void runReplay()} disabled={replayRunning}>{replayRunning ? "Running..." : "Run Replay"}</button>
        </div>
        {replayError && <p className="error-text">{replayError}</p>}
      </section>
      {replayResult && (
        <section className="card">
          <div className="health-grid">
            <div>Events: {replayResult.totals.eventsProcessed}</div>
            <div>Quotes: {replayResult.totals.quoteUpdatesProcessed}</div>
            <div>Entries: {replayResult.totals.entries}</div>
            <div>Exits: {replayResult.totals.exits}</div>
            <div>Realized PnL: ${replayResult.totals.realizedPnl.toFixed(2)}</div>
            <div>Max DD: ${replayResult.totals.maxDrawdownUsd.toFixed(2)} ({replayResult.totals.maxDrawdownPct.toFixed(2)}%)</div>
          </div>
          {sparkline && (
            <svg viewBox={`0 0 ${sparkline.width} ${sparkline.height}`} style={{ width: "100%", maxWidth: "760px", height: "160px" }}>
              <path d={sparkline.path} fill="none" stroke="currentColor" strokeWidth="2" />
            </svg>
          )}
        </section>
      )}
    </main>
  );
}
