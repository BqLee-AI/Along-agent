import { Pool, type PoolClient, type PoolConfig } from 'pg';

export const DEFAULT_MAIN_POOL_MAX = 8;
export const DEFAULT_OWNERSHIP_POOL_MAX = 5;
export const DEFAULT_RECEIVE_POOL_MAX = 1;
export const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 3_000;

/**
 * Bounded per-process main pool cap (default 8; optional DB_POOL_MAX clamped to [2, 32]).
 * Ownership (max 5), notification receive (max 1), and SignalHub LISTEN (<=1) maintain
 * isolated connection budgets to avoid lock-ring deadlocks and starvation.
 */
export function resolveMainPoolMax(): number {
  const raw = process.env.DB_POOL_MAX;
  if (!raw) return DEFAULT_MAIN_POOL_MAX;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 2 || parsed > 32) return DEFAULT_MAIN_POOL_MAX;
  return parsed;
}

// With no explicit options or DATABASE_URL, routes report NOT_READY.
export function createPool(connection?: string | PoolConfig): Pool | null {
  const options =
    typeof connection === 'string'
      ? { connectionString: connection }
      : (connection ?? { connectionString: process.env.DATABASE_URL });
  if (!connection && !options.connectionString) return null;
  const pool = new Pool({
    max: resolveMainPoolMax(),
    connectionTimeoutMillis: DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
    ...options,
  });
  pool.on('error', reportConnectionError);
  pool.on('connect', observeConnection);
  return pool;
}

function observeConnection(client: PoolClient): void {
  // Checked-out clients emit errors independently of the pool's idle listener.
  client.on('error', reportConnectionError);
}

function reportConnectionError(error: Error): void {
  console.error('[db] connection lost:', error.message);
}

export type { Pool, PoolClient };
