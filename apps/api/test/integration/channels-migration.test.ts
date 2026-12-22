import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';
import { databaseUrl } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const MIGRATION_0088 = new URL(
  '../../../../infra/migrations/0088_unified_channels.sql',
  import.meta.url,
);
const INIT_ROLES = new URL('../../../../infra/db/init-roles.sql', import.meta.url);

function stripOuterTx(sql: string): string {
  return sql.replace(/^\s*(?:--[^\n]*\n|\s)*BEGIN\s*;/i, '').replace(/COMMIT\s*;\s*$/i, '');
}

maybe('0088 unified channels migration, composite FKs, FORCE RLS and roles (PG16)', () => {
  test('backfills news_wechat_bindings and only unexpired pairings as a non-BYPASSRLS owner without creating inbound authorizations', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0088' });
    const ownerRole = `mig_owner_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    try {
      const alice = randomUUID();
      const bob = randomUUID();
      const activeBinding = randomUUID();
      const revokedBinding = randomUUID();
      const livePairing = randomUUID();
      const expiredPairing = randomUUID();

      await db.pool.query('INSERT INTO users (id, auth_email) VALUES ($1, $2), ($3, $4)', [
        alice,
        `${alice}@ch.test`,
        bob,
        `${bob}@ch.test`,
      ]);
      await db.pool.query(
        `INSERT INTO news_wechat_bindings (id, owner_id, platform_user_id, credential_ciphertext, revoked_at)
         VALUES ($1, $3, 'wx-alice', 'cipher-active', NULL),
                ($2, $4, 'wx-bob', 'cipher-revoked', clock_timestamp())`,
        [activeBinding, revokedBinding, alice, bob],
      );
      await db.pool.query(
        `INSERT INTO news_wechat_pairings (owner_id, id, secret_ciphertext, expires_at)
         VALUES ($1, $2, 'pair-live', clock_timestamp() + interval '5 minutes'),
                ($3, $4, 'pair-expired', clock_timestamp() - interval '1 minute')`,
        [alice, livePairing, bob, expiredPairing],
      );

      // Re-assign ownership to a plain non-BYPASSRLS role to prove FORCE RLS upgrade works.
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `CREATE ROLE ${ownerRole} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOLOGIN`,
        );
        await client.query(`DO $$ BEGIN
          EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO ${ownerRole}', current_schema());
        END $$`);
        await client.query(
          `GRANT REFERENCES ON TABLE users, personal_bots, conversations, agent_runs TO ${ownerRole}`,
        );
        await client.query(`ALTER TABLE schema_migrations OWNER TO ${ownerRole}`);
        await client.query(`ALTER TABLE news_wechat_bindings OWNER TO ${ownerRole}`);
        await client.query(`ALTER TABLE news_wechat_pairings OWNER TO ${ownerRole}`);
        await client.query(`SET LOCAL ROLE ${ownerRole}`);
        await client.query(stripOuterTx(await readFile(MIGRATION_0088, 'utf8')));
        await client.query('RESET ROLE');

        // Confirm FORCE RLS was restored on both legacy tables in this schema.
        const relFlags = await client.query<{ relname: string; relforcerowsecurity: boolean }>(
          `SELECT c.relname, c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = current_schema()
             AND c.relname IN ('news_wechat_bindings', 'news_wechat_pairings')
           ORDER BY c.relname`,
        );
        expect(relFlags.rows).toEqual([
          { relname: 'news_wechat_bindings', relforcerowsecurity: true },
          { relname: 'news_wechat_pairings', relforcerowsecurity: true },
        ]);

        const bindings = await client.query<{
          id: string;
          owner_id: string;
          channel_kind: string;
          platform_user_id: string;
          credential_ciphertext: string;
          status: string;
          revoked_at: Date | null;
        }>(
          'SELECT id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status, revoked_at FROM channel_bindings ORDER BY platform_user_id',
        );
        expect(bindings.rows.map((r) => ({ ...r, revoked_at: Boolean(r.revoked_at) }))).toEqual([
          {
            id: activeBinding,
            owner_id: alice,
            channel_kind: 'wechat_ilink',
            platform_user_id: 'wx-alice',
            credential_ciphertext: 'cipher-active',
            status: 'active',
            revoked_at: false,
          },
          {
            id: revokedBinding,
            owner_id: bob,
            channel_kind: 'wechat_ilink',
            platform_user_id: 'wx-bob',
            credential_ciphertext: 'cipher-revoked',
            status: 'revoked',
            revoked_at: true,
          },
        ]);

        const pairings = await client.query<{
          owner_id: string;
          channel_kind: string;
          id: string;
          secret_ciphertext: string;
        }>('SELECT owner_id, channel_kind, id, secret_ciphertext FROM channel_pairings');
        expect(pairings.rows).toEqual([
          {
            owner_id: alice,
            channel_kind: 'wechat_ilink',
            id: livePairing,
            secret_ciphertext: 'pair-live',
          },
        ]);

        // Legacy one-way bindings must NEVER be silently upgraded to bidirectional inbound.
        const inboundAuth = await client.query(
          'SELECT count(*)::int AS c FROM channel_inbound_authorizations',
        );
        expect(inboundAuth.rows[0].c).toBe(0);

        // Idempotent replay inside the same transaction.
        await client.query(stripOuterTx(await readFile(MIGRATION_0088, 'utf8')));
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } finally {
      await db.close();
    }
  }, 90_000);

  test('enforces composite tenant+channel_kind FKs, active uniqueness, FORCE RLS, and least-privilege roles across init-roles re-runs', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0088' });
    try {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const initRolesSql = await readFile(INIT_ROLES, 'utf8');
        await client.query(initRolesSql);
        await client.query(stripOuterTx(await readFile(MIGRATION_0088, 'utf8')));
        // Re-run init-roles.sql after 0088 to verify least-privilege preservation.
        await client.query(initRolesSql);

        const alice = randomUUID();
        const bob = randomUUID();
        const aliceBinding = randomUUID();
        const bobBinding = randomUUID();
        await client.query('INSERT INTO users (id, auth_email) VALUES ($1, $2), ($3, $4)', [
          alice,
          `${alice}@ch.test`,
          bob,
          `${bob}@ch.test`,
        ]);
        await client.query(
          `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
           VALUES ($1, $3, 'wechat_ilink', 'wx-a', 'c1', 'active'),
                  ($2, $4, 'wechat_ilink', 'wx-b', 'c2', 'active')`,
          [aliceBinding, bobBinding, alice, bob],
        );

        const expectCode = async (sql: string, params: unknown[], code: string) => {
          await client.query('SAVEPOINT chk');
          let err: { code?: string } | undefined;
          try {
            await client.query(sql, params);
          } catch (e) {
            err = e as { code?: string };
          } finally {
            await client.query('ROLLBACK TO SAVEPOINT chk');
          }
          expect(err?.code).toBe(code);
        };

        // Cross-owner and wrong channel_kind composite FK rejections.
        const dlvId = randomUUID();
        await expectCode(
          `INSERT INTO channel_deliveries
             (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
           VALUES ($1::uuid, $2, 'wechat_ilink', $3, 'news', 'ed1', 'news:ed1:wechat_ilink', 'along-dlv-' || $1::text, 'pending', 'hi')`,
          [dlvId, alice, bobBinding],
          '23503',
        );
        await expectCode(
          `INSERT INTO channel_deliveries
             (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
           VALUES ($1::uuid, $2, 'feishu_bot', $3, 'news', 'ed2', 'news:ed2:feishu_bot', 'along-dlv-' || $1::text, 'pending', 'hi')`,
          [randomUUID(), alice, aliceBinding],
          '23503',
        );
        // Active uniqueness: same owner+channel and same channel+platform_user_id.
        await expectCode(
          `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
           VALUES ($1, $2, 'wechat_ilink', 'wx-a2', 'c3', 'active')`,
          [randomUUID(), alice],
          '23505',
        );
        await expectCode(
          `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
           VALUES ($1, $2, 'wechat_ilink', 'wx-a', 'c4', 'active')`,
          [randomUUID(), randomUUID()],
          '23505',
        );
        // Reject invalid source_kind (e.g. 'test' must not enter channel_deliveries).
        await expectCode(
          `INSERT INTO channel_deliveries
             (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
           VALUES ($1::uuid, $2, 'wechat_ilink', $3, 'test', 't1', 'test:t1:wechat_ilink', 'along-dlv-' || $1::text, 'pending', 'hi')`,
          [randomUUID(), alice, aliceBinding],
          '23514',
        );

        // Verify along_app RLS isolation and minimal privileges (no UPDATE/DELETE on channel_deliveries).
        await client.query('SET LOCAL ROLE along_app');
        await client.query("SELECT set_config('app.current_owner_id', $1, true)", [alice]);
        const visible = await client.query<{ id: string }>('SELECT id FROM channel_bindings');
        expect(visible.rows.map((r) => r.id)).toEqual([aliceBinding]);
        const appDlv = randomUUID();
        await client.query(
          `INSERT INTO channel_deliveries
             (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
           VALUES ($1::uuid, $2, 'wechat_ilink', $3, 'news', 'e-app', 'news:e-app:wechat_ilink', 'along-dlv-' || $1::text, 'pending', 'hi')`,
          [appDlv, alice, aliceBinding],
        );
        await expectCode(
          `UPDATE channel_deliveries SET status='skipped' WHERE id=$1`,
          [appDlv],
          '42501',
        );
        await expectCode(`DELETE FROM channel_deliveries WHERE id=$1`, [appDlv], '42501');
        // along_app must still be able to FOR SHARE lock its own active binding.
        await client.query(
          'SELECT id FROM channel_bindings WHERE owner_id=$1 AND id=$2 FOR SHARE',
          [alice, aliceBinding],
        );
        await client.query('RESET ROLE');

        // Verify along_worker minimal privileges: can rotate ciphertext and permit deliveries, cannot delete or revoke bindings.
        await client.query('SET LOCAL ROLE along_worker');
        await client.query(
          `UPDATE channel_bindings SET credential_ciphertext='c1-rot' WHERE id=$1`,
          [aliceBinding],
        );
        await expectCode(
          `UPDATE channel_bindings SET revoked_at=clock_timestamp() WHERE id=$1`,
          [aliceBinding],
          '42501',
        );
        await expectCode(`DELETE FROM channel_deliveries WHERE id=$1`, [appDlv], '42501');
        await client.query(
          `UPDATE channel_deliveries SET status='sending', permitted_at=clock_timestamp() WHERE id=$1`,
          [appDlv],
        );
        await client.query('RESET ROLE');

        // Confirm 0084–0087 narrow privileges survived init-roles.sql re-run.
        const mcpWorkerDel = await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('along_worker', 'mcp_servers', 'DELETE') AS ok`,
        );
        expect(mcpWorkerDel.rows[0].ok).toBe(false);
        const rrWorkerDel = await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('along_worker', 'recurring_reminder_series', 'DELETE') AS ok`,
        );
        expect(rrWorkerDel.rows[0].ok).toBe(false);

        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } finally {
      await db.close();
    }
  }, 90_000);
});
