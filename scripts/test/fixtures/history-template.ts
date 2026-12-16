import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { deployment } from './deployment-database.js';
import { copyMigrationsThrough } from './migrations.js';

const REPO_MIGRATIONS_DIR = fileURLToPath(new URL('../../../infra/migrations/', import.meta.url));
const TEMPLATE_DB_PREFIX = 'along_hist_tpl_';
const BACKEND_DRAIN_TIMEOUT_MS = 3_000;
const BACKEND_DRAIN_POLL_MS = 25;

export interface MigrationPrefixKey {
  hash: string;
  templateName: string;
  files: string[];
}

export interface MigrationPrefixOptions {
  /** Directory containing the unmodified historical migration prefix SQL files. */
  migrationsDirectory: string;
  /** Expected `DeploymentDatabase.initialize().version` after applying the prefix. */
  expectedVersion: string;
  /** Identifier prefix for the isolated writable database cloned per test. */
  databasePrefix?: string;
  /**
   * Distinguishes equivalent directory contents that represent distinct historical
   * variants (default `'default'`). Included verbatim in the content hash.
   */
  variant?: string;
}

/**
 * Computes a content-addressed template database identity from every sorted `.sql`
 * filename, its exact raw bytes (preserving LF vs CRLF), and the historical variant tag.
 * Never keys templates by migration version number alone.
 */
export async function computeMigrationPrefixKey(
  migrationsDirectory: string,
  variant = 'default',
): Promise<MigrationPrefixKey> {
  const files = (await readdir(migrationsDirectory)).filter((name) => name.endsWith('.sql')).sort();
  if (!files.length) {
    throw new Error(`No .sql migration files found in ${migrationsDirectory}`);
  }
  const hasher = createHash('sha256');
  hasher.update(`variant:${variant.length}:${variant}\0`);
  for (const name of files) {
    const raw = await readFile(join(migrationsDirectory, name));
    hasher.update(`file:${name.length}:${name}\0bytes:${raw.byteLength}\0`);
    hasher.update(raw);
    hasher.update('\0');
  }
  const hash = hasher.digest('hex');
  return {
    hash,
    templateName: `${TEMPLATE_DB_PREFIX}${hash.slice(0, 20)}`,
    files,
  };
}

function databaseUrlFor(baseConnectionString: string, databaseName: string): string {
  const url = new URL(baseConnectionString);
  url.pathname = `/${databaseName}`;
  url.search = '';
  return url.toString();
}

async function waitForZeroConnections(admin: pg.Client, databaseName: string): Promise<void> {
  const deadline = Date.now() + BACKEND_DRAIN_TIMEOUT_MS;
  for (;;) {
    const { rows } = await admin.query<{ active: string }>(
      `SELECT count(*)::text AS active
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [databaseName],
    );
    if (Number(rows[0]?.active ?? '0') === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Staging template database "${databaseName}" still has ${rows[0]?.active} open connection(s) before rename`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, BACKEND_DRAIN_POLL_MS));
  }
}

async function ensureAndCloneFromPrefix(
  connectionString: string,
  options: MigrationPrefixOptions,
): Promise<{ isolatedName: string; isolatedUrl: string; templateName: string }> {
  const { templateName } = await computeMigrationPrefixKey(
    options.migrationsDirectory,
    options.variant ?? 'default',
  );
  const isolatedName = `${options.databasePrefix ?? 'history'}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  let lockAcquired = false;
  try {
    // Serialize creation + cloning per template key across parallel workers so
    // `CREATE DATABASE ... TEMPLATE` never races with staging initialization (PG 55006).
    await admin.query('SELECT pg_advisory_lock(hashtext($1))', [templateName]);
    lockAcquired = true;

    const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      templateName,
    ]);
    if (existing.rowCount === 0) {
      const stagingName = `along_hist_stg_${randomUUID().replaceAll('-', '')}`;
      let stagingCreated = false;
      try {
        await admin.query(`CREATE DATABASE "${stagingName}"`);
        stagingCreated = true;
        const stagingUrl = databaseUrlFor(connectionString, stagingName);
        await deployment(
          stagingUrl,
          async (database) => {
            const initialized = await database.initialize();
            if (initialized.version !== options.expectedVersion) {
              throw new Error(
                `History prefix template expected version ${options.expectedVersion}, got ${initialized.version}`,
              );
            }
          },
          options.migrationsDirectory,
        );
        await waitForZeroConnections(admin, stagingName);
        await admin.query(`ALTER DATABASE "${stagingName}" RENAME TO "${templateName}"`);
        // Seal the prefix template so no test can ever connect to or mutate it directly.
        await admin.query(`ALTER DATABASE "${templateName}" WITH ALLOW_CONNECTIONS false`);
        stagingCreated = false;
      } catch (error) {
        if (stagingCreated) {
          try {
            await admin.query(`DROP DATABASE IF EXISTS "${stagingName}"`);
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              `History template staging failed and cleanup of "${stagingName}" also failed`,
            );
          }
        }
        throw error;
      }
    }

    await admin.query(`CREATE DATABASE "${isolatedName}" TEMPLATE "${templateName}"`);
    return {
      isolatedName,
      isolatedUrl: databaseUrlFor(connectionString, isolatedName),
      templateName,
    };
  } finally {
    try {
      if (lockAcquired) {
        await admin.query('SELECT pg_advisory_unlock(hashtext($1))', [templateName]);
      }
    } finally {
      await admin.end();
    }
  }
}

async function dropIsolatedDatabase(connectionString: string, databaseName: string): Promise<void> {
  const admin = new pg.Client({ connectionString });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }
}

/**
 * Provides an isolated writable PG16 database cloned from a read-only, content-addressed
 * unmodified historical migration prefix template, and drops the cloned database in `finally`.
 *
 * Only use this for unmodified common migration prefixes prior to test-specific mutations
 * or upgrades. Never cache post-upgrade, post-branch, rollback, or read-only restart states,
 * and never use it for tests whose purpose is exercising fresh empty-database `initialize()`.
 */
export async function isolatedFromMigrationPrefix<T>(
  connectionString: string,
  options: MigrationPrefixOptions,
  action: (url: string) => Promise<T>,
): Promise<T> {
  const { isolatedName, isolatedUrl } = await ensureAndCloneFromPrefix(connectionString, options);
  let result!: T;
  let testError: unknown;
  let hasTestError = false;
  try {
    result = await action(isolatedUrl);
  } catch (error) {
    testError = error;
    hasTestError = true;
  }
  let cleanupError: unknown;
  let hasCleanupError = false;
  try {
    await dropIsolatedDatabase(connectionString, isolatedName);
  } catch (error) {
    cleanupError = error;
    hasCleanupError = true;
  }
  if (hasTestError && hasCleanupError) {
    throw new AggregateError(
      [testError, cleanupError],
      `History test failed and cleanup of "${isolatedName}" also failed`,
    );
  }
  if (hasTestError) throw testError;
  if (hasCleanupError) throw cleanupError;
  return result;
}

/**
 * Convenience wrapper that materializes unmodified repository migrations through `version`
 * (or uses `infra/migrations/` directly when `migrationsDirectory` is omitted and `useLatest` is true),
 * clones an isolated writable database from the content-addressed prefix template, and cleans up.
 */
export async function isolatedAtRepoVersion<T>(
  connectionString: string,
  version: string,
  action: (url: string) => Promise<T>,
  options: {
    databasePrefix?: string;
    variant?: string;
    migrationsDirectory?: string;
    useLatestDirectory?: boolean;
  } = {},
): Promise<T> {
  if (options.migrationsDirectory) {
    return isolatedFromMigrationPrefix(
      connectionString,
      {
        migrationsDirectory: options.migrationsDirectory,
        expectedVersion: version,
        databasePrefix: options.databasePrefix,
        variant: options.variant,
      },
      action,
    );
  }
  if (options.useLatestDirectory) {
    return isolatedFromMigrationPrefix(
      connectionString,
      {
        migrationsDirectory: REPO_MIGRATIONS_DIR,
        expectedVersion: version,
        databasePrefix: options.databasePrefix,
        variant: options.variant,
      },
      action,
    );
  }
  const directory = await mkdtemp(join(tmpdir(), `along-prefix-${version}-`));
  try {
    await copyMigrationsThrough(directory, version);
    return await isolatedFromMigrationPrefix(
      connectionString,
      {
        migrationsDirectory: directory,
        expectedVersion: version,
        databasePrefix: options.databasePrefix,
        variant: options.variant,
      },
      action,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
