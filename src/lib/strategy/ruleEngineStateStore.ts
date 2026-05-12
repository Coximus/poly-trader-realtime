import { getOptionalDbPool } from "../db";
import { ActiveCopiedPosition, CopyRule, LongHorizonMarketPolicy, ProportionalMarketSession } from "./types";

interface RuleDecisionLogEntry {
  timestamp: string;
  eventId: string;
  traderAddress: string;
  tokenId?: string;
  side: "BUY" | "SELL";
  action:
    | "skip"
    | "copy_entry"
    | "close_follow_trader_exit"
    | "close_take_profit"
    | "close_stop_loss"
    | "close_market_resolution";
  ruleId?: string;
  reason: string;
}

export interface PersistedRuleEngineState {
  rules: CopyRule[];
  activePositions: ActiveCopiedPosition[];
  copiedEventIds: string[];
  proportionalMarketSessions?: ProportionalMarketSession[];
  appliedRulesCount: Record<string, number>;
  rejectedReasonCount: Record<string, number>;
  stopLossAtByTrader: Record<string, number>;
  decisionLog: RuleDecisionLogEntry[];
  safetyConfig?: {
    armed: boolean;
    killSwitch: boolean;
    maxDailyLossUsd: number;
    maxTradesPerHour: number;
    /** When true: block opening new markets; still mirror activity where we already have exposure. */
    pauseNewMarketEntries?: boolean;
  };
  safetyState?: {
    currentDay: string;
    dailyRealizedPnlUsd: number;
    recentEntryTimestamps: number[];
  };
  /** Source-trader+market keys confirmed via Polygon ERC-1155 activity before first paper entry on that market. */
  chainConfirmedMarketKeys?: string[];
  /** Source-trader+market keys we permanently skip for first entry after insufficient available balance (<$200). */
  foregoneNewMarketLowBalanceKeys?: string[];
  /** Long-horizon (>24h to Gamma endDate) take-profit + stop-copy tracking per trader+market. */
  longHorizonMarketPolicies?: LongHorizonMarketPolicy[];
}

const STATE_KEY = "default";
let initialized = false;

async function ensureSchema(): Promise<void> {
  if (initialized) return;
  const pool = getOptionalDbPool();
  if (!pool) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS rule_engine_state (
      state_key TEXT PRIMARY KEY,
      rules JSONB NOT NULL DEFAULT '[]'::jsonb,
      active_positions JSONB NOT NULL DEFAULT '[]'::jsonb,
      copied_event_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      proportional_market_sessions JSONB NOT NULL DEFAULT '[]'::jsonb,
      applied_rules_count JSONB NOT NULL DEFAULT '{}'::jsonb,
      rejected_reason_count JSONB NOT NULL DEFAULT '{}'::jsonb,
      stop_loss_at_by_trader JSONB NOT NULL DEFAULT '{}'::jsonb,
      decision_log JSONB NOT NULL DEFAULT '[]'::jsonb,
      safety_config JSONB NOT NULL DEFAULT '{}'::jsonb,
      safety_state JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    ALTER TABLE rule_engine_state
      ADD COLUMN IF NOT EXISTS proportional_market_sessions JSONB NOT NULL DEFAULT '[]'::jsonb
  `);

  await pool.query(`
    ALTER TABLE rule_engine_state
      ADD COLUMN IF NOT EXISTS foregone_new_market_low_balance_keys JSONB NOT NULL DEFAULT '[]'::jsonb
  `);

  await pool.query(`
    ALTER TABLE rule_engine_state
      ADD COLUMN IF NOT EXISTS long_horizon_market_policies JSONB NOT NULL DEFAULT '[]'::jsonb
  `);

  await pool.query(`
    ALTER TABLE rule_engine_state
      ADD COLUMN IF NOT EXISTS chain_confirmed_market_keys JSONB NOT NULL DEFAULT '[]'::jsonb
  `);

  initialized = true;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asRecordNumber(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, raw]) => [key, Number(raw) || 0]),
  );
}

export async function loadRuleEngineState(): Promise<PersistedRuleEngineState | null> {
  const pool = getOptionalDbPool();
  if (!pool) return null;
  await ensureSchema();

  const result = await pool.query(
    `
      SELECT
        rules,
        active_positions,
        copied_event_ids,
        proportional_market_sessions,
        applied_rules_count,
        rejected_reason_count,
        stop_loss_at_by_trader,
        decision_log,
        safety_config,
        safety_state,
        foregone_new_market_low_balance_keys,
        long_horizon_market_policies,
        chain_confirmed_market_keys
      FROM rule_engine_state
      WHERE state_key = $1
    `,
    [STATE_KEY],
  );
  if (result.rowCount === 0) return null;
  const row = result.rows[0] as Record<string, unknown>;

  return {
    rules: asArray<CopyRule>(row.rules),
    activePositions: asArray<ActiveCopiedPosition>(row.active_positions),
    copiedEventIds: asArray<string>(row.copied_event_ids),
    proportionalMarketSessions: asArray<ProportionalMarketSession>(row.proportional_market_sessions),
    appliedRulesCount: asRecordNumber(row.applied_rules_count),
    rejectedReasonCount: asRecordNumber(row.rejected_reason_count),
    stopLossAtByTrader: asRecordNumber(row.stop_loss_at_by_trader),
    decisionLog: asArray<RuleDecisionLogEntry>(row.decision_log),
    safetyConfig:
      row.safety_config && typeof row.safety_config === "object"
        ? (row.safety_config as PersistedRuleEngineState["safetyConfig"])
        : undefined,
    safetyState:
      row.safety_state && typeof row.safety_state === "object"
        ? (row.safety_state as PersistedRuleEngineState["safetyState"])
        : undefined,
    foregoneNewMarketLowBalanceKeys: asArray<string>(row.foregone_new_market_low_balance_keys),
    longHorizonMarketPolicies: asArray<LongHorizonMarketPolicy>(row.long_horizon_market_policies),
    chainConfirmedMarketKeys: asArray<string>(row.chain_confirmed_market_keys),
  };
}

export async function saveRuleEngineState(state: PersistedRuleEngineState): Promise<void> {
  const pool = getOptionalDbPool();
  if (!pool) return;
  await ensureSchema();

  await pool.query(
    `
      INSERT INTO rule_engine_state (
        state_key,
        rules,
        active_positions,
        copied_event_ids,
        proportional_market_sessions,
        applied_rules_count,
        rejected_reason_count,
        stop_loss_at_by_trader,
        decision_log,
        safety_config,
        safety_state,
        foregone_new_market_low_balance_keys,
        long_horizon_market_policies,
        chain_confirmed_market_keys
      ) VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb)
      ON CONFLICT (state_key) DO UPDATE SET
        rules = EXCLUDED.rules,
        active_positions = EXCLUDED.active_positions,
        copied_event_ids = EXCLUDED.copied_event_ids,
        proportional_market_sessions = EXCLUDED.proportional_market_sessions,
        applied_rules_count = EXCLUDED.applied_rules_count,
        rejected_reason_count = EXCLUDED.rejected_reason_count,
        stop_loss_at_by_trader = EXCLUDED.stop_loss_at_by_trader,
        decision_log = EXCLUDED.decision_log,
        safety_config = EXCLUDED.safety_config,
        safety_state = EXCLUDED.safety_state,
        foregone_new_market_low_balance_keys = EXCLUDED.foregone_new_market_low_balance_keys,
        long_horizon_market_policies = EXCLUDED.long_horizon_market_policies,
        chain_confirmed_market_keys = EXCLUDED.chain_confirmed_market_keys,
        updated_at = NOW()
    `,
    [
      STATE_KEY,
      JSON.stringify(state.rules),
      JSON.stringify(state.activePositions),
      JSON.stringify(state.copiedEventIds),
      JSON.stringify(state.proportionalMarketSessions ?? []),
      JSON.stringify(state.appliedRulesCount),
      JSON.stringify(state.rejectedReasonCount),
      JSON.stringify(state.stopLossAtByTrader),
      JSON.stringify(state.decisionLog),
      JSON.stringify(state.safetyConfig ?? {}),
      JSON.stringify(state.safetyState ?? {}),
      JSON.stringify(state.foregoneNewMarketLowBalanceKeys ?? []),
      JSON.stringify(state.longHorizonMarketPolicies ?? []),
      JSON.stringify(state.chainConfirmedMarketKeys ?? []),
    ],
  );
}
