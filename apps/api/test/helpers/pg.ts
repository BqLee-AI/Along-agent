import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Pool } from 'pg';

const MIGRATIONS_DIR = new URL('../../../../infra/migrations/', import.meta.url);

export interface IsolatedSchemaDatabase {
  schema: string;
  connectionString: string;
  pool: Pool;
  close(): Promise<void>;
}

export interface IsolatedSchemaOptions {
  /** Schema prefix (default `'integration'`). */
  prefix?: string;
  /** Max connections for the isolated schema pool (default `3`). */
  max?: number;
  /** Additional PostgreSQL `options` flags (e.g. `-c timezone=Pacific/Honolulu`). */
  extraOptions?: string;
  /** When set, applies all migrations strictly before this prefix (e.g. `'0015'`). */
  beforeMigration?: string;
  /** Append `,pg_catalog` to `search_path` so public business tables are unreachable (default `true`). */
  includePgCatalog?: boolean;
}

/**
 * Creates a schema-isolated PostgreSQL pool for migration or unit-scope DB tests,
 * guaranteeing schema drop and pool shutdown on both setup error and `close()`.
 */
export async function createIsolatedSchemaDatabase(
  databaseUrl: string,
  options: IsolatedSchemaOptions = {},
): Promise<IsolatedSchemaDatabase> {
  const schema = `${options.prefix ?? 'integration'}_${randomUUID().replaceAll('-', '')}`;
  const management = new Pool({ connectionString: databaseUrl, max: 1 });
  const url = new URL(databaseUrl);
  const inherited = url.searchParams.getAll('options').join(' ');
  const searchPath = options.includePgCatalog === false ? schema : `${schema},pg_catalog`;
  const parts = [inherited, options.extraOptions, `-csearch_path=${searchPath}`].filter(Boolean);
  url.searchParams.set('options', parts.join(' '));
  const connectionString = url.toString();
  const pool = new Pool({ connectionString, max: options.max ?? 3 });

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    let firstError: unknown;
    try {
      await pool.end();
    } catch (error) {
      firstError = error;
    }
    try {
      await management.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    } finally {
      try {
        await management.end();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  try {
    await management.query(`CREATE SCHEMA "${schema}"`);
    if (options.beforeMigration) {
      const files = (await readdir(MIGRATIONS_DIR))
        .filter((name) => name.endsWith('.sql') && name < options.beforeMigration!)
        .sort();
      const client = await pool.connect();
      try {
        for (const filename of files) {
          await client.query(await readFile(new URL(filename, MIGRATIONS_DIR), 'utf8'));
        }
      } finally {
        client.release();
      }
    }
    return { schema, connectionString, pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * Opens an independent PostgreSQL pool bound to the same target schema/connection
 * as an existing test pool or connection string (for concurrent lock/worker tests).
 */
export function createSecondaryPool(source: Pool | string, max = 1): Pool {
  return typeof source === 'string'
    ? new Pool({ connectionString: source, max })
    : new Pool({ ...source.options, max });
}
