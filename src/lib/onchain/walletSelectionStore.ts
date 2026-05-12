import { getOptionalDbPool } from "@/lib/db";
import { WalletSelectionConfig } from "./walletActivityMonitor";

const STATE_KEY = "default";
let initialized = false;

async function ensureSchema(): Promise<void> {
  if (initialized) return;
  const pool = getOptionalDbPool();
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS onchain_monitor_config (
      state_key TEXT PRIMARY KEY,
      selection_config JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  initialized = true;
}

export async function loadWalletSelectionConfig(): Promise<WalletSelectionConfig | null> {
  const pool = getOptionalDbPool();
  if (!pool) return null;
  await ensureSchema();
  const result = await pool.query(
    `
      SELECT selection_config
      FROM onchain_monitor_config
      WHERE state_key = $1
    `,
    [STATE_KEY],
  );
  if (result.rowCount === 0) return null;
  const row = result.rows[0] as { selection_config?: unknown };
  if (!row.selection_config || typeof row.selection_config !== "object") return null;
  return row.selection_config as WalletSelectionConfig;
}

export async function saveWalletSelectionConfig(config: WalletSelectionConfig): Promise<void> {
  const pool = getOptionalDbPool();
  if (!pool) return;
  await ensureSchema();
  await pool.query(
    `
      INSERT INTO onchain_monitor_config (state_key, selection_config)
      VALUES ($1, $2::jsonb)
      ON CONFLICT (state_key) DO UPDATE SET
        selection_config = EXCLUDED.selection_config,
        updated_at = NOW()
    `,
    [STATE_KEY, JSON.stringify(config)],
  );
}
