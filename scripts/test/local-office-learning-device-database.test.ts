import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployment, sql } from './fixtures/deployment-database.js';
import {
  computeMigrationPrefixKey,
  isolatedAtRepoVersion,
  isolatedFromMigrationPrefix,
} from './fixtures/history-template.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;

databaseTests('office learning device attempts against isolated PostgreSQL 16', () => {
  it('upgrades 0064 without replacing web OAuth and bounds attempts by grant and session', async () => {
    const owner = randomUUID();
    const firstSession = randomUUID();
    const secondSession = randomUUID();
    const documentAttempt = randomUUID();
    const calendarAttempt = randomUUID();
    const webOAuth = `SELECT * FROM office_learning_oauth WHERE owner_id=$1`;

    await isolatedAtRepoVersion(
      connectionString!,
      '0064',
      async (url) => {
        const before = await sql(url, async (client) => {
          await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
            owner,
            `${owner}@local.invalid`,
          ]);
          await client.query(
            `INSERT INTO sessions(id,user_id,token_hash,expires_at)
             VALUES($2,$1,'first-session-hash',now()+interval '1 hour'),
                   ($3,$1,'second-session-hash',now()+interval '1 hour')`,
            [owner, firstSession, secondSession],
          );
          await client.query(
            `INSERT INTO office_learning_grants(owner_id,purpose) VALUES($1,'documents'),($1,'calendar')`,
            [owner],
          );
          await client.query(
            `INSERT INTO office_learning_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,expires_at)
             SELECT owner_id,purpose,$2,revision,'web-state-hash','web-verifier',now()+interval '1 hour'
             FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'`,
            [owner, firstSession],
          );
          return (await client.query(webOAuth, [owner])).rows;
        });
        await deployment(url, async (db) => {
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0090');
        });
        await deployment(url, async (db) => expect((await db.initialize()).version).toBe('0090'));
        await sql(url, async (client) => {
          expect((await client.query(webOAuth, [owner])).rows).toEqual(before);
          expect(
            (await client.query('SELECT attempt_id FROM office_learning_device_attempts')).rows,
          ).toEqual([]);
          const insert = (purpose: string, attempt: string, session: string, interval = 5) =>
            client.query(
              `INSERT INTO office_learning_device_attempts
               (owner_id,purpose,attempt_id,session_id,grant_revision,device_ciphertext,expires_at,next_poll_at,interval_seconds)
               VALUES($1,$2,$3,$4,gen_random_uuid(),'test-ciphertext',now()+interval '10 minutes',now(),$5)`,
              [owner, purpose, attempt, session, interval],
            );
          await insert('documents', documentAttempt, firstSession);
          await expect(insert('documents', randomUUID(), secondSession)).rejects.toMatchObject({
            code: '23505',
          });
          await expect(insert('calendar', documentAttempt, secondSession)).rejects.toMatchObject({
            code: '23505',
          });
          await expect(insert('calendar', calendarAttempt, secondSession, 0)).rejects.toMatchObject(
            {
              code: '23514',
            },
          );
          await expect(insert('calendar', calendarAttempt, randomUUID())).rejects.toMatchObject({
            code: '23503',
          });
          await expect(insert('other', randomUUID(), secondSession)).rejects.toMatchObject({
            code: '23503',
          });
          await insert('calendar', calendarAttempt, secondSession);

          const attempts =
            'SELECT attempt_id FROM office_learning_device_attempts ORDER BY attempt_id';
          await client.query('DELETE FROM sessions WHERE id=$1', [secondSession]);
          expect((await client.query(attempts)).rows).toEqual([{ attempt_id: documentAttempt }]);
          await client.query(
            "DELETE FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'",
            [owner],
          );
          expect((await client.query(attempts)).rows).toEqual([]);

          await client.query(`ALTER TABLE office_learning_device_attempts
            DROP CONSTRAINT office_learning_device_attempts_interval_seconds_check,
            ADD CONSTRAINT office_learning_device_attempts_interval_seconds_check CHECK (interval_seconds >= 0)`);
        });
        await deployment(url, async (db) =>
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0090',
            reason: 'baseline_additional_constraints_mismatch',
          }),
        );
      },
      { databasePrefix: 'office_learning_device' },
    );
  }, 90_000);

  it('refuses to reuse a residual unsealed PG16 template database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'unsealed-template-'));
    const variant = `unsealed-probe-${randomUUID()}`;
    let templateName = '';
    try {
      await writeFile(join(dir, '0001_probe.sql'), 'CREATE TABLE probe_only(id int);\n');
      templateName = (await computeMigrationPrefixKey(dir, variant)).templateName;
      await sql(connectionString!, (admin) => admin.query(`CREATE DATABASE "${templateName}"`));
      await expect(
        isolatedFromMigrationPrefix(
          connectionString!,
          { migrationsDirectory: dir, expectedVersion: '0001', variant },
          async () => {},
        ),
      ).rejects.toThrow('Refusing to reuse unsealed history template database');
    } finally {
      if (templateName) {
        await sql(connectionString!, (admin) =>
          admin.query(`DROP DATABASE IF EXISTS "${templateName}"`),
        );
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
