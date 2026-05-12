import { getOptionalDbPool } from "../db";
import { LifecycleReason, OrderRecord, PolymarketOrderSide, PositionRecord, TradeRecord } from "./types";

interface PersistedPaperState {
  availableBalance: number;
  openOrders: OrderRecord[];
  openPositions: PositionRecord[];
  trades: TradeRecord[];
  realizedPnl: number;
  sequence: number;
}

const STATE_KEY = "default";
let initialized = false;

async function ensureSchema(): Promise<void> {
  if (initialized) return;
  const pool = getOptionalDbPool();
  if (!pool) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_trading_state (
      state_key TEXT PRIMARY KEY,
      available_balance DOUBLE PRECISION NOT NULL,
      open_orders JSONB NOT NULL DEFAULT '[]'::jsonb,
      open_positions JSONB NOT NULL DEFAULT '[]'::jsonb,
      trades JSONB NOT NULL DEFAULT '[]'::jsonb,
      realized_pnl DOUBLE PRECISION NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  initialized = true;
}

function asOrderRecords(value: unknown): OrderRecord[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is OrderRecord => typeof item === "object" && item !== null) as OrderRecord[];
}

function asPositionRecords(value: unknown): PositionRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => {
      const side: PolymarketOrderSide = item.side === "SELL" ? "SELL" : "BUY";
      return { ...item, side } as PositionRecord;
    });
}

function asTradeRecords(value: unknown): TradeRecord[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is TradeRecord => typeof item === "object" && item !== null)
    .map((trade) => ({
      ...trade,
      lifecycleReason: (trade.lifecycleReason ?? "entry") as LifecycleReason,
    })) as TradeRecord[];
}

export async function loadPaperState(): Promise<PersistedPaperState | null> {
  const pool = getOptionalDbPool();
  if (!pool) return null;
  await ensureSchema();

  const result = await pool.query(
    `
      SELECT
        available_balance,
        open_orders,
        open_positions,
        trades,
        realized_pnl,
        sequence
      FROM paper_trading_state
      WHERE state_key = $1
    `,
    [STATE_KEY],
  );
  if (result.rowCount === 0) return null;
  const row = result.rows[0] as {
    available_balance: number;
    open_orders: unknown;
    open_positions: unknown;
    trades: unknown;
    realized_pnl: number;
    sequence: number;
  };

  return {
    availableBalance: row.available_balance,
    openOrders: asOrderRecords(row.open_orders),
    openPositions: asPositionRecords(row.open_positions),
    trades: asTradeRecords(row.trades),
    realizedPnl: row.realized_pnl,
    sequence: row.sequence,
  };
}

export async function savePaperState(state: PersistedPaperState): Promise<void> {
  const pool = getOptionalDbPool();
  if (!pool) return;
  await ensureSchema();

  await pool.query(
    `
      INSERT INTO paper_trading_state (
        state_key,
        available_balance,
        open_orders,
        open_positions,
        trades,
        realized_pnl,
        sequence
      ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7)
      ON CONFLICT (state_key) DO UPDATE SET
        available_balance = EXCLUDED.available_balance,
        open_orders = EXCLUDED.open_orders,
        open_positions = EXCLUDED.open_positions,
        trades = EXCLUDED.trades,
        realized_pnl = EXCLUDED.realized_pnl,
        sequence = EXCLUDED.sequence,
        updated_at = NOW()
    `,
    [
      STATE_KEY,
      state.availableBalance,
      JSON.stringify(state.openOrders),
      JSON.stringify(state.openPositions),
      JSON.stringify(state.trades),
      state.realizedPnl,
      state.sequence,
    ],
  );
}
