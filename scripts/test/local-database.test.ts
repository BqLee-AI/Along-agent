import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import {
  DeploymentDatabase,
  DeploymentDatabaseError,
  hostDatabaseUrl,
} from '../local/database.mjs';

const connectionString = 'postgresql://fixture:fixture-password@127.0.0.1:5432/fixture_database';
const adminUrl = process.env.DATABASE_URL;
const maybeDb = adminUrl ? describe : describe.skip;

async function withTempDatabase(run: (dbUrl: string) => Promise<void>): Promise<void> {
  const dbName = `along_local_db_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    await run(url.toString());
  } finally {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await admin.end();
  }
}

describe('local database explicit connection boundary', () => {
  it('encodes each private identity component without changing loopback routing', () => {
    const config = {
      ports: { postgres: 15432 },
      database: { user: '用 户@:/', password: 'secret@/#?%:值', name: '库 名/@?#' },
    };
    const url = new URL(hostDatabaseUrl(config));
    expect(url.hostname).toBe('127.0.0.1');
    expect(url.port).toBe('15432');
    expect(decodeURIComponent(url.username)).toBe(config.database.user);
    expect(decodeURIComponent(url.password)).toBe(config.database.password);
    expect(decodeURIComponent(url.pathname.slice(1))).toBe(config.database.name);
    expect(url.search).toBe('');
    expect(url.hash).toBe('');
  });

  it.each([
    '',
    'postgresql:///fixture',
    'postgresql://127.0.0.1/fixture',
    'postgresql://fixture@127.0.0.1/fixture',
    'postgresql://fixture:secret@127.0.0.1/',
    'https://fixture:secret@127.0.0.1/fixture',
    'postgresql://fixture:secret@127.0.0.1/fixture?options=-csearch_path=other',
    'postgresql://fixture:secret@127.0.0.1/fixture#private',
    'postgresql://fixture:%ZZ@127.0.0.1/fixture',
  ])('rejects incomplete or option-bearing connection input without leaking it', (value) => {
    let thrown: unknown;
    try {
      new DeploymentDatabase({ connectionString: value });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DeploymentDatabaseError);
    expect((thrown as DeploymentDatabaseError).code).toBe('connection_input_invalid');
    expect((thrown as Error).message).not.toContain('secret');
    expect((thrown as Error).message).not.toContain('postgresql:');
    expect((thrown as Error).message).not.toContain('%ZZ');
  });

  it('does not grant a deployment permit before connecting or after close', async () => {
    const database = new DeploymentDatabase({ connectionString });
    await expect(database.assertLease()).rejects.toMatchObject({ code: 'deployment_lease_lost' });
    await expect(database.classify()).rejects.toMatchObject({ code: 'deployment_lease_lost' });
    await expect(database.acquireLease()).rejects.toMatchObject({ code: 'connection_lost' });
    await database.close();
    await expect(database.assertLease()).rejects.toMatchObject({ code: 'deployment_lease_lost' });
    await expect(database.connect()).rejects.toMatchObject({ code: 'connection_state_invalid' });
  });
});

maybeDb('local database PG16 migration lifecycle', () => {
  it('supports empty -> initialize -> idempotent re-run -> forward upgrade -> rollback -> tamper refusal -> lease exclusion', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'along-mig-lifecycle-'));
    try {
      writeFileSync(
        path.join(dir, '0000_baseline.sql'),
        [
          'CREATE TABLE schema_migrations (version text PRIMARY KEY, sha256 text, applied_at timestamptz NOT NULL DEFAULT now());',
          'CREATE TABLE sample_items (id integer PRIMARY KEY, label text NOT NULL);',
        ].join('\n--> statement-breakpoint\n'),
        'utf8',
      );
      await withTempDatabase(async (dbUrl) => {
        // 1. empty -> initialize
        const db = new DeploymentDatabase({ connectionString: dbUrl, migrationsDirectory: dir });
        try {
          await db.connect();
          await db.acquireLease();
          expect(await db.classify()).toEqual({ kind: 'empty', targetVersion: '0000' });
          expect(await db.initialize()).toEqual({
            kind: 'supported',
            version: '0000',
            targetVersion: '0000',
          });

          // 2. lease exclusion
          const competitor = new DeploymentDatabase({
            connectionString: dbUrl,
            migrationsDirectory: dir,
          });
          try {
            await competitor.connect();
            await expect(competitor.acquireLease()).rejects.toMatchObject({
              code: 'deployment_busy',
            });
          } finally {
            await competitor.close();
          }

          // 3. idempotent upgrade when already at target
          expect(await db.upgrade()).toEqual({
            kind: 'supported',
            version: '0000',
            targetVersion: '0000',
          });
        } finally {
          await db.close();
        }

        // 4. forward upgrade (0000 -> 0001)
        writeFileSync(
          path.join(dir, '0001_add_note.sql'),
          [
            'ALTER TABLE sample_items ADD COLUMN note text;',
            "INSERT INTO sample_items (id, label, note) VALUES (1, 'ok', 'v1');",
          ].join('\n--> statement-breakpoint\n'),
          'utf8',
        );
        const db2 = new DeploymentDatabase({ connectionString: dbUrl, migrationsDirectory: dir });
        try {
          await db2.connect();
          await db2.acquireLease();
          expect(await db2.classify()).toEqual({
            kind: 'supported',
            version: '0000',
            targetVersion: '0001',
          });
          expect(await db2.upgrade()).toEqual({
            kind: 'supported',
            version: '0001',
            targetVersion: '0001',
          });
        } finally {
          await db2.close();
        }

        // 5. DDL error rollback leaves 0001 intact with no partial table
        writeFileSync(
          path.join(dir, '0002_broken.sql'),
          [
            'CREATE TABLE should_rollback (id integer PRIMARY KEY);',
            'ALTER TABLE sample_items ADD COLUMN missing_ref integer REFERENCES nonexistent(id);',
          ].join('\n--> statement-breakpoint\n'),
          'utf8',
        );
        const db3 = new DeploymentDatabase({ connectionString: dbUrl, migrationsDirectory: dir });
        try {
          await db3.connect();
          await db3.acquireLease();
          await expect(db3.upgrade()).rejects.toThrow();
          expect(await db3.classify()).toEqual({
            kind: 'supported',
            version: '0001',
            targetVersion: '0002',
          });
        } finally {
          await db3.close();
        }

        const check = new pg.Client({ connectionString: dbUrl });
        await check.connect();
        try {
          const exists = await check.query<{ reg: string | null }>(
            "SELECT to_regclass('should_rollback') AS reg",
          );
          expect(exists.rows[0]?.reg).toBeNull();

          // 6. tampered checksum refusal
          await check.query(
            "UPDATE schema_migrations SET sha256 = 'deadbeef' WHERE version = '0001'",
          );
        } finally {
          await check.end();
        }

        const db4 = new DeploymentDatabase({ connectionString: dbUrl, migrationsDirectory: dir });
        try {
          await db4.connect();
          await db4.acquireLease();
          expect(await db4.classify()).toEqual({ kind: 'unknown', reason: 'checksum_mismatch' });
          await expect(db4.upgrade()).rejects.toMatchObject({ code: 'database_unsupported' });
        } finally {
          await db4.close();
        }

        // 7. forged / unknown version refusal (restore 0001 checksum first)
        const forge = new pg.Client({ connectionString: dbUrl });
        await forge.connect();
        try {
          await forge.query(
            "INSERT INTO schema_migrations (version, sha256) VALUES ('9999', 'forged')",
          );
          // Delete broken 0002 mismatch by deleting tampered 0001 and inserting fake 9999 at head
          await forge.query("DELETE FROM schema_migrations WHERE version = '0001'");
        } finally {
          await forge.end();
        }
        const db5 = new DeploymentDatabase({ connectionString: dbUrl, migrationsDirectory: dir });
        try {
          await db5.connect();
          await db5.acquireLease();
          expect(await db5.classify()).toEqual({ kind: 'unknown', reason: 'version_unknown' });
        } finally {
          await db5.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
