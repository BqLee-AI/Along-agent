import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const LEASE = [1095520078, 67];
const MIGRATION_FILE_RE = /^(\d{4})_[a-z0-9_]+\.sql$/;
const BREAKPOINT = '--> statement-breakpoint';

export class DeploymentDatabaseError extends Error {
  constructor(code) {
    super(`Local database: ${code}. Stop writers and consult the lifecycle recovery guide.`);
    this.name = 'DeploymentDatabaseError';
    this.code = code;
  }
}

function fail(code) {
  throw new DeploymentDatabaseError(code);
}

export function hostDatabaseUrl(config) {
  const { user, password, name } = config.database;
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${config.ports.postgres}/${encodeURIComponent(name)}`;
}

function parseConnectionString(input) {
  if (typeof input !== 'string' || !input) fail('connection_input_invalid');
  let url;
  try {
    url = new URL(input);
  } catch {
    fail('connection_input_invalid');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) fail('connection_input_invalid');
  if (!url.hostname || url.search || url.hash) fail('connection_input_invalid');
  let user;
  let password;
  let database;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    fail('connection_input_invalid');
  }
  if (!user || !password || !database || database.includes('/')) fail('connection_input_invalid');
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    user,
    password,
    database,
  };
}

function splitStatements(sql) {
  return sql
    .split(BREAKPOINT)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);
}

async function loadMigrations(directory) {
  const entries = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  if (!entries.length) fail('migrations_missing');
  const migrations = [];
  for (let i = 0; i < entries.length; i++) {
    const filename = entries[i];
    const match = MIGRATION_FILE_RE.exec(filename);
    if (!match) fail('migrations_invalid');
    const version = match[1];
    if (Number(version) !== i) fail('migrations_invalid');
    const content = await readFile(path.join(directory, filename));
    const sha256 = createHash('sha256').update(content).digest('hex');
    const sql = content.toString('utf8');
    migrations.push({ version, filename, sha256, statements: splitStatements(sql) });
  }
  return migrations;
}

export class DeploymentDatabase {
  #connection;
  #migrationsDirectory;
  #migrations;
  #client = null;
  #closed = false;
  #leased = false;

  constructor({
    connectionString,
    migrationsDirectory = path.join(ROOT, 'infra/migrations'),
  } = {}) {
    this.#connection = parseConnectionString(connectionString);
    this.#migrationsDirectory = path.resolve(migrationsDirectory);
    this.#migrations = null;
  }

  get targetVersion() {
    if (!this.#migrations?.length) fail('migrations_not_loaded');
    return this.#migrations.at(-1).version;
  }

  async #loadMigrations() {
    if (!this.#migrations) {
      this.#migrations = await loadMigrations(this.#migrationsDirectory);
    }
    return this.#migrations;
  }

  async connect() {
    if (this.#closed) fail('connection_state_invalid');
    if (this.#client) fail('connection_state_invalid');
    await this.#loadMigrations();
    const client = new pg.Client({
      ...this.#connection,
      ssl: false,
      connectionTimeoutMillis: 5000,
      application_name: 'along-local-database',
      options: '-c search_path=public,pg_catalog',
      replication: 'false',
      client_encoding: 'UTF8',
    });
    client.on('error', () => {
      this.#leased = false;
    });
    try {
      await client.connect();
    } catch {
      await client.end().catch(() => {});
      fail('connection_failed');
    }
    this.#client = client;
  }

  async #query(text, values) {
    if (this.#closed || !this.#client) fail('connection_lost');
    try {
      return await this.#client.query(text, values);
    } catch (error) {
      if (error instanceof DeploymentDatabaseError) throw error;
      throw error;
    }
  }

  async acquireLease() {
    if (this.#closed || !this.#client) fail('connection_lost');
    const result = await this.#query('SELECT pg_try_advisory_lock($1, $2) AS locked', LEASE);
    if (!result.rows[0]?.locked) fail('deployment_busy');
    this.#leased = true;
  }

  async assertLease() {
    if (this.#closed || !this.#client || !this.#leased) fail('deployment_lease_lost');
    let result;
    try {
      result = await this.#query(
        `SELECT EXISTS (
           SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory'
              AND pid = pg_backend_pid()
              AND classid = $1
              AND objid = $2
              AND granted
         ) AS held`,
        LEASE,
      );
    } catch {
      this.#leased = false;
      fail('deployment_lease_lost');
    }
    if (!result.rows[0]?.held) {
      this.#leased = false;
      fail('deployment_lease_lost');
    }
  }

  async assertNoOtherClients() {
    await this.assertLease();
    const result = await this.#query(
      `SELECT EXISTS (
         SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND backend_type = 'client backend'
       ) AS present`,
    );
    if (result.rows[0]?.present) fail('unmanaged_database_clients');
    await this.assertLease();
  }

  async blockingWaitingRuns(runIds) {
    return runIds;
  }

  async classify() {
    await this.assertLease();
    const migrations = await this.#loadMigrations();
    const tablesRes = await this.#query(
      `SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'`,
    );
    if (tablesRes.rows[0].count === 0) {
      return { kind: 'empty', targetVersion: this.targetVersion };
    }

    const ledgerRes = await this.#query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'schema_migrations'
            AND column_name = 'sha256'
       ) AS ready`,
    );
    if (!ledgerRes.rows[0]?.ready) {
      return { kind: 'unknown', reason: 'ledger_missing' };
    }

    const appliedRes = await this.#query(
      `SELECT version, sha256 FROM schema_migrations ORDER BY version ASC`,
    );
    if (appliedRes.rows.length === 0) {
      return { kind: 'unknown', reason: 'ledger_empty' };
    }
    if (appliedRes.rows.length > migrations.length) {
      return { kind: 'unknown', reason: 'version_unknown' };
    }

    for (let i = 0; i < appliedRes.rows.length; i++) {
      const row = appliedRes.rows[i];
      const expected = migrations[i];
      if (row.version !== expected.version) {
        return { kind: 'unknown', reason: 'version_unknown' };
      }
      if (row.sha256 !== expected.sha256) {
        return { kind: 'unknown', reason: 'checksum_mismatch' };
      }
    }

    return {
      kind: 'supported',
      version: appliedRes.rows.at(-1).version,
      targetVersion: this.targetVersion,
    };
  }

  async #applyMigration(migration) {
    await this.assertLease();
    await this.#query('BEGIN');
    try {
      for (const statement of migration.statements) {
        await this.#query(statement);
      }
      await this.#query('INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)', [
        migration.version,
        migration.sha256,
      ]);
      await this.#query('COMMIT');
    } catch (error) {
      await this.#query('ROLLBACK').catch(() => {});
      throw error;
    }
  }

  async initialize() {
    const state = await this.classify();
    if (state.kind !== 'empty') fail('database_not_empty');
    const migrations = await this.#loadMigrations();
    for (const migration of migrations) {
      await this.#applyMigration(migration);
    }
    return this.classify();
  }

  async upgrade() {
    const state = await this.classify();
    if (state.kind !== 'supported') fail('database_unsupported');
    const migrations = await this.#loadMigrations();
    for (const migration of migrations) {
      if (migration.version <= state.version) continue;
      await this.#applyMigration(migration);
    }
    return this.classify();
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    const client = this.#client;
    this.#client = null;
    const hadLease = this.#leased;
    this.#leased = false;
    if (!client) return;
    try {
      if (hadLease) {
        await client.query('SELECT pg_advisory_unlock($1, $2)', LEASE).catch(() => {});
      }
    } finally {
      await client.end().catch(() => {});
    }
  }
}
