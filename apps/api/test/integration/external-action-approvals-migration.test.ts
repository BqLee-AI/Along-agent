import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';

const databaseUrl = process.env.DATABASE_URL;
const maybe = databaseUrl ? describe : describe.skip;
const hash = 'a'.repeat(64);

async function owner(client: PoolClient) {
  const id = randomUUID();
  await client.query(
    "INSERT INTO users(id,auth_email,display_name,timezone_id) VALUES($1,$2,'fixture','UTC')",
    [id, `${id}@along.test`],
  );
  return id;
}
async function standing(client: PoolClient, ownerId: string) {
  const task = randomUUID(),
    run = randomUUID();
  await client.query(
    "INSERT INTO standing_tasks(owner_id,id,status,definition,authority) VALUES($1,$2,'paused','{}','{}')",
    [ownerId, task],
  );
  await client.query(
    "INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at) VALUES($1,$2,$3,1,1,'trial',now()+interval '1 day',now())",
    [ownerId, run, task],
  );
  return run;
}
async function invocation(client: PoolClient, ownerId: string) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
    VALUES($1,$2,$3,$4,'slot',$5,'request','propose_email_send',$6,0,'local','{}')`,
    [id, ownerId, randomUUID(), randomUUID(), randomUUID(), hash],
  );
  return id;
}
async function approval(
  client: PoolClient,
  ownerId: string,
  run: string,
  ordinal = 0,
  fields = '',
  values = '',
  correlationKey = hash,
) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO external_action_approvals(id,owner_id,source_kind,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at${fields})
    VALUES($1,$2,'standing',$3,$4,'fixture','{}','{}',$8,$6,'email_send',$7,'email_send','{"kind":"email_send"}','fixture-v1',$5,'body',now(),now()+interval '1 day'${values})`,
    [id, ownerId, run, ordinal, hash, randomUUID(), randomUUID(), correlationKey],
  );
  return id;
}
async function successor(
  client: PoolClient,
  old: string,
  id: string,
  override = 'target_grant_revision',
) {
  await client.query(
    `INSERT INTO external_action_approvals(id,owner_id,source_kind,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at,replaces_approval_id)
    SELECT $2,owner_id,source_kind,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,${override},action_kind,frozen_action,presentation_version,presentation_hash,'replacement',now(),expires_at,id FROM external_action_approvals WHERE id=$1`,
    [old, id],
  );
}
async function decision(
  client: PoolClient,
  ownerId: string,
  id: string,
  action: string,
  replacement: string | null = null,
  basis: Record<string, unknown> | null = null,
) {
  await client.query(
    'INSERT INTO external_action_decisions(owner_id,idempotency_key,target_approval_id,action,request_hash,successor_approval_id,reconciliation_basis) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [ownerId, randomUUID(), id, action, hash, replacement, basis],
  );
}

maybe('0090 external action approval database guards (PG16)', () => {
  it('requires owner-bound pending proposals, paired terminal decisions and single-use effects', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0090' });
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      expect(
        Number((await client.query('SHOW server_version_num')).rows[0].server_version_num),
      ).toBeGreaterThanOrEqual(160000);
      const bootstrap = await readFile(
        new URL('../../../../infra/db/init-roles.sql', import.meta.url),
        'utf8',
      );
      await client.query(bootstrap);
      const migration = await readFile(
        new URL('../../../../infra/migrations/0090_external_action_approvals.sql', import.meta.url),
        'utf8',
      );
      const sql = migration.replace(/^\s*BEGIN;\s*$/m, '').replace(/^\s*COMMIT;\s*$/m, '');
      await client.query(sql);
      await client.query(sql);
      const alice = await owner(client),
        bob = await owner(client);
      const run = await standing(client, alice),
        otherRun = await standing(client, bob);
      const call = await invocation(client, alice),
        foreignCall = await invocation(client, bob);
      const deny = async (operation: () => Promise<unknown>, code: string) => {
        await client.query('SAVEPOINT deny');
        try {
          await expect(
            (async () => {
              await operation();
              await client.query('SET CONSTRAINTS ALL IMMEDIATE');
            })(),
          ).rejects.toMatchObject({ code });
        } finally {
          await client.query('ROLLBACK TO SAVEPOINT deny');
          await client.query('RELEASE SAVEPOINT deny');
        }
      };
      const flush = async () => {
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        await client.query('SET CONSTRAINTS ALL DEFERRED');
      };
      const mutate = (id: string, fields: string) =>
        client.query(`UPDATE external_action_approvals SET ${fields} WHERE id=$1`, [id]);
      const other = await approval(client, bob, otherRun);
      const a = await approval(client, alice, run);
      await deny(() => approval(client, alice, run), '23505');
      await deny(() => approval(client, alice, otherRun), '23503');
      await deny(() => approval(client, alice, run, -1), '23514');
      await deny(() => approval(client, alice, run, 1, ',state', ",'approved'"), '23514');
      await deny(() => approval(client, alice, run, 1, ',blocked_reason', ",'fake'"), '23514');
      await deny(() => approval(client, alice, run, 1, ',effect_updated_at', ',now()'), '23514');
      const conv = (inv: string) =>
        client.query(
          `INSERT INTO external_action_approvals(id,owner_id,source_kind,source_invocation_id,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at)
        SELECT $2,owner_id,'conversation',$3,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at FROM external_action_approvals WHERE id=$1`,
          [a, randomUUID(), inv],
        );
      await conv(call);
      await deny(() => conv(call), '23505');
      await deny(() => conv(foreignCall), '23503');
      await deny(() => mutate(a, "seen_content='different'"), '23514');
      await deny(() => mutate(a, "target_purpose='calendar_write'"), '23514');
      await deny(() => mutate(a, "action_correlation_key='different'"), '23514');
      await deny(() => mutate(a, "expires_at=now()+interval '2 days'"), '23514');
      await deny(() => mutate(a, "state='approved'"), '23514');
      await deny(() => mutate(a, "state='rejected'"), '23514');
      await deny(() => mutate(a, "state='superseded'"), '23514');
      await deny(() => decision(client, alice, a, 'confirm'), '23514');
      await deny(() => decision(client, alice, a, 'reject'), '23514');
      await deny(() => decision(client, alice, a, 'revise', other), '23503');
      await deny(() => decision(client, alice, a, 'revise', null), '23514');
      await deny(() => successor(client, a, randomUUID()), '23514');
      const s = randomUUID();
      await deny(async () => {
        await mutate(a, "state='superseded'");
        await successor(client, a, s, 'gen_random_uuid()');
        await decision(client, alice, a, 'revise', s);
      }, '23514');
      await mutate(a, "state='superseded'");
      await successor(client, a, s);
      await deny(() => successor(client, a, randomUUID()), '23505');
      await decision(client, alice, a, 'revise', s);
      await flush();
      await deny(() => mutate(a, "state='pending'"), '23514');
      await mutate(other, "state='approved'");
      await decision(client, bob, other, 'confirm');
      await flush();
      await deny(
        () => mutate(s, `blocked_by_approval_id='${other}',blocked_reason='conflict'`),
        '23514',
      );
      await deny(
        () => mutate(s, `blocked_by_approval_id='${a}',blocked_reason='conflict'`),
        '23514',
      );
      await client.query('SET LOCAL ROLE along_app');
      await client.query("SELECT set_config('app.current_owner_id',$1,true)", [alice]);
      expect(
        (await client.query('SELECT id FROM external_action_approvals WHERE owner_id=$1', [bob]))
          .rowCount,
      ).toBe(0);
      await deny(() => approval(client, bob, otherRun, 1), '42501');
      await deny(() => mutate(s, "seen_content='different'"), '42501');
      await deny(() => mutate(s, "effect_state='unknown'"), '42501');
      await deny(() => approval(client, alice, run, 1, ',state', ",'pending'"), '42501');
      const blocked = await approval(client, alice, run, 1);
      const rejected = await approval(client, alice, run, 2);
      const wrongKey = await approval(client, alice, run, 4, '', '', 'b'.repeat(64));
      await mutate(wrongKey, "state='approved'");
      await decision(client, alice, wrongKey, 'confirm');
      await mutate(rejected, "state='rejected'");
      await decision(client, alice, rejected, 'reject');
      await deny(
        () => client.query('DELETE FROM external_action_approvals WHERE id=$1', [s]),
        '42501',
      );
      await mutate(s, "state='approved'");
      await decision(client, alice, s, 'confirm');
      await flush();
      await deny(
        () => client.query('DELETE FROM external_action_decisions WHERE owner_id=$1', [alice]),
        '42501',
      );
      expect(
        (await client.query('SELECT * FROM external_action_decisions WHERE owner_id=$1', [bob]))
          .rowCount,
      ).toBe(0);
      await deny(() => decision(client, bob, other, 'reject'), '42501');
      await deny(
        () =>
          client.query('UPDATE external_action_decisions SET request_hash=$1 WHERE owner_id=$2', [
            'b'.repeat(64),
            alice,
          ]),
        '42501',
      );
      await client.query('RESET ROLE');
      await client.query(bootstrap);
      await client.query('SET LOCAL ROLE along_worker');
      await deny(() => decision(client, alice, s, 'reject'), '42501');
      await deny(() => mutate(blocked, "state='expired'"), '42501');
      await deny(() => mutate(s, "seen_content='different'"), '42501');
      await deny(() => approval(client, alice, run, 3, ',state', ",'pending'"), '42501');
      const unblocked = await approval(client, alice, run, 3);
      await deny(() => approval(client, alice, otherRun, 1), '23503');
      await deny(
        () => client.query('DELETE FROM external_action_approvals WHERE id=$1', [s]),
        '42501',
      );
      await deny(() => mutate(s, "effect_state='executed'"), '23514');
      const permit = randomUUID();
      const dispatch = (id: string, permitId: string) =>
        mutate(
          id,
          `effect_state='dispatching',permit_id='${permitId}',permitted_at=now(),executor_instance_id='${randomUUID()}',executor_process_identity='{}',effect_updated_at=now()`,
        );
      await dispatch(s, permit);
      await deny(() => dispatch(wrongKey, permit), '23505');
      await dispatch(wrongKey, randomUUID());
      await dispatch(other, randomUUID());
      await mutate(blocked, `blocked_by_approval_id='${s}',blocked_reason='in_flight'`);
      await deny(() => mutate(blocked, 'blocked_by_approval_id=NULL,blocked_reason=NULL'), '23514');
      await deny(
        () => mutate(s, `blocked_by_approval_id='${s}',blocked_reason='in_flight'`),
        '23514',
      );
      await deny(
        () => mutate(unblocked, `blocked_by_approval_id='${other}',blocked_reason='in_flight'`),
        '23514',
      );
      await deny(
        () => mutate(unblocked, `blocked_by_approval_id='${wrongKey}',blocked_reason='in_flight'`),
        '23514',
      );
      await deny(() => mutate(s, `permit_id='${randomUUID()}'`), '23514');
      await deny(
        () =>
          mutate(
            s,
            "effect_state='not_started',permit_id=NULL,permitted_at=NULL,executor_instance_id=NULL,executor_process_identity=NULL,effect_updated_at=NULL",
          ),
        '23514',
      );
      await mutate(s, "effect_state='unknown',effect_updated_at=now()");
      await flush();
      await client.query('RESET ROLE');
      await client.query('SET LOCAL ROLE along_app');
      await deny(() => mutate(blocked, "state='approved'"), '23514');
      await deny(
        () =>
          decision(client, alice, s, 'resolve_not_effective', null, {
            permit_id: permit,
            action_correlation_key: hash,
            basis: 'checked',
          }),
        '23514',
      );
      await client.query('RESET ROLE');
      await mutate(
        s,
        "dispatch_ended_at=now(),dispatch_end_reason='transport_drained',dispatch_end_evidence='{}',effect_updated_at=now()",
      );
      await deny(
        () =>
          decision(client, alice, s, 'resolve_not_effective', null, {
            permit_id: randomUUID(),
            action_correlation_key: hash,
            basis: 'checked',
          }),
        '23514',
      );
      await client.query('SET LOCAL ROLE along_app');
      await decision(client, alice, s, 'resolve_not_effective', null, {
        permit_id: permit,
        action_correlation_key: hash,
        basis: 'checked',
      });
      await flush();
      await deny(
        () =>
          decision(client, alice, s, 'resolve_not_effective', null, {
            permit_id: permit,
            action_correlation_key: hash,
            basis: 'checked',
          }),
        '23505',
      );
      await client.query('RESET ROLE');
      await deny(() => mutate(s, "dispatch_ended_at=now()+interval '1 second'"), '23514');
      await deny(
        () => client.query('DELETE FROM external_action_decisions WHERE owner_id=$1', [alice]),
        '23514',
      );
      await deny(
        () =>
          client.query("UPDATE external_action_decisions SET action='reject' WHERE owner_id=$1", [
            alice,
          ]),
        '23514',
      );
      const terminal = (
        await client.query(
          'SELECT state,effect_state,permit_id FROM external_action_approvals WHERE id=$1',
          [s],
        )
      ).rows[0];
      expect(terminal).toEqual({ state: 'approved', effect_state: 'unknown', permit_id: permit });
      await deny(() => mutate(s, "effect_state='executed'"), '23514');
      await client.query('SET LOCAL ROLE along_worker');
      await mutate(
        s,
        "effect_state='executed',upstream_receipt_id='late-receipt',upstream_receipt='{}',effect_updated_at=now()",
      );
      await deny(() => mutate(s, "upstream_receipt_id='different'"), '23514');
      await deny(
        () => mutate(s, "effect_state='unknown',upstream_receipt_id=NULL,upstream_receipt=NULL"),
        '23514',
      );
      await flush();
      expect(
        (
          await client.query(
            'SELECT effect_state,upstream_receipt_id FROM external_action_approvals WHERE id=$1',
            [s],
          )
        ).rows[0],
      ).toEqual({ effect_state: 'executed', upstream_receipt_id: 'late-receipt' });
      await client.query('RESET ROLE');
      await client.query(
        "INSERT INTO security_audit_events(id,owner_id,event_type,outcome) VALUES($1,$2,'external_action.approval','succeeded')",
        [randomUUID(), alice],
      );
      await deny(
        () =>
          client.query(
            "INSERT INTO security_audit_events(id,owner_id,event_type,outcome) VALUES($1,$2,'external_action.invalid','succeeded')",
            [randomUUID(), alice],
          ),
        '23514',
      );
      await client.query('ROLLBACK');
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await db.close();
    }
  }, 30_000);
});
