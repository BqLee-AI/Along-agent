import { DrizzleQueryError } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PoolClient } from 'pg';
import * as schema from '../platform/db/schema/index.js';

export type DrizzleDb = NodePgDatabase<typeof schema>;

const clientCache = new WeakMap<PoolClient, DrizzleDb>();

interface PreparedWithCache {
  queryWithCache?: (...args: unknown[]) => Promise<unknown>;
}

/**
 * Wraps an already checked-out, RLS-scoped `PoolClient` in a Drizzle query builder
 * without opening a new pool connection. Memoized per client for the transaction lifetime.
 *
 * Unwraps `DrizzleQueryError` back to the underlying `pg` / driver error so callers
 * observing `DatabaseError.code` (e.g. `23505`, `23514`, `40001`) and fault-injection
 * boundaries see identical errors to `client.query()`, without leaking bound SQL params
 * in error messages.
 */
export function drizzleClient(client: PoolClient): DrizzleDb {
  let db = clientCache.get(client);
  if (!db) {
    db = drizzle(client, { schema });
    const session = db._.session;
    const originalPrepare = session.prepareQuery.bind(session);
    session.prepareQuery = (...args) => {
      const prepared = originalPrepare(...args);
      const internal = prepared as unknown as PreparedWithCache;
      if (typeof internal.queryWithCache === 'function') {
        const originalQueryWithCache = internal.queryWithCache.bind(prepared);
        internal.queryWithCache = async (...qArgs: unknown[]) => {
          try {
            return await originalQueryWithCache(...qArgs);
          } catch (error) {
            if (error instanceof DrizzleQueryError && error.cause !== undefined) {
              throw error.cause;
            }
            throw error;
          }
        };
      }
      return prepared;
    };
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
