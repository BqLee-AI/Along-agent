import { Pool, type PoolClient, type PoolConfig } from 'pg';

const DEFAULT_MAIN_POOL_MAX = 8;
const DEFAULT_OWNERSHIP_POOL_MAX = 5;
export const DEFAULT_RECEIVE_POOL_MAX = 1;
export const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 3_000;

// Keep isolated connection budgets for workers, ownership, notification receive,
// and SignalHub LISTEN to avoid lock-ring deadlocks and starvation.
function resolvePoolMax(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]?.trim() || fallback);
  return Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function resolveOwnershipPoolMax(): number {
  return resolvePoolMax('RUN_DRIVER_OWNERSHIP_POOL_MAX', DEFAULT_OWNERSHIP_POOL_MAX, 3, 32);
}

export function createWorkerPool(): Pool | null {
  const connectionString = process.env.WORKER_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) return null;
  const max = resolvePoolMax('WORKER_DB_POOL_MAX', DEFAULT_MAIN_POOL_MAX, 2, 32);
  return createPool({ connectionString, max });
}

// With no explicit options or DATABASE_URL, routes report NOT_READY.
export function createPool(connection?: string | PoolConfig): Pool | null {
  const options =
    typeof connection === 'string'
      ? { connectionString: connection }
      : (connection ?? { connectionString: process.env.DATABASE_URL });
  if (!connection && !options.connectionString) return null;
  const pool = new Pool({
    max: resolvePoolMax('DB_POOL_MAX', DEFAULT_MAIN_POOL_MAX, 2, 32),
    connectionTimeoutMillis: DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
    ...options,
  });
  pool.on('error', reportConnectionError);
  pool.on('connect', observeConnection);
  return pool;
}

export function createAppPool(): Pool | null {
  return createPool(process.env.APP_DATABASE_URL ?? process.env.DATABASE_URL);
}

function observeConnection(client: PoolClient): void {
  // Checked-out clients emit errors independently of the pool's idle listener.
  client.on('error', reportConnectionError);
}

function reportConnectionError(error: Error): void {
  console.error('[db] connection lost:', error.message);
}

export type { Pool, PoolClient };
