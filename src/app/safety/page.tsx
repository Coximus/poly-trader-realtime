"use client";

import { useEffect, useState } from "react";

interface SafetyConfig {
  armed: boolean;
  killSwitch: boolean;
  maxDailyLossUsd: number;
  maxTradesPerHour: number;
  pauseNewMarketEntries: boolean;
}

interface RuleEngineState {
  safety: {
    state: {
      currentDay: string;
      dailyRealizedPnlUsd: number;
      recentEntryTimestamps: number[];
    };
  };
}

export default function SafetyPage() {
  const [safetyConfig, setSafetyConfig] = useState<SafetyConfig>({
    armed: true,
    killSwitch: false,
    maxDailyLossUsd: 500,
    maxTradesPerHour: 20,
    pauseNewMarketEntries: false,
  });
  const [engine, setEngine] = useState<RuleEngineState | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const res = await fetch("/api/trading/safety");
      const data = (await res.json()) as { safety: SafetyConfig; engine?: RuleEngineState };
      setSafetyConfig({
        ...data.safety,
        pauseNewMarketEntries: Boolean(data.safety.pauseNewMarketEntries),
      });
      setEngine(data.engine ?? null);
      setError(null);
    } catch {
      setError("Failed to load safety settings");
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/trading/safety", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(safetyConfig),
      });
      if (!res.ok) throw new Error("save failed");
      await load();
    } catch {
      setError("Failed to save safety settings");
    } finally {
      setSaving(false);
    }
  };

  return (
    <main className="page">
      <h1>Safety</h1>
      <section className="card">
        <div className="controls-row">
          <label>Armed<select value={safetyConfig.armed ? "true" : "false"} onChange={(e) => setSafetyConfig((p) => ({ ...p, armed: e.target.value === "true" }))}><option value="true">true</option><option value="false">false</option></select></label>
          <label>Kill Switch<select value={safetyConfig.killSwitch ? "true" : "false"} onChange={(e) => setSafetyConfig((p) => ({ ...p, killSwitch: e.target.value === "true" }))}><option value="true">true</option><option value="false">false</option></select></label>
          <label>Max Daily Loss USD<input type="number" value={safetyConfig.maxDailyLossUsd} onChange={(e) => setSafetyConfig((p) => ({ ...p, maxDailyLossUsd: Number(e.target.value) }))} /></label>
          <label>Max Trades Per Hour<input type="number" value={safetyConfig.maxTradesPerHour} onChange={(e) => setSafetyConfig((p) => ({ ...p, maxTradesPerHour: Number(e.target.value) }))} /></label>
          <label title="Still mirror trades for markets where you already have paper exposure to that trader.">
            Pause new markets
            <select
              value={safetyConfig.pauseNewMarketEntries ? "true" : "false"}
              onChange={(e) =>
                setSafetyConfig((p) => ({ ...p, pauseNewMarketEntries: e.target.value === "true" }))
              }
            >
              <option value="false">off</option>
              <option value="true">on</option>
            </select>
          </label>
          <button className="action-button" onClick={() => void save()} disabled={saving}>{saving ? "Saving..." : "Save Safety"}</button>
        </div>
        {error && <p className="error-text">{error}</p>}
        <div className="health-grid">
          <div>Current day: {engine?.safety.state.currentDay ?? "-"}</div>
          <div>Daily realized PnL: ${engine?.safety.state.dailyRealizedPnlUsd?.toFixed(2) ?? "-"}</div>
          <div>Recent entries (1h): {engine?.safety.state.recentEntryTimestamps.length ?? 0}</div>
        </div>
      </section>
    </main>
  );
}
