import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { createIsolatedSchemaDatabase, type IsolatedSchemaDatabase } from '../helpers/pg.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { databaseUrl, seedApproval } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const INIT_ROLES = new URL('../../../../infra/db/init-roles.sql', import.meta.url);
const HASH = 'a'.repeat(64);
const RECURRING_RULE = {
  start_local_date: '2027-01-01',
  time: '09:00',
  timezone_id: 'UTC',
  frequency: 'daily',
  fold: 'ask',
};
const RECURRING_SLOT = '2027-01-01 09:00:00';

async function seedOwner(db: Pool | PoolClient) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO users(id,auth_email,display_name,timezone_id) VALUES($1,$2,'fixture','UTC')",
    [id, `${id}@along.test`],
  );
  return id;
}

async function seedSeries(db: Pool | PoolClient, ownerId: string) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO recurring_reminder_series(id,owner_id,revision,note,rule,state) VALUES($1,$2,1,'note',$3,'active')",
    [id, ownerId, RECURRING_RULE],
  );
  return id;
}

async function seedRecurringTask(
  db: Pool | PoolClient,
  ownerId: string,
  seriesId: string | null,
  revision: number | null = 1,
  key: string | null = '1:slot:1',
  predecessor: string | null = null,
  approval: string | null = null,
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO tasks(id,owner_id,series_id,series_revision,series_slot_key,recreated_from_task_id,source_approval_id,fire_at_utc,wall_time,timezone_id,fold,resolved_utc_offset_seconds,tzdb_version,original_note)
     VALUES($1,$2,$3,$4,$5,$6,$7,'2027-01-01T09:00:00Z',$8,'UTC',0,0,'fixture-v1','note')`,
    [id, ownerId, seriesId, revision, key, predecessor, approval, RECURRING_SLOT],
  );
  return id;
}

async function seedException(db: Pool | PoolClient, ownerId: string, seriesId: string) {
  return db.query(
    "INSERT INTO recurring_reminder_exceptions(owner_id,series_id,series_revision,original_slot_wall_time,kind,status) VALUES($1,$2,1,$3,'skip','settled')",
    [ownerId, seriesId, RECURRING_SLOT],
  );
}

async function expectSqlError(
  client: PoolClient,
  operation: () => Promise<unknown>,
  code: string,
  checkImmediate = false,
) {
  await client.query('SAVEPOINT deny');
  try {
    await expect(
      (async () => {
        await operation();
        if (checkImmediate) await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      })(),
    ).rejects.toMatchObject({ code });
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT deny');
    await client.query('RELEASE SAVEPOINT deny');
  }
}

maybe('PostgreSQL 16 schema invariants, append-only triggers, RLS and role grants', () => {
  let db: IsolatedSchemaDatabase;
  let initRolesSql: string;

  beforeAll(async () => {
    db = await createIsolatedSchemaDatabase(databaseUrl!, { applyMigrations: true, max: 4 });
    initRolesSql = await readFile(INIT_ROLES, 'utf8');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('enforces approval_revision_requests constraints, uniqueness, and RESTRICT deletes', async () => {
    const pool = db.pool;
    const old = await seedApproval(pool, {});
    const next = await seedApproval(pool, { ownerId: old.ownerId });
    const insert = `INSERT INTO approval_revision_requests(owner_id,idempotency_key,target_approval_id,request_hash,successor_approval_id) VALUES($1,$2,$3,$4,$5)`;
    await expect(
      pool.query(insert, [old.ownerId, randomUUID(), old.id, 'INVALID', null]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(insert, [old.ownerId, randomUUID(), old.id, HASH, old.id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(insert, [old.ownerId, randomUUID(), randomUUID(), HASH, null]),
    ).rejects.toMatchObject({ code: '23503' });
    const key = randomUUID();
    await pool.query(insert, [old.ownerId, key, old.id, HASH, next.id]);
    await expect(
      pool.query(insert, [old.ownerId, key, next.id, 'b'.repeat(64), null]),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      pool.query(insert, [old.ownerId, randomUUID(), old.id, 'b'.repeat(64), next.id]),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(pool.query('DELETE FROM approvals WHERE id=$1', [old.id])).rejects.toMatchObject({
      code: '23503',
    });
    await expect(pool.query('DELETE FROM approvals WHERE id=$1', [next.id])).rejects.toMatchObject({
      code: '23503',
    });
  });

  it('enforces append-only guards on run_checkpoints, tool_calls and frozen agent_runs/run_context_policies', async () => {
    const pool = db.pool;
    const ownerId = await seedOwner(pool);
    const botId = await seedPersonalBot(pool, ownerId);
    const conversationId = randomUUID();
    const inputId = randomUUID();
    const legacyRunId = randomUUID();
    const harnessRunId = randomUUID();
    const attemptId = randomUUID();
    const checkpointId = randomUUID();
    const auditId = randomUUID();

    await pool.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
      conversationId,
      ownerId,
      botId,
    ]);
    await pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','hi')`,
      [inputId, ownerId, conversationId],
    );
    await pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens)
       VALUES($1,$2,$3,'assistant/r1','chat','done',10,8000)`,
      [legacyRunId, ownerId, conversationId],
    );
    await pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,input_message_id,frozen_context,tools_allowlist)
       VALUES($1,$2,$3,'legacy/r1','chat','running',10,8000,'harness',$4,$5::jsonb,'["list_tasks"]')`,
      [
        harnessRunId,
        ownerId,
        conversationId,
        inputId,
        JSON.stringify({ messageRefs: [inputId], receivedAtUtc: '2026-10-01T00:00:00Z' }),
      ],
    );
    await pool.query(
      "INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'done')",
      [attemptId, ownerId, legacyRunId],
    );
    await pool.query(
      `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,payload,stream_protocol_version)
       VALUES($1,$2,$3,1,'thread.completed',$4::jsonb,'thread/v1')`,
      [
        checkpointId,
        ownerId,
        attemptId,
        JSON.stringify({
          type: 'thread.completed',
          payload: { conversation_id: conversationId, run_id: legacyRunId, approval_id: null },
          request_id: randomUUID(),
        }),
      ],
    );
    await pool.query(
      "INSERT INTO tool_calls(id,owner_id,run_id,attempt_id,tool_id,args_hash,decision) VALUES($1,$2,$3,$4,'get_user_prefs',$5,'allow')",
      [auditId, ownerId, legacyRunId, attemptId, HASH],
    );

    // agent_runs.execution & run_checkpoints append-only
    await expect(
      pool.query("UPDATE agent_runs SET execution='harness' WHERE id=$1", [legacyRunId]),
    ).rejects.toMatchObject({ code: 'P0001' });
    await expect(
      pool.query('DELETE FROM run_checkpoints WHERE id=$1', [checkpointId]),
    ).rejects.toMatchObject({ code: 'P0001' });
    await expect(
      pool.query("UPDATE run_checkpoints SET payload='{}' WHERE id=$1", [checkpointId]),
    ).rejects.toMatchObject({ code: 'P0001' });

    // tool_calls allows repeated args_hash and blocks UPDATE/DELETE
    await pool.query(
      "INSERT INTO tool_calls(id,owner_id,run_id,attempt_id,tool_id,args_hash,decision) VALUES($1,$2,$3,$4,'get_user_prefs',$5,'allow')",
      [randomUUID(), ownerId, legacyRunId, attemptId, HASH],
    );
    await expect(
      pool.query("UPDATE tool_calls SET decision='deny' WHERE id=$1", [auditId]),
    ).rejects.toMatchObject({ code: 'P0001' });
    await expect(pool.query('DELETE FROM tool_calls WHERE id=$1', [auditId])).rejects.toMatchObject(
      { code: 'P0001' },
    );

    // run_context_policies validator & hash CHECK
    expect(
      (await pool.query("SELECT to_regprocedure('run_context_policy_valid(jsonb)') AS validator"))
        .rows[0].validator,
    ).toBeTruthy();
    await expect(
      pool.query(
        `INSERT INTO run_context_policies(run_id, owner_id, policy, policy_hash) VALUES($1,$2,'{}'::jsonb,$3)`,
        [harnessRunId, ownerId, 'bad'],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO run_context_policies(run_id, owner_id, policy, policy_hash) VALUES($1,$2,'{}'::jsonb,$3)`,
        [harnessRunId, ownerId, HASH],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('freezes tasks identity/time/note/predecessor, enforces source XOR, concurrent slot uniqueness and append-only task_events', async () => {
    const pool = db.pool;
    const o = await seedOwner(pool);
    const legacy = randomUUID();
    await pool.query('ALTER TABLE tasks DISABLE TRIGGER tasks_creation_source_required');
    await pool.query(
      `INSERT INTO tasks(id,owner_id,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version,original_note)
       VALUES($1,$2,'2027-01-01T09:00:00Z',$3,'UTC',0,'fixture-v1','legacy')`,
      [legacy, o, RECURRING_SLOT],
    );
    await pool.query('ALTER TABLE tasks ENABLE TRIGGER tasks_creation_source_required');
    await pool.query(
      "UPDATE tasks SET state='scheduled', state_version=2, schedule_receipt='scheduler' WHERE id=$1",
      [legacy],
    );
    expect(
      (
        await pool.query('SELECT state,state_version,schedule_receipt FROM tasks WHERE id=$1', [
          legacy,
        ])
      ).rows[0],
    ).toEqual({ state: 'scheduled', state_version: 2, schedule_receipt: 'scheduler' });

    const s = await seedSeries(pool, o);
    const id = await seedRecurringTask(pool, o, s);
    await expect(
      pool.query('UPDATE tasks SET series_id=NULL WHERE id=$1', [id]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'tasks_source_xor_check' });
    await expect(
      pool.query('UPDATE tasks SET series_id=$2 WHERE id=$1', [legacy, s]),
    ).rejects.toMatchObject({ code: '23514' });
    for (const mutation of [
      `owner_id='${randomUUID()}'`,
      `id='${randomUUID()}'`,
      `source_approval_id='${randomUUID()}',series_id=NULL,series_revision=NULL,series_slot_key=NULL`,
      `series_id='${randomUUID()}'`,
      'series_revision=2',
      "series_slot_key='other'",
      `recreated_from_task_id='${legacy}'`,
      "fire_at_utc='2027-01-02T09:00:00Z'",
      "wall_time='2027-01-02 09:00:00'",
      "timezone_id='Asia/Shanghai'",
      'fold=1',
      'resolved_utc_offset_seconds=3600',
      "tzdb_version='other'",
      "display_version='elapsed/1'",
      "time_basis='{}'",
      "original_note='rewritten'",
      "created_at=now()+interval '1 day'",
    ]) {
      await expect(
        pool.query(`UPDATE tasks SET ${mutation} WHERE id=$1`, [id]),
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      pool.query("UPDATE tasks SET original_note='new' WHERE id=$1", [legacy]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(seedRecurringTask(pool, o, null, null, null)).rejects.toMatchObject({
      code: '23514',
      constraint: 'tasks_source_xor_check',
    });
    await expect(seedRecurringTask(pool, o, s, null, 'other')).rejects.toMatchObject({
      code: '23514',
    });
    await expect(seedRecurringTask(pool, o, s, 1, null)).rejects.toMatchObject({ code: '23514' });
    await expect(
      seedRecurringTask(pool, o, s, 1, 'other', null, randomUUID()),
    ).rejects.toMatchObject({ code: '23514', constraint: 'tasks_source_xor_check' });

    // Competing transaction slot uniqueness, recreated_from uniqueness, and append-only task_events.
    const o2 = await seedOwner(pool);
    const s2 = await seedSeries(pool, o2);
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query('BEGIN');
      const original = await seedRecurringTask(a, o2, s2);
      await b.query('BEGIN');
      const competing = seedRecurringTask(b, o2, s2).then(
        () => null,
        (error: unknown) => error,
      );
      const pid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      let blocked = false;
      for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
        blocked = (
          await pool.query(
            'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
            [pid],
          )
        ).rows[0].blocked;
        if (!blocked) await Bun.sleep(10);
      }
      await a.query('COMMIT');
      expect(blocked).toBe(true);
      expect(await competing).toMatchObject({ code: '23505' });
      await b.query('ROLLBACK');
      const replacement = await seedRecurringTask(a, o2, s2, 1, '1:slot:2', original);
      await expect(seedRecurringTask(b, o2, s2, 1, '1:slot:3', original)).rejects.toMatchObject({
        code: '23505',
        constraint: 'tasks_recreated_from_task_id_uniq',
      });
      await expect(
        a.query('INSERT INTO tasks SELECT * FROM tasks WHERE id=$1', [original]),
      ).rejects.toMatchObject({ code: '23505' });
      const e = randomUUID();
      await a.query(
        "INSERT INTO task_events(id,owner_id,task_id,state_version,type) VALUES($1,$2,$3,1,'created')",
        [e, o2, replacement],
      );
      await expect(
        a.query(
          "INSERT INTO task_events(id,owner_id,task_id,state_version,type) VALUES($1,$2,$3,1,'recurring')",
          [randomUUID(), o2, replacement],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        a.query("UPDATE task_events SET evidence_ref='other' WHERE id=$1", [e]),
      ).rejects.toMatchObject({ code: 'P0001' });
      await expect(a.query('DELETE FROM task_events WHERE id=$1', [e])).rejects.toMatchObject({
        code: 'P0001',
      });
    } finally {
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
      a.release();
      b.release();
    }
  }, 30_000);

  it('enforces skills, channels, and recurring least-privilege roles and RLS across init-roles.sql re-runs', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(initRolesSql);
      await client.query(initRolesSql);

      // 1. personal_skill_revisions immutability & least-privilege grants
      const skill = randomUUID();
      const skillOwner = randomUUID();
      await client.query('INSERT INTO personal_skills(id,owner_id) VALUES($1,$2)', [
        skill,
        skillOwner,
      ]);
      await client.query(
        "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body) VALUES($1,1,'legacy','description','original')",
        [skill],
      );
      const { rows: skillPrivs } = await client.query(
        `SELECT role, privilege, has_table_privilege(role,'personal_skill_revisions',privilege) AS granted
         FROM unnest(ARRAY['along_app','along_worker']) AS role
         CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS privilege
         ORDER BY role, privilege`,
      );
      expect(
        skillPrivs.filter((row) => row.granted).map(({ role, privilege }) => [role, privilege]),
      ).toEqual([
        ['along_app', 'INSERT'],
        ['along_app', 'SELECT'],
        ['along_worker', 'SELECT'],
      ]);
      await client.query('SET LOCAL ROLE along_app');
      await client.query("SELECT set_config('app.current_owner_id',$1,true)", [skillOwner]);
      await client.query(
        "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body,allowed_tools) VALUES($1,2,'legacy','description','new',ARRAY['search'])",
        [skill],
      );
      expect(
        (
          await client.query(
            'SELECT revision,allowed_tools FROM personal_skill_revisions WHERE skill_id=$1 ORDER BY revision',
            [skill],
          )
        ).rows,
      ).toEqual([
        { revision: 1, allowed_tools: null },
        { revision: 2, allowed_tools: ['search'] },
      ]);
      await expectSqlError(
        client,
        () =>
          client.query('UPDATE personal_skill_revisions SET allowed_tools=NULL WHERE skill_id=$1', [
            skill,
          ]),
        '42501',
      );
      await client.query('RESET ROLE');
      await client.query('SET LOCAL ROLE along_worker');
      expect(
        (
          await client.query(
            'SELECT revision FROM personal_skill_revisions WHERE skill_id=$1 ORDER BY revision',
            [skill],
          )
        ).rows,
      ).toEqual([{ revision: 1 }, { revision: 2 }]);
      await expectSqlError(
        client,
        () =>
          client.query(
            "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body) VALUES($1,3,'legacy','desc','body')",
            [skill],
          ),
        '42501',
      );
      await client.query('RESET ROLE');
      for (const statement of [
        'UPDATE personal_skill_revisions SET allowed_tools=NULL WHERE skill_id=$1',
        'DELETE FROM personal_skill_revisions WHERE skill_id=$1',
      ]) {
        await expectSqlError(client, () => client.query(statement, [skill]), 'P0001');
      }

      // 2. unified channels composite FKs, active uniqueness, FORCE RLS & role privileges
      const alice = await seedOwner(client);
      const bob = await seedOwner(client);
      const aliceBinding = randomUUID();
      const bobBinding = randomUUID();
      await client.query(
        `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
         VALUES ($1, $3, 'wechat_ilink', 'wx-a', 'c1', 'active'),
                ($2, $4, 'wechat_ilink', 'wx-b', 'c2', 'active')`,
        [aliceBinding, bobBinding, alice, bob],
      );
      const dlvId = randomUUID();
      await expectSqlError(
        client,
        () =>
          client.query(
            `INSERT INTO channel_deliveries
               (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
             VALUES ($1::uuid, $2, 'wechat_ilink', $3, 'news', 'ed1', 'news:ed1:wechat_ilink', 'along-dlv-' || $1::text, 'pending', 'hi')`,
            [dlvId, alice, bobBinding],
          ),
        '23503',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            `INSERT INTO channel_deliveries
               (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
             VALUES ($1::uuid, $2, 'feishu_bot', $3, 'news', 'ed2', 'news:ed2:feishu_bot', 'along-dlv-' || $1::text, 'pending', 'hi')`,
            [randomUUID(), alice, aliceBinding],
          ),
        '23503',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
             VALUES ($1, $2, 'wechat_ilink', 'wx-a2', 'c3', 'active')`,
            [randomUUID(), alice],
          ),
        '23505',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
             VALUES ($1, $2, 'wechat_ilink', 'wx-a', 'c4', 'active')`,
            [randomUUID(), randomUUID()],
          ),
        '23505',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            `INSERT INTO channel_deliveries
               (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
             VALUES ($1::uuid, $2, 'wechat_ilink', $3, 'test', 't1', 'test:t1:wechat_ilink', 'along-dlv-' || $1::text, 'pending', 'hi')`,
            [randomUUID(), alice, aliceBinding],
          ),
        '23514',
      );

      // 3. recurring reminders same-owner FKs & role privileges
      const bobSeries = await seedSeries(client, bob);
      const bobTask = await seedRecurringTask(client, bob, bobSeries);
      await seedException(client, bob, bobSeries);
      await client.query("INSERT INTO recurring_reminder_requests VALUES($1,$2,'{}','{}')", [
        bob,
        randomUUID(),
      ]);

      await client.query('SET LOCAL ROLE along_app');
      await client.query("SELECT set_config('app.current_owner_id', $1, true)", [alice]);
      expect(
        (await client.query<{ id: string }>('SELECT id FROM channel_bindings')).rows.map(
          (r) => r.id,
        ),
      ).toEqual([aliceBinding]);
      const appDlv = randomUUID();
      await client.query(
        `INSERT INTO channel_deliveries
           (id, owner_id, channel_kind, binding_id, source_kind, source_id, idempotency_key, client_id, status, payload_text)
         VALUES ($1::uuid, $2, 'wechat_ilink', $3, 'news', 'e-app', 'news:e-app:wechat_ilink', 'along-dlv-' || $1::text, 'pending', 'hi')`,
        [appDlv, alice, aliceBinding],
      );
      await expectSqlError(
        client,
        () => client.query(`UPDATE channel_deliveries SET status='skipped' WHERE id=$1`, [appDlv]),
        '42501',
      );
      await expectSqlError(
        client,
        () => client.query(`DELETE FROM channel_deliveries WHERE id=$1`, [appDlv]),
        '42501',
      );
      await client.query('SELECT id FROM channel_bindings WHERE owner_id=$1 AND id=$2 FOR SHARE', [
        alice,
        aliceBinding,
      ]);

      const ownSeries = await seedSeries(client, alice);
      const ownTask = await seedRecurringTask(client, alice, ownSeries);
      await seedException(client, alice, ownSeries);
      for (const table of [
        'recurring_reminder_series',
        'recurring_reminder_exceptions',
        'recurring_reminder_requests',
      ]) {
        expect(
          (await client.query(`SELECT * FROM ${table} WHERE owner_id=$1`, [bob])).rowCount,
        ).toBe(0);
        await expectSqlError(
          client,
          () => client.query(`DELETE FROM ${table} WHERE owner_id=$1`, [alice]),
          '42501',
        );
      }
      await expectSqlError(
        client,
        () =>
          client.query(
            "INSERT INTO recurring_reminder_exceptions(owner_id,series_id,series_revision,original_slot_wall_time,kind,status) VALUES($1,$2,1,$3,'skip','settled')",
            [alice, bobSeries, '2027-01-02 09:00:00'],
          ),
        '23503',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            `INSERT INTO tasks(id,owner_id,series_id,series_revision,series_slot_key,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version)
             VALUES($1,$2,$3,1,'foreign','2027-01-02T09:00:00Z',$4,'UTC',0,'fixture-v1')`,
            [randomUUID(), alice, bobSeries, RECURRING_SLOT],
          ),
        '23503',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            'UPDATE recurring_reminder_exceptions SET predecessor_task_id=$2 WHERE series_id=$1',
            [ownSeries, bobTask],
          ),
        '23503',
      );
      await expectSqlError(
        client,
        () =>
          client.query('UPDATE recurring_reminder_series SET current_task_id=$2 WHERE id=$1', [
            ownSeries,
            bobTask,
          ]),
        '23503',
      );
      await expectSqlError(
        client,
        () =>
          client.query("INSERT INTO recurring_reminder_requests VALUES($1,$2,'{}','{}')", [
            bob,
            randomUUID(),
          ]),
        '42501',
      );

      await client.query('RESET ROLE');
      await client.query('SET LOCAL ROLE along_worker');
      await client.query(`UPDATE channel_bindings SET credential_ciphertext='c1-rot' WHERE id=$1`, [
        aliceBinding,
      ]);
      await expectSqlError(
        client,
        () =>
          client.query(`UPDATE channel_bindings SET revoked_at=clock_timestamp() WHERE id=$1`, [
            aliceBinding,
          ]),
        '42501',
      );
      await expectSqlError(
        client,
        () => client.query(`DELETE FROM channel_deliveries WHERE id=$1`, [appDlv]),
        '42501',
      );
      await client.query(
        `UPDATE channel_deliveries SET status='sending', permitted_at=clock_timestamp() WHERE id=$1`,
        [appDlv],
      );
      await client.query(
        "UPDATE recurring_reminder_series SET current_task_id=$2, state='active',updated_at=now() WHERE id=$1",
        [ownSeries, ownTask],
      );
      expect(
        (
          await client.query(
            "UPDATE recurring_reminder_exceptions SET status='materialized',task_id=$2 WHERE series_id=$1",
            [ownSeries, ownTask],
          )
        ).rowCount,
      ).toBe(1);
      await expectSqlError(
        client,
        () =>
          client.query("UPDATE recurring_reminder_series SET note='changed' WHERE id=$1", [
            ownSeries,
          ]),
        '42501',
      );
      await expectSqlError(
        client,
        () => client.query('DELETE FROM recurring_reminder_series WHERE id=$1', [ownSeries]),
        '42501',
      );
      await expectSqlError(
        client,
        () =>
          client.query(
            "UPDATE recurring_reminder_exceptions SET kind='restore' WHERE series_id=$1",
            [ownSeries],
          ),
        '42501',
      );
      await expectSqlError(
        client,
        () =>
          client.query("INSERT INTO recurring_reminder_requests VALUES($1,$2,'{}','{}')", [
            alice,
            randomUUID(),
          ]),
        '42501',
      );
      await client.query('RESET ROLE');

      // Confirm narrow least-privilege guards survived init-roles.sql re-run.
      expect(
        (
          await client.query<{ ok: boolean }>(
            `SELECT has_table_privilege('along_worker', 'mcp_servers', 'DELETE') AS ok`,
          )
        ).rows[0]!.ok,
      ).toBe(false);
      expect(
        (
          await client.query<{ ok: boolean }>(
            `SELECT has_table_privilege('along_worker', 'recurring_reminder_series', 'DELETE') AS ok`,
          )
        ).rows[0]!.ok,
      ).toBe(false);

      await client.query('ROLLBACK');
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }, 60_000);

  it('enforces external_action_approvals owner-bound proposals, paired terminal decisions, single-use effects and role grants', async () => {
    const client = await db.pool.connect();
    const standing = async (ownerId: string) => {
      const task = randomUUID();
      const run = randomUUID();
      await client.query(
        "INSERT INTO standing_tasks(owner_id,id,status,definition,authority) VALUES($1,$2,'paused','{}','{}')",
        [ownerId, task],
      );
      await client.query(
        "INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at) VALUES($1,$2,$3,1,1,'trial',now()+interval '1 day',now())",
        [ownerId, run, task],
      );
      return run;
    };
    const invocation = async (ownerId: string) => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
         VALUES($1,$2,$3,$4,'slot',$5,'request','propose_email_send',$6,0,'local','{}')`,
        [id, ownerId, randomUUID(), randomUUID(), randomUUID(), HASH],
      );
      return id;
    };
    const approval = async (
      ownerId: string,
      run: string,
      ordinal = 0,
      fields = '',
      values = '',
      correlationKey = HASH,
    ) => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO external_action_approvals(id,owner_id,source_kind,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at${fields})
         VALUES($1,$2,'standing',$3,$4,'fixture','{}','{}',$8,$6,'email_send',$7,'email_send','{"kind":"email_send"}','fixture-v1',$5,'body',now(),now()+interval '1 day'${values})`,
        [id, ownerId, run, ordinal, HASH, randomUUID(), randomUUID(), correlationKey],
      );
      return id;
    };
    const successor = async (old: string, id: string, override = 'target_grant_revision') => {
      await client.query(
        `INSERT INTO external_action_approvals(id,owner_id,source_kind,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,frozen_action,presentation_version,presentation_hash,seen_content,created_at,expires_at,replaces_approval_id)
         SELECT $2,owner_id,source_kind,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,${override},action_kind,frozen_action,presentation_version,presentation_hash,'replacement',now(),expires_at,id FROM external_action_approvals WHERE id=$1`,
        [old, id],
      );
    };
    const decision = async (
      ownerId: string,
      id: string,
      action: string,
      replacement: string | null = null,
      basis: Record<string, unknown> | null = null,
    ) => {
      await client.query(
        'INSERT INTO external_action_decisions(owner_id,idempotency_key,target_approval_id,action,request_hash,successor_approval_id,reconciliation_basis) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [ownerId, randomUUID(), id, action, HASH, replacement, basis],
      );
    };
    const deny = (op: () => Promise<unknown>, code: string) =>
      expectSqlError(client, op, code, true);
    const flush = async () => {
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await client.query('SET CONSTRAINTS ALL DEFERRED');
    };
    const mutate = (id: string, fields: string) =>
      client.query(`UPDATE external_action_approvals SET ${fields} WHERE id=$1`, [id]);

    try {
      await client.query('BEGIN');
      expect(
        Number((await client.query('SHOW server_version_num')).rows[0].server_version_num),
      ).toBeGreaterThanOrEqual(160000);
      await client.query(initRolesSql);
      const alice = await seedOwner(client);
      const bob = await seedOwner(client);
      const run = await standing(alice);
      const otherRun = await standing(bob);
      const call = await invocation(alice);
      const foreignCall = await invocation(bob);

      const other = await approval(bob, otherRun);
      const a = await approval(alice, run);
      await deny(() => approval(alice, run), '23505');
      await deny(() => approval(alice, otherRun), '23503');
      await deny(() => approval(alice, run, -1), '23514');
      await deny(() => approval(alice, run, 1, ',state', ",'approved'"), '23514');
      await deny(() => approval(alice, run, 1, ',blocked_reason', ",'fake'"), '23514');
      await deny(() => approval(alice, run, 1, ',effect_updated_at', ',now()'), '23514');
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
      await deny(() => decision(alice, a, 'confirm'), '23514');
      await deny(() => decision(alice, a, 'reject'), '23514');
      await deny(() => decision(alice, a, 'revise', other), '23503');
      await deny(() => decision(alice, a, 'revise', null), '23514');
      await deny(() => successor(a, randomUUID()), '23514');
      const s = randomUUID();
      await deny(async () => {
        await mutate(a, "state='superseded'");
        await successor(a, s, 'gen_random_uuid()');
        await decision(alice, a, 'revise', s);
      }, '23514');
      await mutate(a, "state='superseded'");
      await successor(a, s);
      await deny(() => successor(a, randomUUID()), '23505');
      await decision(alice, a, 'revise', s);
      await flush();
      await deny(() => mutate(a, "state='pending'"), '23514');
      await mutate(other, "state='approved'");
      await decision(bob, other, 'confirm');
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
      await deny(() => approval(bob, otherRun, 1), '42501');
      await deny(() => mutate(s, "seen_content='different'"), '42501');
      await deny(() => mutate(s, "effect_state='unknown'"), '42501');
      await deny(() => approval(alice, run, 1, ',state', ",'pending'"), '42501');
      const blocked = await approval(alice, run, 1);
      const rejected = await approval(alice, run, 2);
      const wrongKey = await approval(alice, run, 4, '', '', 'b'.repeat(64));
      await mutate(wrongKey, "state='approved'");
      await decision(alice, wrongKey, 'confirm');
      await mutate(rejected, "state='rejected'");
      await decision(alice, rejected, 'reject');
      await deny(
        () => client.query('DELETE FROM external_action_approvals WHERE id=$1', [s]),
        '42501',
      );
      await mutate(s, "state='approved'");
      await decision(alice, s, 'confirm');
      await flush();
      await deny(
        () => client.query('DELETE FROM external_action_decisions WHERE owner_id=$1', [alice]),
        '42501',
      );
      expect(
        (await client.query('SELECT * FROM external_action_decisions WHERE owner_id=$1', [bob]))
          .rowCount,
      ).toBe(0);
      await deny(() => decision(bob, other, 'reject'), '42501');
      await deny(
        () =>
          client.query('UPDATE external_action_decisions SET request_hash=$1 WHERE owner_id=$2', [
            'b'.repeat(64),
            alice,
          ]),
        '42501',
      );
      await client.query('RESET ROLE');
      await client.query(initRolesSql);
      await client.query('SET LOCAL ROLE along_worker');
      await deny(() => decision(alice, s, 'reject'), '42501');
      await deny(() => mutate(blocked, "state='expired'"), '42501');
      await deny(() => mutate(s, "seen_content='different'"), '42501');
      await deny(() => approval(alice, run, 3, ',state', ",'pending'"), '42501');
      const unblocked = await approval(alice, run, 3);
      await deny(() => approval(alice, otherRun, 1), '23503');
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
          decision(alice, s, 'resolve_not_effective', null, {
            permit_id: permit,
            action_correlation_key: HASH,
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
          decision(alice, s, 'resolve_not_effective', null, {
            permit_id: randomUUID(),
            action_correlation_key: HASH,
            basis: 'checked',
          }),
        '23514',
      );
      await client.query('SET LOCAL ROLE along_app');
      await decision(alice, s, 'resolve_not_effective', null, {
        permit_id: permit,
        action_correlation_key: HASH,
        basis: 'checked',
      });
      await flush();
      await deny(
        () =>
          decision(alice, s, 'resolve_not_effective', null, {
            permit_id: permit,
            action_correlation_key: HASH,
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
      expect(
        (
          await client.query(
            'SELECT state,effect_state,permit_id FROM external_action_approvals WHERE id=$1',
            [s],
          )
        ).rows[0],
      ).toEqual({ state: 'approved', effect_state: 'unknown', permit_id: permit });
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
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }, 60_000);
});
