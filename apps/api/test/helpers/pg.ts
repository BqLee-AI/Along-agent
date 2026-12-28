import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Client, Pool, type PoolClient } from 'pg';

const MIGRATIONS_DIR = new URL('../../../../infra/migrations/', import.meta.url);
const TEMPLATE_LOCK_KEY = 'along_test_template_db';

interface LoadedMigrations {
  digest: string;
  sqls: readonly string[];
}

let cachedMigrations: Promise<LoadedMigrations> | undefined;

function loadMigrations(): Promise<LoadedMigrations> {
  return (cachedMigrations ??= (async () => {
    const files = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith('.sql')).sort();
    const sqls = await Promise.all(
      files.map((filename) => readFile(new URL(filename, MIGRATIONS_DIR), 'utf8')),
    );
    const hash = createHash('sha256');
    for (let i = 0; i < files.length; i++) {
      hash.update(files[i]!);
      hash.update('\0');
      hash.update(sqls[i]!);
      hash.update('\0');
    }
    return { digest: hash.digest('hex').slice(0, 8), sqls };
  })());
}

/** Apply all SQL migrations in sorted order on one connection. */
export async function applyMigrations(target: Pool | PoolClient | Client): Promise<void> {
  const { sqls } = await loadMigrations();
  if (target instanceof Pool) {
    const client = await target.connect();
    try {
      for (const sql of sqls) await client.query(sql);
    } finally {
      client.release();
    }
    return;
  }
  for (const sql of sqls) await target.query(sql);
}

function withSearchPath(databaseUrl: string, searchPath: string, extraOptions?: string): string {
  const url = new URL(databaseUrl);
  const inherited = url.searchParams.getAll('options').join(' ');
  const parts = [inherited, extraOptions, `-csearch_path=${searchPath}`].filter(Boolean);
  url.searchParams.set('options', parts.join(' '));
  return url.toString();
}

export interface ClonedTestDatabase {
  dbName: string;
  connectionString: string;
  close(): Promise<void>;
}

/**
 * Clones an isolated PostgreSQL database from a lazily migrated template DB keyed by
 * `(migrationsDigest, hasAlongAppRole)`. Returns `null` when the connected role lacks
 * `CREATEDB`, allowing callers to fall back transparently to schema isolation.
 */
export async function createClonedTestDatabase(
  databaseUrl: string,
  prefix = 'along_it',
): Promise<ClonedTestDatabase | null> {
  const { digest } = await loadMigrations();
  const management = new Pool({ connectionString: databaseUrl, max: 1 });
  const dbName = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  let dbCreated = false;
  let closed = false;

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    let firstError: unknown;
    if (dbCreated) {
      try {
        // Prefer graceful DROP DATABASE so recently ended pools finish TCP teardown
        // without receiving PG 57P01; only fall back to WITH (FORCE) if a client leaked.
        for (let attempt = 0; ; attempt++) {
          try {
            await management.query(`DROP DATABASE IF EXISTS "${dbName}"`);
            break;
          } catch (error) {
            const code =
              typeof error === 'object' && error !== null && 'code' in error
                ? String((error as { code?: unknown }).code)
                : '';
            if (code !== '55006') throw error;
            if (attempt >= 3) {
              await management.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)));
          }
        }
      } catch (error) {
        firstError = error;
      }
    }
    try {
      await management.end();
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
    if (firstError !== undefined) throw firstError;
  }

  try {
    let canCreate = false;
    const client = await management.connect();
    try {
      const {
        rows: [priv],
      } = await client.query<{ can_create: boolean }>(
        'SELECT rolsuper OR rolcreatedb AS can_create FROM pg_roles WHERE rolname = CURRENT_USER',
      );
      canCreate = Boolean(priv?.can_create);
      if (canCreate) {
        // Serialize template initialization and WAL_LOG cloning so parallel Bun workers
        // never race on template creation or hit PG 55006 on the source template DB.
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [TEMPLATE_LOCK_KEY]);
        try {
          const {
            rows: [roleState],
          } = await client.query<{ has_roles: boolean }>(
            "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'along_app') AS has_roles",
          );
          const templateDb = `along_tpl_${digest}_${roleState?.has_roles ? 'r1' : 'r0'}`;
          const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
            templateDb,
          ]);
          if (existing.rowCount === 0) {
            await client.query(`CREATE DATABASE "${templateDb}"`);
            try {
              const tplUrl = new URL(databaseUrl);
              tplUrl.pathname = `/${templateDb}`;
              const migClient = new Client({
                connectionString: withSearchPath(tplUrl.toString(), 'public,pg_catalog'),
              });
              await migClient.connect();
              try {
                await applyMigrations(migClient);
              } finally {
                await migClient.end();
              }
              await client.query(
                `ALTER DATABASE "${templateDb}" WITH is_template = true ALLOW_CONNECTIONS = false`,
              );
            } catch (error) {
              await client
                .query(`DROP DATABASE IF EXISTS "${templateDb}" WITH (FORCE)`)
                .catch(() => {});
              throw error;
            }
          }

          // Retry briefly on SQLSTATE 55006 in case an autovacuum backend momentarily
          // touches the template database between template creation and clone.
          for (let attempt = 0; ; attempt++) {
            try {
              await client.query(`CREATE DATABASE "${dbName}" TEMPLATE "${templateDb}"`);
              dbCreated = true;
              break;
            } catch (error) {
              const code =
                typeof error === 'object' && error !== null && 'code' in error
                  ? String((error as { code?: unknown }).code)
                  : '';
              if (code !== '55006' || attempt >= 4) throw error;
              await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
            }
          }
        } finally {
          await client
            .query('SELECT pg_advisory_unlock(hashtext($1))', [TEMPLATE_LOCK_KEY])
            .catch(() => {});
        }
      }
    } finally {
      client.release();
    }
    if (!canCreate) {
      await close();
      return null;
    }

    const clonedUrl = new URL(databaseUrl);
    clonedUrl.pathname = `/${dbName}`;
    return {
      dbName,
      connectionString: withSearchPath(clonedUrl.toString(), 'public,pg_catalog'),
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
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
  /** When true, applies the baseline migrations into the isolated schema. */
  applyMigrations?: boolean;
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
  const searchPath = options.includePgCatalog === false ? schema : `${schema},pg_catalog`;
  const connectionString = withSearchPath(databaseUrl, searchPath, options.extraOptions);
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
    if (options.applyMigrations) await applyMigrations(pool);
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
  const pool =
    typeof source === 'string'
      ? new Pool({ connectionString: source, max })
      : new Pool({ ...source.options, max });
  pool.on('error', () => {});
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}
