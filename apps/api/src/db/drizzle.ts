import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PoolClient } from 'pg';
import * as schema from '../platform/db/schema/index.js';

export type DrizzleDb = NodePgDatabase<typeof schema>;

const clientCache = new WeakMap<PoolClient, DrizzleDb>();

/**
 * Wraps an already checked-out, RLS-scoped `PoolClient` in a Drizzle query builder
 * without opening a new pool connection. Memoized per client for the transaction lifetime.
 */
export function drizzleClient(client: PoolClient): DrizzleDb {
  let db = clientCache.get(client);
  if (!db) {
    db = drizzle(client, { schema });
    clientCache.set(client, db);
  }
  return db;
}

/** Converts a Drizzle `mode: 'string'` PG timestamp (or Date) to a JS Date, preserving null. */
export function toPgDate(value: string | Date | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

/** Converts a Drizzle `mode: 'string'` PG timestamp (or Date) to canonical UTC ISO-8601 string. */
export function toPgIso(value: string | Date | null | undefined): string | null {
  const date = toPgDate(value);
  return date ? date.toISOString() : null;
}
