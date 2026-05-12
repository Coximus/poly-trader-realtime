"use client";

import { useEffect, useMemo, useState } from "react";
import { CopyRule } from "@/lib/strategy/types";
import { formatWallet } from "@/lib/ui/traderTableUtils";

function ruleEntrySummary(rule: CopyRule): string {
  const e = rule.entry;
  if (e.requireBypassMatch && e.bypassMinFiltersWhenAllCategoriesMatch?.length) {
    return `Entry: only traders with all of ${e.bypassMinFiltersWhenAllCategoriesMatch.join(", ")} (min profit / trades24h ignored).`;
  }
  const parts: string[] = [];
  if (e.minProfitPct !== undefined) parts.push(`min profit ${e.minProfitPct}%`);
  if (e.minTrades24h !== undefined) parts.push(`min ${e.minTrades24h} trades / 24h`);
  if (e.bypassMinFiltersWhenAllCategoriesMatch?.length) {
    parts.push(`bypass mins if all: ${e.bypassMinFiltersWhenAllCategoriesMatch.join(", ")}`);
  }
  return parts.length > 0 ? `Entry: ${parts.join(" · ")}` : "Entry: (none)";
}

function ruleExitSummary(rule: CopyRule): string {
  if (rule.exit.followTraderExitAlways) {
    return "Exit: always follow source trader (TP/SL fields unused for exits).";
  }
  return `Exit: TP/SL (${rule.exit.defaultTakeProfitPct}% / −${rule.exit.defaultStopLossPct}%).`;
}

interface RuleEngineState {
  activeCopiedPositions: Array<{ tokenId: string; sourceTrader: string; ruleId: string }>;
  proportionalMarketSessions?: Array<{ sourceTrader: string; marketKey: string; ruleId: string; scale: number }>;
  appliedRulesCount: Record<string, number>;
  rejectedReasonCount: Record<string, number>;
  recentDecisions: Array<{
    timestamp: string;
    eventId: string;
    traderAddress: string;
    tokenId?: string;
    action: string;
    ruleId?: string;
    reason: string;
  }>;
}

export default function RulesPage() {
  const [formRules, setFormRules] = useState<CopyRule[]>([]);
  const [rulesJson, setRulesJson] = useState("[]");
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [rulesSaving, setRulesSaving] = useState(false);
  const [ruleEngineState, setRuleEngineState] = useState<RuleEngineState | null>(null);
  const [showRulesJsonEditor, setShowRulesJsonEditor] = useState(false);
  const [decisionActionFilter, setDecisionActionFilter] = useState("all");
  const [decisionReasonFilter, setDecisionReasonFilter] = useState("all");
  const [decisionRuleFilter, setDecisionRuleFilter] = useState("all");

  const loadRules = async () => {
    try {
      const res = await fetch("/api/trading/rules");
      const data = (await res.json()) as { rules: CopyRule[]; engine?: RuleEngineState };
      setFormRules(data.rules ?? []);
      setRulesJson(JSON.stringify(data.rules ?? [], null, 2));
      setRuleEngineState(data.engine ?? null);
      setRulesError(null);
    } catch {
      setRulesError("Failed to load rules");
    }
  };

  useEffect(() => {
    void loadRules();
  }, []);

  const saveFormRules = async () => {
    setRulesSaving(true);
    try {
      const res = await fetch("/api/trading/rules", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(formRules),
      });
      if (!res.ok) {
        const errorPayload = (await res.json().catch(() => ({}))) as {
          error?: string;
          blockedRuleIds?: string[];
          openPositionsCount?: number;
        };
        if (res.status === 409 && errorPayload.blockedRuleIds?.length) {
          setRulesError(
            `Cannot delete rule(s) with open positions: ${errorPayload.blockedRuleIds.join(", ")} (${errorPayload.openPositionsCount ?? 0} open position(s)). Close those trades first.`,
          );
        } else {
          setRulesError(errorPayload.error ?? "Failed to save rules");
        }
      } else {
        const data = (await res.json()) as { rules: CopyRule[]; engine?: RuleEngineState };
        setFormRules(data.rules);
        setRulesJson(JSON.stringify(data.rules, null, 2));
        setRuleEngineState(data.engine ?? null);
        setRulesError(null);
      }
    } catch {
      setRulesError("Failed to save rules");
    } finally {
      setRulesSaving(false);
    }
  };

  const filteredDecisions = useMemo(
    () =>
      (ruleEngineState?.recentDecisions ?? []).filter((decision) => {
        if (decisionActionFilter !== "all" && decision.action !== decisionActionFilter) return false;
        if (decisionReasonFilter !== "all" && decision.reason !== decisionReasonFilter) return false;
        if (decisionRuleFilter !== "all" && (decision.ruleId ?? "") !== decisionRuleFilter) return false;
        return true;
      }),
    [ruleEngineState, decisionActionFilter, decisionReasonFilter, decisionRuleFilter],
  );

  return (
    <main className="page">
      <h1>Rules</h1>
      <section className="card">
        <p className="rules-order-hint">
          {formRules.length} rule(s). Evaluation order is top to bottom — the first enabled rule whose entry conditions match wins.
        </p>
        <div className="controls-row">
          <button className="action-button" onClick={() => void loadRules()} disabled={rulesSaving}>Reload Rules</button>
          <button className="action-button" onClick={() => void saveFormRules()} disabled={rulesSaving}>
            {rulesSaving ? "Saving..." : "Save Rules"}
          </button>
        </div>
        {rulesError && <p className="error-text">{rulesError}</p>}
        {formRules.map((rule, index) => (
          <div key={`${rule.id}-${index}`} className="rule-card">
            <div className="rule-card-order">#{index + 1}</div>
            <div className="controls-row">
              <label>Rule Name<input value={rule.name} onChange={(e) => setFormRules((prev) => prev.map((item, idx) => idx === index ? { ...item, name: e.target.value } : item))} /></label>
              <label>Rule ID<input value={rule.id} onChange={(e) => setFormRules((prev) => prev.map((item, idx) => idx === index ? { ...item, id: e.target.value } : item))} /></label>
              <label>Enabled<select value={rule.enabled ? "true" : "false"} onChange={(e) => setFormRules((prev) => prev.map((item, idx) => idx === index ? { ...item, enabled: e.target.value === "true" } : item))}><option value="true">true</option><option value="false">false</option></select></label>
            </div>
            <p className="rule-summary">{ruleEntrySummary(rule)}</p>
            <p className="rule-summary">{ruleExitSummary(rule)}</p>
            {rule.copyStrategy === "proportional_market" ? (
              <p className="rule-summary">
                Strategy: proportional per condition — first BUY caps at max{" "}
                {rule.maxFirstEntryPctOfWallet ?? 5}% of total paper equity; follow-ups at fixed scale (paper only).
              </p>
            ) : null}
          </div>
        ))}
        <button className="section-toggle" onClick={() => setShowRulesJsonEditor((current) => !current)}>
          Advanced JSON Editor {showRulesJsonEditor ? "▼" : "▶"}
        </button>
        {showRulesJsonEditor && (
          <textarea className="rules-editor" value={rulesJson} onChange={(event) => setRulesJson(event.target.value)} spellCheck={false} />
        )}
      </section>
      <section className="card">
        <div className="health-grid">
          <div>Active copied positions (legacy map): {ruleEngineState?.activeCopiedPositions.length ?? 0}</div>
          <div>Proportional market sessions: {ruleEngineState?.proportionalMarketSessions?.length ?? 0}</div>
          <div>Applied rules: {ruleEngineState ? Object.entries(ruleEngineState.appliedRulesCount).map(([ruleId, count]) => `${ruleId}: ${count}`).join(", ") || "-" : "-"}</div>
          <div>Rejected reasons: {ruleEngineState ? Object.entries(ruleEngineState.rejectedReasonCount).map(([reason, count]) => `${reason}: ${count}`).join(", ") || "-" : "-"}</div>
        </div>
        <h3>Recent Rule Decisions</h3>
        <div className="controls-row">
          <label>Action<input value={decisionActionFilter} onChange={(e) => setDecisionActionFilter(e.target.value)} /></label>
          <label>Reason<input value={decisionReasonFilter} onChange={(e) => setDecisionReasonFilter(e.target.value)} /></label>
          <label>Rule<input value={decisionRuleFilter} onChange={(e) => setDecisionRuleFilter(e.target.value)} /></label>
        </div>
        <table>
          <thead><tr><th>Time</th><th>Action</th><th>Reason</th><th>Rule</th><th>Trader</th><th>Token</th></tr></thead>
          <tbody>
            {filteredDecisions.slice(0, 30).map((decision, index) => (
              <tr key={`${decision.eventId}-${decision.timestamp}-${decision.action}-${decision.reason}-${index}`}>
                <td>{new Date(decision.timestamp).toLocaleTimeString()}</td>
                <td>{decision.action}</td>
                <td>{decision.reason}</td>
                <td>{decision.ruleId ?? "-"}</td>
                <td>{formatWallet(decision.traderAddress)}</td>
                <td>{decision.tokenId ?? "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </main>
  );
}
