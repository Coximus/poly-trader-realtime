"use client";

import { useEffect, useMemo, useState } from "react";
import {
  buildMarketGroups,
  describeNetStance,
  formatShareAmount,
  formatSignedNet,
  netByTokenInMarket,
} from "@/lib/onchain/activityPresentation";
import { OnchainWalletTradeEvent } from "@/lib/types";

interface WalletSelectionConfig {
  leaderboardTimePeriod: "DAY" | "WEEK" | "MONTH" | "ALL";
  leaderboardOrderBy: "PNL" | "VOL";
  leaderboardLimit: number;
  minScore: number;
  minProfitPct: number;
  minTrades24h: number;
  maxWallets: number;
  requireConsistentlyProfitableCategory: boolean;
}
type WalletSelectionPresetId = "conservative" | "balanced" | "aggressive";

interface WalletMonitorHealth {
  connected: boolean;
  reconnectCount: number;
  trackedWalletCount: number;
  latestBlock: number;
  lastChainTickAt: string | null;
  chainTickCount: number;
  lastEventAt: string | null;
  lastWalletRefreshAt: string | null;
  lastError: string | null;
  walletRefreshError: string | null;
  selectionConfig: WalletSelectionConfig;
}

export default function OnchainPage() {
  const [events, setEvents] = useState<OnchainWalletTradeEvent[]>([]);
  const [trackedWallets, setTrackedWallets] = useState<string[]>([]);
  const [health, setHealth] = useState<WalletMonitorHealth | null>(null);
  const [status, setStatus] = useState("connecting");
  const [configDraft, setConfigDraft] = useState<WalletSelectionConfig | null>(null);
  const [configBusy, setConfigBusy] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<WalletSelectionPresetId>("balanced");

  const loadConfig = async () => {
    const res = await fetch("/api/onchain/config");
    const data = (await res.json()) as {
      config: WalletSelectionConfig;
      presets?: Record<WalletSelectionPresetId, WalletSelectionConfig>;
    };
    setConfigDraft(data.config);
    setConfigError(null);
  };

  useEffect(() => {
    void loadConfig().catch(() => {
      setConfigError("Failed to load wallet selection config");
    });
    const source = new EventSource("/api/onchain/stream");
    source.onopen = () => setStatus("connected");
    source.onerror = () => setStatus("reconnecting");
    source.onmessage = (message) => {
      const payload = JSON.parse(message.data) as {
        events: OnchainWalletTradeEvent[];
        trackedWallets?: string[];
        health: WalletMonitorHealth;
      };
      setEvents(payload.events);
      setTrackedWallets(payload.trackedWallets ?? []);
      setHealth(payload.health);
    };
    return () => source.close();
  }, []);

  const totalTokenMoves = useMemo(
    () => events.reduce((sum, event) => sum + Math.max(event.amounts.length, event.tokenIds.length), 0),
    [events],
  );
  const chainHealth = useMemo(() => {
    if (!health?.lastChainTickAt) return { label: "No data", className: "chain-health-red" };
    const ageMs = Date.now() - Date.parse(health.lastChainTickAt);
    if (!Number.isFinite(ageMs) || ageMs > 120_000) return { label: "Stale", className: "chain-health-red" };
    if (ageMs > 30_000) return { label: "Delayed", className: "chain-health-amber" };
    return { label: "Healthy", className: "chain-health-green" };
  }, [health?.lastChainTickAt]);

  const leaderboardSourceLabel = useMemo(() => {
    const c = health?.selectionConfig;
    if (!c) return "-";
    const period =
      c.leaderboardTimePeriod === "DAY"
        ? "1D"
        : c.leaderboardTimePeriod === "WEEK"
          ? "1W"
          : c.leaderboardTimePeriod === "MONTH"
            ? "1M"
            : "ALL";
    const order = c.leaderboardOrderBy === "PNL" ? "PnL" : "Vol";
    return `${period} · ${order} · top ${c.leaderboardLimit}`;
  }, [health?.selectionConfig]);

  const marketGroups = useMemo(() => buildMarketGroups(events), [events]);

  return (
    <main className="page">
      <h1>On-chain Trader Monitor</h1>
      <p>
        Real-time watch mode for consistently profitable wallets. This page observes Polygon wallet activity only
        and does not execute copy trades.
      </p>
      <section className="card">
        <h2>Wallet Selection Policy</h2>
        <p className="field-help" style={{ marginTop: 0, marginBottom: 12 }}>
          Leaderboard period / order / limit use the same Data API as the{" "}
          <a href="/traders">Traders</a> page; the rows below then filter that ranked list for on-chain
          monitoring.
        </p>
        {configDraft && (
          <div className="controls-row">
            <label>
              Period
              <select
                value={configDraft.leaderboardTimePeriod}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current
                      ? { ...current, leaderboardTimePeriod: event.target.value as WalletSelectionConfig["leaderboardTimePeriod"] }
                      : current,
                  )
                }
              >
                <option value="DAY">1D</option>
                <option value="WEEK">1W</option>
                <option value="MONTH">1M</option>
                <option value="ALL">ALL</option>
              </select>
            </label>
            <label>
              Order
              <select
                value={configDraft.leaderboardOrderBy}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current
                      ? { ...current, leaderboardOrderBy: event.target.value as WalletSelectionConfig["leaderboardOrderBy"] }
                      : current,
                  )
                }
              >
                <option value="PNL">PnL</option>
                <option value="VOL">Volume</option>
              </select>
            </label>
            <label>
              Fetch limit
              <select
                value={configDraft.leaderboardLimit}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current ? { ...current, leaderboardLimit: Number(event.target.value) } : current,
                  )
                }
              >
                <option value={20}>20</option>
                <option value={50}>50</option>
              </select>
            </label>
            <label>
              Preset
              <select
                value={selectedPreset}
                onChange={(event) => setSelectedPreset(event.target.value as WalletSelectionPresetId)}
              >
                <option value="conservative">Conservative</option>
                <option value="balanced">Balanced</option>
                <option value="aggressive">Aggressive</option>
              </select>
            </label>
            <button
              className="action-button"
              disabled={configBusy}
              onClick={async () => {
                setConfigBusy(true);
                try {
                  const res = await fetch("/api/onchain/config", {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ presetId: selectedPreset }),
                  });
                  if (!res.ok) {
                    setConfigError("Failed to apply preset");
                    return;
                  }
                  const data = (await res.json()) as { config: WalletSelectionConfig };
                  setConfigDraft(data.config);
                  setConfigError(null);
                } catch {
                  setConfigError("Failed to apply preset");
                } finally {
                  setConfigBusy(false);
                }
              }}
            >
              Apply preset
            </button>
            <label>
              Min score
              <input
                type="number"
                min={0}
                max={100}
                value={configDraft.minScore}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current ? { ...current, minScore: Number(event.target.value) } : current,
                  )
                }
              />
            </label>
            <label>
              Min profit %
              <input
                type="number"
                value={configDraft.minProfitPct}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current ? { ...current, minProfitPct: Number(event.target.value) } : current,
                  )
                }
              />
            </label>
            <label>
              Min trades 24h
              <input
                type="number"
                min={0}
                value={configDraft.minTrades24h}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current ? { ...current, minTrades24h: Number(event.target.value) } : current,
                  )
                }
              />
            </label>
            <label>
              Max wallets
              <input
                type="number"
                min={1}
                max={50}
                value={configDraft.maxWallets}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current ? { ...current, maxWallets: Number(event.target.value) } : current,
                  )
                }
              />
            </label>
            <label>
              <span>Require consistently profitable category</span>
              <input
                type="checkbox"
                checked={configDraft.requireConsistentlyProfitableCategory}
                onChange={(event) =>
                  setConfigDraft((current) =>
                    current
                      ? {
                          ...current,
                          requireConsistentlyProfitableCategory: event.target.checked,
                        }
                      : current,
                  )
                }
              />
            </label>
            <button
              className="action-button"
              disabled={configBusy}
              onClick={async () => {
                if (!configDraft) return;
                setConfigBusy(true);
                try {
                  const res = await fetch("/api/onchain/config", {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(configDraft),
                  });
                  if (!res.ok) {
                    setConfigError("Failed to save wallet selection config");
                    return;
                  }
                  const data = (await res.json()) as { config: WalletSelectionConfig };
                  setConfigDraft(data.config);
                  setConfigError(null);
                } catch {
                  setConfigError("Failed to save wallet selection config");
                } finally {
                  setConfigBusy(false);
                }
              }}
            >
              Save policy
            </button>
          </div>
        )}
        {configError && <p className="error-text">{configError}</p>}
      </section>

      <section className="card">
        <div className="health-grid">
          <div>Stream status: {status}</div>
          <div>
            Chain health: <span className={chainHealth.className}>{chainHealth.label}</span>
          </div>
          <div>RPC connected: {health ? (health.connected ? "yes" : "no") : "-"}</div>
          <div>Leaderboard source (Traders API): {leaderboardSourceLabel}</div>
          <div>Tracked wallets: {health?.trackedWalletCount ?? "-"}</div>
          <div>Latest block: {health?.latestBlock ?? "-"}</div>
          <div>Chain ticks observed: {health?.chainTickCount ?? "-"}</div>
          <div>Last chain tick: {health?.lastChainTickAt ? new Date(health.lastChainTickAt).toLocaleTimeString() : "-"}</div>
          <div>Events loaded: {events.length}</div>
          <div>Token movements loaded: {totalTokenMoves}</div>
          <div>Reconnect count: {health?.reconnectCount ?? "-"}</div>
          <div>Last wallet refresh: {health?.lastWalletRefreshAt ? new Date(health.lastWalletRefreshAt).toLocaleTimeString() : "-"}</div>
          <div>Last on-chain event: {health?.lastEventAt ? new Date(health.lastEventAt).toLocaleTimeString() : "-"}</div>
        </div>
        <div className="controls-row" style={{ marginTop: 12 }}>
          <button
            className="action-button"
            disabled={configBusy}
            onClick={async () => {
              setConfigBusy(true);
              try {
                const res = await fetch("/api/onchain/config", { method: "POST" });
                if (!res.ok) {
                  setConfigError("Failed to refresh tracked wallets");
                  return;
                }
                setConfigError(null);
              } catch {
                setConfigError("Failed to refresh tracked wallets");
              } finally {
                setConfigBusy(false);
              }
            }}
          >
            Refresh tracked wallets now
          </button>
          <span className="field-help">
            Last synced wallets at:{" "}
            {health?.lastWalletRefreshAt ? new Date(health.lastWalletRefreshAt).toLocaleTimeString() : "-"}
          </span>
        </div>
        {(health?.lastError || health?.walletRefreshError) && (
          <p className="error-text">
            Errors: {[health.lastError, health.walletRefreshError].filter(Boolean).join(" | ")}
          </p>
        )}
      </section>

      <section className="card">
        <h2>Tracked Wallets</h2>
        <table>
          <thead>
            <tr>
              <th>Wallet</th>
              <th>Polymarket profile</th>
            </tr>
          </thead>
          <tbody>
            {trackedWallets.map((wallet) => (
              <tr key={wallet}>
                <td>{wallet}</td>
                <td>
                  <a
                    href={`https://polymarket.com/profile/${encodeURIComponent(wallet)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open profile
                  </a>
                </td>
              </tr>
            ))}
            {trackedWallets.length === 0 && (
              <tr>
                <td colSpan={2}>No tracked wallets yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>Activity by market</h2>
        <p className="field-help" style={{ marginTop: 0 }}>
          Rows are grouped by Polymarket event (Gamma). Each ERC-1155 leg is labeled with outcome when known. Received =
          trader is <code>to</code> (building long that outcome); sent = trader is <code>from</code> (selling/reducing).
          Signed Δ uses raw contract integers; approximate share scaling uses÷ 1e6. Net stance sums only transfers in{" "}
          <strong>this visible buffer</strong> (not full wallet inventory).
        </p>
        {marketGroups.length === 0 ? (
          <p className="field-help">No on-chain events yet.</p>
        ) : (
          marketGroups.map((group) => {
            const nets = netByTokenInMarket(group.rows);
            return (
              <div
                key={group.key}
                style={{
                  marginTop: 20,
                  paddingTop: 16,
                  borderTop: "1px solid rgba(148, 163, 184, 0.35)",
                }}
              >
                <h3 style={{ margin: "0 0 8px", fontSize: "1rem", fontWeight: 600 }}>
                  {group.marketTitle ? (
                    group.eventSlug ? (
                      <a
                        href={`https://polymarket.com/event/${encodeURIComponent(group.eventSlug)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {group.marketTitle.length > 72 ? `${group.marketTitle.slice(0, 71)}…` : group.marketTitle}
                      </a>
                    ) : (
                      group.marketTitle
                    )
                  ) : (
                    "Unresolved market"
                  )}
                </h3>
                <p className="field-help" style={{ marginBottom: 10 }}>
                  <strong>Net in this buffer:</strong> {describeNetStance(nets)}
                </p>
                {nets.length > 0 ? (
                  <ul className="field-help" style={{ marginTop: 0, marginBottom: 12, paddingLeft: 18 }}>
                    {nets.map((n) => (
                      <li key={n.tokenId}>
                        Token <code>{n.tokenId.slice(0, 10)}…</code>
                        {n.outcomeLabel ? ` (${n.outcomeLabel})` : ""}: Δ ≈{" "}
                        <strong>{formatSignedNet(n.netShares)}</strong> shares
                      </li>
                    ))}
                  </ul>
                ) : null}
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Trader</th>
                      <th>Flow</th>
                      <th>Outcome</th>
                      <th>Amount (~)</th>
                      <th>Signed Δ</th>
                      <th>Interpretation</th>
                      <th>Log</th>
                      <th>Tx</th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.rows.map((row) => (
                      <tr key={`${row.eventId}-${row.tokenId}-${row.direction}-${row.amountRaw}`}>
                        <td>{new Date(row.timestamp).toLocaleTimeString()}</td>
                        <td>
                          {row.traderAddress.slice(0, 6)}…{row.traderAddress.slice(-4)}
                        </td>
                        <td>{row.direction === "received" ? "Received" : "Sent"}</td>
                        <td>{row.outcomeLabel ?? "—"}</td>
                        <td>{formatShareAmount(row.amountRaw)}</td>
                        <td>
                          {row.delta >= 0n ? "+" : "−"}
                          {formatShareAmount((row.delta < 0n ? -row.delta : row.delta).toString())}
                        </td>
                        <td>{row.positionEffect}</td>
                        <td>{row.transferType}</td>
                        <td>
                          <a
                            href={`https://polygonscan.com/tx/${encodeURIComponent(row.txHash)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            View
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })
        )}
      </section>

      <section className="card">
        <h2>Raw transfer logs</h2>
        <p className="field-help" style={{ marginTop: 0 }}>
          One row per on-chain ERC-1155 log (matches PolygonScan). Prefer <strong>Activity by market</strong> for
          position intuition.
        </p>
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Trader</th>
              <th>Polymarket</th>
              <th>Type</th>
              <th>Token IDs</th>
              <th>Amounts</th>
              <th>From</th>
              <th>To</th>
              <th>Tx</th>
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.id}>
                <td>{new Date(event.timestamp).toLocaleTimeString()}</td>
                <td>
                  {event.traderAddress.slice(0, 6)}...{event.traderAddress.slice(-4)}
                </td>
                <td>
                  {event.polymarketEventSlug ? (
                    <>
                      <a
                        href={`https://polymarket.com/event/${encodeURIComponent(event.polymarketEventSlug)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {event.polymarketMarketTitle
                          ? event.polymarketMarketTitle.length > 48
                            ? `${event.polymarketMarketTitle.slice(0, 47)}…`
                            : event.polymarketMarketTitle
                          : "Open event"}
                      </a>
                      {event.polymarketOutcomeLabel ? (
                        <span className="field-help"> ({event.polymarketOutcomeLabel})</span>
                      ) : null}
                    </>
                  ) : (
                    "—"
                  )}
                </td>
                <td>{event.transferType}</td>
                <td>
                  {event.tokenIds.slice(0, 3).join(", ")}
                  {event.tokenIds.length > 3 ? "..." : ""}
                </td>
                <td>
                  {event.amounts.slice(0, 3).join(", ")}
                  {event.amounts.length > 3 ? "..." : ""}
                </td>
                <td>
                  {event.from.slice(0, 6)}...{event.from.slice(-4)}
                </td>
                <td>
                  {event.to.slice(0, 6)}...{event.to.slice(-4)}
                </td>
                <td>
                  <a
                    href={`https://polygonscan.com/tx/${encodeURIComponent(event.txHash)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    View
                  </a>
                </td>
              </tr>
            ))}
            {events.length === 0 && (
              <tr>
                <td colSpan={9}>No on-chain events yet.</td>
              </tr>
            )}
          </tbody>
        </table>
      </section>
    </main>
  );
}
