import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Pool } from 'pg';

const MIGRATIONS_DIR = new URL('../../../../infra/migrations/', import.meta.url);

async function applyMigrations(pool: Pool, before?: string): Promise<void> {
  const files = (await readdir(MIGRATIONS_DIR))
    .filter((name) => name.endsWith('.sql') && (before === undefined || name < before))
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

/** Provider tests migrate legacy rows against a minimal agent_runs table.
 * Include the HTTP quota ledger without pulling in 0075's entire identity schema. */
export async function setupProviderSchema(pool: Pool) {
  await pool.query(`
    CREATE TABLE schema_migrations(version text PRIMARY KEY);
    INSERT INTO schema_migrations(version) VALUES ('0027'), ('0076');
    CREATE TABLE agent_runs(id uuid PRIMARY KEY, owner_id uuid NOT NULL);
    CREATE TABLE identity_rate_limits (
      action text NOT NULL, dimension text NOT NULL, subject_digest bytea NOT NULL,
      subject_key_id text NOT NULL, window_started_at timestamptz NOT NULL,
      window_seconds integer NOT NULL, count integer NOT NULL, expires_at timestamptz NOT NULL,
      PRIMARY KEY (action, dimension, subject_digest, window_started_at, window_seconds)
    )`);
  for (const file of ['0028_model_providers.sql', '0077_audit_security_events.sql']) {
    await pool.query(await readFile(new URL(file, MIGRATIONS_DIR), 'utf8'));
  }
}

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
    if (options.beforeMigration) await applyMigrations(pool, options.beforeMigration);
    return { schema, connectionString, pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export interface RlsTestDatabase extends IsolatedSchemaDatabase {
  appPool: Pool;
  appRole: string;
}

/**
 * Fully migrate an isolated schema and connect as the restricted application
 * role. Reuse along_app's migration grants if present; otherwise use a unique
 * NOLOGIN role confined to this test schema. The fixture pool remains privileged.
 */
export async function createRlsTestDatabase(databaseUrl: string): Promise<RlsTestDatabase> {
  const db = await createIsolatedSchemaDatabase(databaseUrl, { prefix: 'rls', max: 1 });
  const management = new Pool({ connectionString: db.connectionString, max: 1 });
  let appPool: Pool | undefined;
  let createdRole: string | undefined;
  let closing: Promise<void> | undefined;

  async function cleanup(): Promise<void> {
    try {
      await appPool?.end();
    } finally {
      try {
        await db.close();
      } finally {
        try {
          // Dropping the schema first removes the role's object privileges.
          if (createdRole) await management.query(`DROP ROLE "${createdRole}"`);
        } finally {
          await management.end();
        }
      }
    }
  }

  function close(): Promise<void> {
    return (closing ??= cleanup());
  }

  try {
    await applyMigrations(db.pool);
    const existing = await management.query("SELECT 1 FROM pg_roles WHERE rolname = 'along_app'");
    let appRole = 'along_app';
    if (existing.rowCount === 0) {
      appRole = `${db.schema}_app`;
      await management.query(
        `CREATE ROLE "${appRole}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION`,
      );
      createdRole = appRole;
      // PG16 does not automatically grant SET when a non-superuser creates a role.
      await management.query(`GRANT "${appRole}" TO CURRENT_USER WITH SET TRUE`);
      await management.query(`
        GRANT USAGE ON SCHEMA "${db.schema}" TO "${appRole}";
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${db.schema}" TO "${appRole}";
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA "${db.schema}" TO "${appRole}";
        GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "${db.schema}" TO "${appRole}";
      `);
    }

    const url = new URL(db.connectionString);
    // Set role during connection startup, so every checkout uses RLS, including
    // those triggered by the production transaction helper and pool.query().
    const options = url.searchParams.get('options');
    url.searchParams.set('options', `${options} -crole=${appRole}`);
    appPool = new Pool({ connectionString: url.toString(), max: 1 });
    return { ...db, appRole, appPool, close };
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
