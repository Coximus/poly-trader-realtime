import { getOptionalDbPool } from "@/lib/db";
import { MarketTradeEvent } from "@/lib/types";

let initialized = false;

export interface QuoteUpdate {
  assetId: string;
  bestBid?: number;
  bestAsk?: number;
  spread?: number;
  feeRateBps?: number;
  timestampMs: number;
}

async function ensureSchema(): Promise<void> {
  if (initialized) return;
  initialized = true;

  const pool = getOptionalDbPool();
  if (!pool) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ingested_activity_events (
      id TEXT PRIMARY KEY,
      trader_address TEXT NOT NULL,
      market TEXT NOT NULL,
      side TEXT NOT NULL,
      price DOUBLE PRECISION NOT NULL,
      size DOUBLE PRECISION NOT NULL,
      asset_id TEXT,
      best_bid DOUBLE PRECISION,
      best_ask DOUBLE PRECISION,
      spread DOUBLE PRECISION,
      fee_rate_bps DOUBLE PRECISION,
      timestamp_ms BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    ALTER TABLE ingested_activity_events
      ADD COLUMN IF NOT EXISTS asset_id TEXT,
      ADD COLUMN IF NOT EXISTS best_bid DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS best_ask DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS spread DOUBLE PRECISION,
      ADD COLUMN IF NOT EXISTS fee_rate_bps DOUBLE PRECISION;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS ingested_quote_updates (
      id BIGSERIAL PRIMARY KEY,
      asset_id TEXT NOT NULL,
      best_bid DOUBLE PRECISION,
      best_ask DOUBLE PRECISION,
      spread DOUBLE PRECISION,
      fee_rate_bps DOUBLE PRECISION,
      timestamp_ms BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_ingested_quote_updates_asset_ts
    ON ingested_quote_updates (asset_id, timestamp_ms DESC);
  `);
}

export async function persistEvents(events: MarketTradeEvent[]): Promise<void> {
  if (events.length === 0) return;
  await ensureSchema();
  const pool = getOptionalDbPool();
  if (!pool) return;

  const query = `
    INSERT INTO ingested_activity_events
      (
        id, trader_address, market, side, price, size, asset_id,
        best_bid, best_ask, spread, fee_rate_bps, timestamp_ms
      )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    ON CONFLICT (id) DO NOTHING;
  `;

  await Promise.all(
    events.map((event) =>
      pool.query(query, [
        event.id,
        event.traderAddress,
        event.market,
        event.side,
        event.price,
        event.size,
        event.assetId ?? null,
        event.bestBid ?? null,
        event.bestAsk ?? null,
        event.spread ?? null,
        event.feeRateBps ?? null,
        Date.parse(event.timestamp),
      ]),
    ),
  );
}

export async function clearIngestedEvents(): Promise<void> {
  await ensureSchema();
  const pool = getOptionalDbPool();
  if (!pool) return;
  await pool.query("TRUNCATE TABLE ingested_activity_events, ingested_quote_updates;");
}

export async function persistQuoteUpdates(updates: QuoteUpdate[]): Promise<void> {
  if (updates.length === 0) return;
  await ensureSchema();
  const pool = getOptionalDbPool();
  if (!pool) return;

  const query = `
    INSERT INTO ingested_quote_updates
      (asset_id, best_bid, best_ask, spread, fee_rate_bps, timestamp_ms)
    VALUES ($1, $2, $3, $4, $5, $6);
  `;

  await Promise.all(
    updates.map((update) =>
      pool.query(query, [
        update.assetId,
        update.bestBid ?? null,
        update.bestAsk ?? null,
        update.spread ?? null,
        update.feeRateBps ?? null,
        update.timestampMs,
      ]),
    ),
  );
}

export async function getReplayTimeline(params: {
  fromMs: number;
  toMs: number;
  assetId?: string;
}): Promise<{ events: MarketTradeEvent[]; quotes: QuoteUpdate[] }> {
  await ensureSchema();
  const pool = getOptionalDbPool();
  if (!pool) {
    return { events: [], quotes: [] };
  }

  const eventParams: Array<string | number> = [params.fromMs, params.toMs];
  const eventAssetFilter = params.assetId ? "AND asset_id = $3" : "";
  if (params.assetId) eventParams.push(params.assetId);
  const eventsResult = await pool.query(
    `
      SELECT
        id,
        trader_address,
        market,
        side,
        price,
        size,
        asset_id,
        best_bid,
        best_ask,
        spread,
        fee_rate_bps,
        timestamp_ms
      FROM ingested_activity_events
      WHERE timestamp_ms >= $1
        AND timestamp_ms <= $2
        ${eventAssetFilter}
      ORDER BY timestamp_ms ASC
      LIMIT 50000;
    `,
    eventParams,
  );

  const quoteParams: Array<string | number> = [params.fromMs, params.toMs];
  const quoteAssetFilter = params.assetId ? "AND asset_id = $3" : "";
  if (params.assetId) quoteParams.push(params.assetId);
  const quotesResult = await pool.query(
    `
      SELECT
        asset_id,
        best_bid,
        best_ask,
        spread,
        fee_rate_bps,
        timestamp_ms
      FROM ingested_quote_updates
      WHERE timestamp_ms >= $1
        AND timestamp_ms <= $2
        ${quoteAssetFilter}
      ORDER BY timestamp_ms ASC
      LIMIT 100000;
    `,
    quoteParams,
  );

  const events: MarketTradeEvent[] = eventsResult.rows.map((row) => ({
    id: row.id as string,
    traderAddress: row.trader_address as string,
    market: row.market as string,
    side: row.side as "BUY" | "SELL",
    price: Number(row.price),
    size: Number(row.size),
    timestamp: new Date(Number(row.timestamp_ms)).toISOString(),
    assetId: (row.asset_id as string | null) ?? undefined,
    bestBid: row.best_bid === null ? undefined : Number(row.best_bid),
    bestAsk: row.best_ask === null ? undefined : Number(row.best_ask),
    spread: row.spread === null ? undefined : Number(row.spread),
    feeRateBps: row.fee_rate_bps === null ? undefined : Number(row.fee_rate_bps),
  }));

  const quotes: QuoteUpdate[] = quotesResult.rows.map((row) => ({
    assetId: row.asset_id as string,
    bestBid: row.best_bid === null ? undefined : Number(row.best_bid),
    bestAsk: row.best_ask === null ? undefined : Number(row.best_ask),
    spread: row.spread === null ? undefined : Number(row.spread),
    feeRateBps: row.fee_rate_bps === null ? undefined : Number(row.fee_rate_bps),
    timestampMs: Number(row.timestamp_ms),
  }));

  return { events, quotes };
}
