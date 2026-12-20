import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  withOwnerRead,
  withOwnerTransaction,
  withSystemTransaction,
  withTransaction,
} from '../../src/db/transaction.js';
import {
  ownerReadySql,
  recordOwnerBackoffFailure,
} from '../../src/platform/scheduling/fairness.js';
import {
  listOwnerSecurityAuditEvents,
  recordSecurityAuditEvent,
} from '../../src/platform/audit/security-audit.js';
import {
  claimBrowserAction,
  requireOwnerRunCapacity,
  resolveOwnerRunLimit,
} from '../../src/features/conversations/public.js';
import { createRlsTestDatabase } from '../helpers/pg.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';

const databaseUrl = process.env.DATABASE_URL;
const maybe = databaseUrl ? describe : describe.skip;
const budgetDay = '2026-01-01';

interface Tenant {
  ownerId: string;
  conversationId: string;
  providerId: string;
  modelId: string;
  tokenHash: string;
}

async function seedTenant(pool: Pool, label: string): Promise<Tenant> {
  const ownerId = randomUUID();
  const conversationId = randomUUID();
  const providerId = randomUUID();
  const versionId = randomUUID();
  const tokenHash = randomUUID().replaceAll('-', '').repeat(2);
  const modelId = `model-${label}`;
  await withTransaction(pool, async (client) => {
    await client.query('INSERT INTO users (id, auth_email) VALUES ($1, $2)', [
      ownerId,
      `${ownerId}@rls.test`,
    ]);
    await createFixtureConversation(client, ownerId, { id: conversationId, title: label });
    // The provider's foreign key to its current version is deferred until COMMIT.
    await client.query(
      'INSERT INTO model_providers (id, owner_id, name, current_version_id) VALUES ($1, $2, $3, $4)',
      [providerId, ownerId, label, versionId],
    );
    await client.query(
      'INSERT INTO model_provider_versions (id, owner_id, provider_id) VALUES ($1, $2, $3)',
      [versionId, ownerId, providerId],
    );
    await client.query(
      'INSERT INTO model_provider_models (provider_id, model_id) VALUES ($1, $2)',
      [providerId, modelId],
    );
    await client.query(
      'INSERT INTO search_budget_reservations (invocation_id, owner_id, budget_day, baidu_reserved) VALUES ($1, $2, $3, true)',
      [randomUUID(), ownerId, budgetDay],
    );
    await client.query(
      'INSERT INTO browser_extension_tokens (owner_id, name, token_hash, token_prefix) VALUES ($1, $2, $3, $4)',
      [ownerId, label, tokenHash, tokenHash.slice(0, 8)],
    );
  });
  return { ownerId, conversationId, providerId, modelId, tokenHash };
}

async function expectVisible(db: Pool | PoolClient, tenant?: Tenant): Promise<void> {
  // Deliberately unqualified by owner_id: the database, not the caller, must filter.
  const conversations = await db.query('SELECT id, owner_id FROM conversations');
  const models = await db.query('SELECT provider_id, model_id FROM model_provider_models');
  expect(conversations.rows).toEqual(
    tenant ? [{ id: tenant.conversationId, owner_id: tenant.ownerId }] : [],
  );
  expect(models.rows).toEqual(
    tenant ? [{ provider_id: tenant.providerId, model_id: tenant.modelId }] : [],
  );
}

async function expectMigrationCoverage(pool: Pool, schema: string): Promise<void> {
  const { rows: tables } = await pool.query<{
    name: string;
    enabled: boolean;
    forced: boolean;
    has_policy: boolean;
  }>(
    `
    SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
           CASE WHEN c.relname = 'security_audit_events' THEN
             (SELECT count(*) = 2 AND bool_or(p.polcmd = 'r' AND p.polqual IS NOT NULL)
                     AND bool_or(p.polcmd = 'a' AND p.polwithcheck IS NOT NULL)
                FROM pg_policy p WHERE p.polrelid = c.oid)
           ELSE EXISTS (SELECT FROM pg_policy p WHERE p.polrelid = c.oid AND p.polcmd = '*'
                   AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL) END AS has_policy
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
     ORDER BY c.relname
  `,
    [schema],
  );
  const exempt = [
    'auth_accounts',
    'billing_webhook_events',
    'identity_account_admissions',
    'identity_action_keys',
    'identity_challenges',
    'identity_contacts',
    'identity_invitations',
    'identity_mail_deliveries',
    'identity_rate_limits',
    'installation_admin',
    'prompt_versions',
    'schema_migrations',
    'search_budget_settings',
    'sessions',
    'users',
  ].sort();
  expect(
    tables
      .filter((table) => !table.enabled)
      .map((table) => table.name)
      .sort(),
  ).toEqual(exempt);
  expect(tables.filter((table) => table.enabled && (!table.forced || !table.has_policy))).toEqual(
    [],
  );

  // A valid non-partial index with the ownership-bearing link as its leading
  // column can satisfy the policy lookup; don't freeze incidental index names.
  const { rows: indexes } = await pool.query<{ table_name: string; column_name: string }>(
    `
    SELECT c.relname AS table_name, a.attname AS column_name
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
     WHERE n.nspname = $1 AND i.indisvalid AND i.indisready AND i.indpred IS NULL
  `,
    [schema],
  );
  const leadingColumns = new Set(
    indexes.map((index) => `${index.table_name}.${index.column_name}`),
  );
  for (const link of [
    'compact_freeze_sources.message_id',
    'compact_summary_sources.message_id',
    'agent_followup_results.read_invocation_id',
    'browser_use_actions.run_id',
    'browser_use_approvals.checkpoint_id',
  ]) {
    expect(leadingColumns.has(link)).toBe(true);
  }
}

async function expectCheckoutIsolation(pool: Pool, alice: string, bob: string): Promise<void> {
  const reserve = (client: PoolClient, owner: string, interval = 'monthly') =>
    client.query(
      `INSERT INTO billing_checkout_sessions(id, owner_id, provider, interval,
          idempotency_key, status, expires_at)
       VALUES (gen_random_uuid(), $1, 'stripe', $2, gen_random_uuid()::text, 'pending', now() + interval '1 hour')`,
      [owner, interval],
    );
  const billingWrite = (owner: string, action: (client: PoolClient) => Promise<unknown>) =>
    withOwnerTransaction(pool, owner, async (client) => {
      await client.query("SELECT set_config('app.billing_write', 'on', true)");
      await action(client);
    });

  await expect(
    withOwnerTransaction(pool, alice, (client) => reserve(client, alice)),
  ).rejects.toMatchObject({ code: '42501' });
  await billingWrite(alice, (client) => reserve(client, alice));
  await billingWrite(bob, (client) => reserve(client, bob));
  expect((await pool.query('SELECT owner_id FROM billing_checkout_sessions')).rows).toEqual([]);
  for (const owner of [alice, bob]) {
    await withOwnerRead(pool, owner, async (client) => {
      expect((await client.query('SELECT owner_id FROM billing_checkout_sessions')).rows).toEqual([
        { owner_id: owner },
      ]);
    });
  }
  // The trusted write purpose must not leak to the next pooled transaction.
  await withOwnerTransaction(pool, alice, async (client) => {
    expect(
      (await client.query("UPDATE billing_checkout_sessions SET status = 'completed'")).rowCount,
    ).toBe(0);
  });
  await expect(billingWrite(alice, (client) => reserve(client, bob))).rejects.toMatchObject({
    code: '42501',
  });
  await expect(
    billingWrite(alice, (client) => reserve(client, alice, 'yearly')),
  ).rejects.toMatchObject({ code: '23505' });
  await billingWrite(alice, async (client) => {
    expect(
      (
        await client.query(
          "UPDATE billing_checkout_sessions SET status = 'completed' WHERE owner_id = $1",
          [bob],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (await client.query("UPDATE billing_checkout_sessions SET status = 'expired'")).rowCount,
    ).toBe(1);
    // Closing a pending reservation releases only that account's provider slot.
    await reserve(client, alice, 'yearly');
  });
  await expect(
    billingWrite(alice, (client) =>
      client.query('UPDATE billing_checkout_sessions SET owner_id = $1', [bob]),
    ),
  ).rejects.toMatchObject({ code: '42501' });
  await withOwnerRead(pool, bob, async (client) => {
    expect((await client.query('SELECT status FROM billing_checkout_sessions')).rows).toEqual([
      { status: 'pending' },
    ]);
  });
}

maybe('PostgreSQL tenant row-level security', () => {
  it('enforces migrated policies and clears transaction-local owner context on pooled reuse', async () => {
    if (!databaseUrl) throw new Error('DATABASE_URL required');
    const { appPool, appRole, pool, schema, close } = await createRlsTestDatabase(databaseUrl);
    try {
      await expectMigrationCoverage(pool, schema);
      const a = await seedTenant(pool, 'A');
      const b = await seedTenant(pool, 'B');
      const {
        rows: [identity],
      } = await appPool.query(`
        SELECT current_user AS role, rolsuper, rolbypassrls, pg_backend_pid() AS pid,
               current_setting('app.current_owner_id', true) AS owner
          FROM pg_roles WHERE rolname = current_user
      `);
      expect(identity).toMatchObject({
        role: appRole,
        rolsuper: false,
        rolbypassrls: false,
        owner: null,
      });
      const pid = identity.pid;
      await expectCheckoutIsolation(appPool, a.ownerId, b.ownerId);
      const binding = {
        ownerId: a.ownerId,
        conversationId: a.conversationId,
        runId: randomUUID(),
        invocationId: randomUUID(),
      };
      await withOwnerTransaction(appPool, a.ownerId, async (client) => {
        await client.query(
          `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens)
           VALUES ($1,$2,$3,'rls','chat',1,100)`,
          [binding.runId, binding.ownerId, binding.conversationId],
        );
        await client.query(
          `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,
             call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
           VALUES ($1,$2,$3,$4,'browser',gen_random_uuid(),'rls','browser_use',repeat('0',64),2,'non_transactional','{}')`,
          [binding.invocationId, binding.ownerId, binding.conversationId, binding.runId],
        );
      });
      await withOwnerTransaction(appPool, b.ownerId, async (client) => {
        expect(await claimBrowserAction(client, binding, true)).toBe('unknown');
      });
      await withOwnerTransaction(appPool, a.ownerId, async (client) => {
        expect(await claimBrowserAction(client, binding, true)).toBe('claimed');
      });
      expect((await appPool.query('SELECT * FROM browser_use_actions')).rows).toEqual([]);
      // Roll back the extra conversations so the subsequent visibility checks
      // still have exactly one conversation per owner.
      await expect(
        withOwnerTransaction(appPool, a.ownerId, async (client) => {
          for (let i = 1; i < resolveOwnerRunLimit(); i++) {
            const conversationId = await createFixtureConversation(client, a.ownerId);
            await client.query(
              `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens)
               VALUES (gen_random_uuid(),$1,$2,'rls','chat',1,100)`,
              [a.ownerId, conversationId],
            );
          }
          await requireOwnerRunCapacity(client, a.ownerId);
        }),
      ).rejects.toMatchObject({
        errorCode: 'BUDGET_EXCEEDED',
        details: { reason: 'OWNER_CONCURRENT_RUN_LIMIT' },
      });
      await withOwnerTransaction(appPool, a.ownerId, (client) =>
        recordOwnerBackoffFailure(client, a.ownerId, 'memory-learning', 'HTTP_429'),
      );
      expect((await appPool.query('SELECT owner_id FROM worker_owner_backoffs')).rows).toEqual([]);
      for (const tenant of [a, b]) {
        const { rows } = await withOwnerRead(appPool, tenant.ownerId, (client) =>
          client.query(`SELECT ${ownerReadySql('$1::uuid', 'memory-learning')} AS ready`, [
            a.ownerId,
          ]),
        );
        expect(rows).toEqual([{ ready: tenant !== a }]);
      }
      await expect(
        withOwnerTransaction(appPool, b.ownerId, (client) =>
          recordOwnerBackoffFailure(client, a.ownerId, 'office-learning', 'HTTP_503'),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      await recordSecurityAuditEvent(appPool, {
        eventType: 'auth.sign_in',
        outcome: 'failed',
        ownerId: null,
      });
      await recordSecurityAuditEvent(appPool, {
        eventType: 'auth.sign_in',
        outcome: 'succeeded',
        ownerId: a.ownerId,
      });
      expect((await appPool.query('SELECT id FROM security_audit_events')).rows).toEqual([]);
      expect((await listOwnerSecurityAuditEvents(appPool, a.ownerId)).items).toMatchObject([
        { event_type: 'auth.sign_in', outcome: 'succeeded' },
      ]);
      expect((await listOwnerSecurityAuditEvents(appPool, b.ownerId)).items).toEqual([]);
      await expect(
        // pool.query discards the connection on SQL errors; roll back on the
        // borrowed client so the reuse assertion below still tests the same PID.
        withSystemTransaction(appPool, (client) =>
          client.query(
            `INSERT INTO security_audit_events(id,owner_id,event_type,outcome)
             VALUES (gen_random_uuid(),$1,'auth.sign_in','succeeded')`,
            [b.ownerId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      // Auth and installation configuration must remain accessible before authentication.
      const { rows: users } = await appPool.query('SELECT id FROM users ORDER BY id');
      expect(users.map((user) => user.id).sort()).toEqual([a.ownerId, b.ownerId].sort());
      expect((await appPool.query('SELECT singleton FROM search_budget_settings')).rows).toEqual([
        { singleton: true },
      ]);
      await expectVisible(appPool);
      const insertReservation = (client: PoolClient, owner: string) =>
        client.query(
          'INSERT INTO search_budget_reservations (invocation_id, owner_id, budget_day, baidu_reserved) VALUES ($1,$2,$3,true)',
          [randomUUID(), owner, budgetDay],
        );
      await expect(
        withSystemTransaction(appPool, (client) => insertReservation(client, a.ownerId)),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        withSystemTransaction(appPool, async (client) => {
          await client.query("SELECT set_config('app.current_owner_id', '', true)");
          await expectVisible(client);
          await client.query(
            'INSERT INTO model_provider_models (provider_id, model_id) VALUES ($1, $2)',
            [a.providerId, 'empty-context'],
          );
        }),
      ).rejects.toMatchObject({ code: '42501' });

      const overrideId = randomUUID();
      await pool.query('INSERT INTO installation_admin(user_id) VALUES ($1)', [a.ownerId]);
      await pool.query(
        `INSERT INTO account_entitlement_overrides(id,owner_id,reason) VALUES ($1,$2,'test')`,
        [overrideId, b.ownerId],
      );
      const lookup = 'SELECT resolve_entitlement_override_owner($1) AS owner_id';
      expect((await appPool.query(lookup, [overrideId])).rows).toEqual([{ owner_id: null }]);
      for (const tenant of [a, b]) {
        await withOwnerTransaction(appPool, tenant.ownerId, async (client) => {
          expect((await client.query(lookup, [overrideId])).rows).toEqual([
            { owner_id: tenant === a ? b.ownerId : null },
          ]);
          // Neither admin identity alone nor owning the row confers write access.
          expect(
            (
              await client.query(
                'UPDATE account_entitlement_overrides SET revoked_at=now() WHERE id=$1',
                [overrideId],
              )
            ).rowCount,
          ).toBe(0);
        });
      }
      // The narrow pre-auth/application-wide functions may access just what they
      // promise despite forced RLS, without exposing tenant reservation/token rows.
      expect(
        (await appPool.query('SELECT installation_search_usage($1::date) AS total', [budgetDay]))
          .rows,
      ).toEqual([{ total: 2 }]);
      expect((await appPool.query('SELECT owner_id FROM search_budget_reservations')).rows).toEqual(
        [],
      );
      expect((await appPool.query('SELECT owner_id FROM browser_extension_tokens')).rows).toEqual(
        [],
      );
      expect(
        (await appPool.query('SELECT resolve_extension_token_owner($1) AS owner', [b.tokenHash]))
          .rows,
      ).toEqual([{ owner: b.ownerId }]);
      expect(
        (await appPool.query('SELECT resolve_extension_token_owner($1) AS owner', ['0'.repeat(64)]))
          .rows,
      ).toEqual([{ owner: null }]);
      expect((await appPool.query('SELECT has_orphan_history() AS orphan')).rows).toEqual([
        { orphan: false },
      ]);

      for (const owner of [a, b]) {
        await withOwnerRead(appPool, owner.ownerId, async (client) => {
          await expectVisible(client, owner);
          expect(
            (await client.query('SELECT owner_id FROM search_budget_reservations')).rows,
          ).toEqual([{ owner_id: owner.ownerId }]);
          expect(
            (await client.query('SELECT installation_search_usage($1::date) AS total', [budgetDay]))
              .rows,
          ).toEqual([{ total: 2 }]);
        });
        await expectVisible(appPool);
      }

      await withOwnerTransaction(appPool, a.ownerId, async (client) => {
        const ownConversation = await createFixtureConversation(client, a.ownerId);
        expect(
          (await client.query('DELETE FROM conversations WHERE id = $1', [ownConversation]))
            .rowCount,
        ).toBe(1);
        expect(
          (
            await client.query('UPDATE conversations SET title = $1 WHERE id = $2', [
              'changed',
              a.conversationId,
            ])
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await client.query('UPDATE conversations SET title = $1 WHERE id = $2', [
              'changed',
              b.conversationId,
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (await client.query('DELETE FROM conversations WHERE id = $1', [b.conversationId]))
            .rowCount,
        ).toBe(0);
        expect(
          (
            await client.query('DELETE FROM model_provider_models WHERE provider_id = $1', [
              b.providerId,
            ])
          ).rowCount,
        ).toBe(0);
        await client.query(
          'INSERT INTO model_provider_models (provider_id, model_id) VALUES ($1, $2)',
          [a.providerId, 'new-model'],
        );
        expect(
          (
            await client.query(
              'DELETE FROM model_provider_models WHERE provider_id = $1 AND model_id = $2',
              [a.providerId, 'new-model'],
            )
          ).rowCount,
        ).toBe(1);
      });

      // USING excludes the other tenant's existing rows; WITH CHECK also blocks
      // creating or transferring rows to a tenant not visible to this context.
      await expect(
        withOwnerTransaction(appPool, a.ownerId, async (client) => {
          // Conversations also have an immutability trigger. Use a mutable owner
          // column here to prove it is WITH CHECK that rejects the transfer.
          await client.query('UPDATE search_budget_reservations SET owner_id = $1', [b.ownerId]);
        }),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        withOwnerTransaction(appPool, a.ownerId, async (client) => {
          await client.query(
            'INSERT INTO model_provider_models (provider_id, model_id) VALUES ($1, $2)',
            [b.providerId, 'cross-owner'],
          );
        }),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        withOwnerTransaction(appPool, a.ownerId, async (client) => {
          await client.query(
            'UPDATE model_provider_models SET provider_id = $1 WHERE provider_id = $2',
            [b.providerId, a.providerId],
          );
        }),
      ).rejects.toMatchObject({ code: '42501' });

      // Force a server-side transaction failure after a legitimate write. With
      // max=1, the next owner must reuse the clean connection, not a stale GUC.
      await expect(
        withOwnerTransaction(appPool, a.ownerId, async (client) => {
          await client.query('UPDATE conversations SET title = $1 WHERE id = $2', [
            'rolled-back',
            a.conversationId,
          ]);
          await insertReservation(client, b.ownerId);
        }),
      ).rejects.toMatchObject({ code: '42501' });
      expect(
        (
          await appPool.query(`
        SELECT pg_backend_pid() AS pid, nullif(current_setting('app.current_owner_id', true), '') AS owner
      `)
        ).rows,
      ).toEqual([{ pid, owner: null }]);
      await expectVisible(appPool);
      await withOwnerRead(appPool, b.ownerId, async (client) => {
        await expectVisible(client, b);
        expect((await client.query('SELECT title FROM conversations')).rows).toEqual([
          { title: 'B' },
        ]);
      });
      await withOwnerRead(appPool, a.ownerId, async (client) => {
        await expectVisible(client, a);
        expect((await client.query('SELECT title FROM conversations')).rows).toEqual([
          { title: 'changed' },
        ]);
      });
      await expectVisible(appPool);
      await withOwnerTransaction(appPool, b.ownerId, async (client) => {
        await client.query(
          'UPDATE browser_extension_tokens SET revoked_at = now() WHERE token_hash = $1',
          [b.tokenHash],
        );
      });
      expect(
        (await appPool.query('SELECT resolve_extension_token_owner($1) AS owner', [b.tokenHash]))
          .rows,
      ).toEqual([{ owner: null }]);
      await createFixtureConversation(pool, randomUUID());
      expect((await appPool.query('SELECT has_orphan_history() AS orphan')).rows).toEqual([
        { orphan: true },
      ]);
    } finally {
      await close();
    }
  }, 30_000);
});
