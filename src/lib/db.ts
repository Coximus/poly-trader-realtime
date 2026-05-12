import { Pool } from "pg";

let pool: Pool | null = null;

function createPool(): Pool | null {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return null;

  const created = new Pool({ connectionString });
  created.on("error", () => {
    // Drop the current pool so the next request can attempt a fresh reconnect.
    pool = null;
  });
  return created;
}

export function getOptionalDbPool(): Pool | null {
  if (!pool) {
    pool = createPool();
  }
  return pool;
}

export function getDbPool(): Pool {
  const resolved = getOptionalDbPool();
  if (!resolved) {
    throw new Error("DATABASE_URL is not set or database is unavailable");
  }
  return resolved;
}
