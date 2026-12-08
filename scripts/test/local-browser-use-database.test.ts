import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { deployment, sql } from './fixtures/deployment-database.js';
import { copyMigrationsThrough } from './fixtures/migrations.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;

databaseTests('0059 browser use storage against isolated PostgreSQL 16', () => {
  it('converges from 0058 without backfill and rejects a weakened start permit index', async () => {
    const admin = new pg.Client({ connectionString });
    const directory = await mkdtemp(join(tmpdir(), 'browser-use-0058-'));
    const name = `browser_use_${randomUUID().replaceAll('-', '')}`;
    try {
      await admin.connect();
      await copyMigrationsThrough(directory, '0058');
      await admin.query(`CREATE DATABASE "${name}"`);
      const url = new URL(connectionString!);
      url.pathname = `/${name}`;
      url.search = '';
      try {
        await deployment(
          url.toString(),
          async (db) => expect((await db.initialize()).version).toBe('0058'),
          directory,
        );
        await deployment(url.toString(), async (db) => {
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0059');
          expect((await db.initialize()).version).toBe('0059');
        });
        await sql(url.toString(), async (client) => {
          const { rows } = await client.query(`SELECT
            (SELECT count(*) FROM browser_use_actions)::int AS actions,
            (SELECT count(*) FROM browser_use_approvals)::int AS approvals,
            (SELECT count(*) FROM browser_use_artifacts)::int AS artifacts`);
          expect(rows).toEqual([{ actions: 0, approvals: 0, artifacts: 0 }]);
          await client.query(`DROP INDEX browser_use_one_start;
            CREATE INDEX browser_use_one_start ON browser_use_actions (run_id) WHERE starts_session`);
        });
        await deployment(url.toString(), async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0059',
            reason: 'baseline_additional_indexes_mismatch',
          });
        });
      } finally {
        await admin.query(`DROP DATABASE "${name}"`);
      }
    } finally {
      await admin.end();
      await rm(directory, { force: true, recursive: true });
    }
  }, 30_000);
});
