"use client";

import { useEffect, useState } from "react";

interface IngestionHealth {
  trackedTraderCount: number;
  historySize: number;
  quoteAssetCount: number;
  websocketConnected: boolean;
  websocketReconnectCount: number;
  lastIngestAt: string | null;
  lastIngestError: string | null;
  lastTrackedRefreshAt: string | null;
  trackedRefreshError: string | null;
  totalIngestedEvents: number;
  tradersCopyBaselineCompleteCount?: number;
}

export default function IngestionPage() {
  const [health, setHealth] = useState<IngestionHealth | null>(null);

  useEffect(() => {
    const poll = () => {
      fetch("/api/activity/health")
        .then((res) => res.json())
        .then((data: { health: IngestionHealth }) => setHealth(data.health));
    };
    poll();
    const timer = setInterval(poll, 5000);
    return () => clearInterval(timer);
  }, []);

  return (
    <main className="page">
      <h1>Ingestion</h1>
      <section className="card">
        <div className="health-grid">
          <div>Tracked traders: {health?.trackedTraderCount ?? "-"}</div>
          <div>Events in memory: {health?.historySize ?? "-"}</div>
          <div>Total ingested events: {health?.totalIngestedEvents ?? "-"}</div>
          <div>
            Copy-rule baseline (traders): {health?.tradersCopyBaselineCompleteCount ?? "-"}
          </div>
          <div>Quote assets tracked: {health?.quoteAssetCount ?? "-"}</div>
          <div>WebSocket connected: {health ? (health.websocketConnected ? "yes" : "no") : "-"}</div>
          <div>WebSocket reconnects: {health?.websocketReconnectCount ?? "-"}</div>
          <div>Last ingest at: {health?.lastIngestAt ? new Date(health.lastIngestAt).toLocaleTimeString() : "-"}</div>
          <div>Last tracked refresh: {health?.lastTrackedRefreshAt ? new Date(health.lastTrackedRefreshAt).toLocaleTimeString() : "-"}</div>
        </div>
        {(health?.lastIngestError || health?.trackedRefreshError) && (
          <p className="error-text">Errors: {[health?.lastIngestError, health?.trackedRefreshError].filter(Boolean).join(" | ")}</p>
        )}
      </section>
    </main>
  );
}
