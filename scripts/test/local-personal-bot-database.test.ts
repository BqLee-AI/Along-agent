import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { deployment, sql } from './fixtures/deployment-database.js';
import { copyMigrationsThrough } from './fixtures/migrations.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;

databaseTests('0042 personal Bot cutover against isolated PG16', () => {
  const admin = new pg.Pool({ connectionString, max: 1 });
  let directory: string;
  let cleanup: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'along-pre-bot-'));
    await copyMigrationsThrough(directory, '0041');
    cleanup = await readFile(
      new URL('../local/clean-disposable-bot-cutover.sql', import.meta.url),
      'utf8',
    );
  });
  afterAll(async () => {
    await admin.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  async function isolated(use: (url: string) => Promise<void>) {
    const name = `along_bot_cutover_${randomUUID().replaceAll('-', '')}`;
    const connection = new URL(connectionString!);
    connection.pathname = `/${name}`;
    connection.search = '';
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await use(connection.toString());
    } finally {
      await admin.query(`DROP DATABASE "${name}"`);
    }
  }

  it('refuses untreated history, preserves retained sources and cleans only selected terminal facts', async () => {
    const name = `along_bot_cutover_${randomUUID().replaceAll('-', '')}`;
    const connection = new URL(connectionString!);
    connection.pathname = `/${name}`;
    connection.search = '';
    const url = connection.toString();
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await deployment(
        url,
        async (database) => {
          expect((await database.initialize()).version).toBe('0041');
        },
        directory,
      );
      const owner = randomUUID();
      const selected = randomUUID();
      const retained = randomUUID();
      const run = randomUUID();
      const attempt = randomUUID();
      const checkpoint = randomUUID();
      const invocation = randomUUID();
      const message = randomUUID();
      const selectedApproval = randomUUID();
      const retainedApproval = randomUUID();
      const task = randomUUID();
      const event = randomUUID();
      const retainedSource = randomUUID();
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        await client.query('INSERT INTO users (id,auth_email) VALUES ($1,$2)', [
          owner,
          `${owner}@fixture.test`,
        ]);
        await client.query('INSERT INTO conversations (id,owner_id) VALUES ($1,$3),($2,$3)', [
          selected,
          retained,
          owner,
        ]);
        await client.query(
          `INSERT INTO agent_runs (id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,ended_at)
          VALUES ($1,$2,$3,'historical','chat','done',2,100,now())`,
          [run, owner, selected],
        );
        await client.query(
          `INSERT INTO run_attempts (id,owner_id,run_id,attempt_no,status,ended_at)
          VALUES ($1,$2,$3,1,'done',now())`,
          [attempt, owner, run],
        );
        await client.query(
          `INSERT INTO run_checkpoints (id,owner_id,attempt_id,seq,kind,stream_protocol_version)
          VALUES ($1,$2,$3,1,'thread.started','1')`,
          [checkpoint, owner, attempt],
        );
        await client.query(
          `INSERT INTO messages (id,owner_id,conversation_id,role,content,source_run_id)
          VALUES ($1,$2,$3,'assistant','disposable response',$4)`,
          [message, owner, selected, run],
        );
        await client.query(
          `INSERT INTO approvals (id,owner_id,conversation_id,fire_at_utc,wall_time,timezone_id,
          resolved_utc_offset_seconds,tzdb_version,presentation_hash,presentation_version,state,expires_at)
          VALUES ($1,$3,$4,'2030-01-01Z','2030-01-01 00:00','UTC',0,'fixture','approved-text','v1','rejected',now()),
                 ($2,$3,NULL,'2030-01-01Z','2030-01-01 00:00','UTC',0,'fixture','approved-text','v1','consumed',now())`,
          [selectedApproval, retainedApproval, owner, selected],
        );
        await client.query(
          `INSERT INTO tool_invocations (invocation_id,owner_id,conversation_id,run_id,call_key,
          first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,state,
          outcome_kind,result_version,accepted_result,approval_id,accepted_attempt_id,accepted_request_id,accepted_at)
          VALUES ($1,$2,$3,$4,'fixture',$5,'fixture','propose_task',repeat('a',64),2,'local','{}','completed',
                  'approval_pending',1,'{}',$6,$5,'fixture',now())`,
          [invocation, owner, selected, run, attempt, selectedApproval],
        );
        await client.query(
          `INSERT INTO tasks (id,owner_id,source_approval_id,fire_at_utc,wall_time,timezone_id,
          resolved_utc_offset_seconds,tzdb_version) VALUES ($1,$2,$3,'2030-01-01Z','2030-01-01 00:00','UTC',0,'fixture')`,
          [task, owner, retainedApproval],
        );
        await client.query(
          `INSERT INTO task_events (id,owner_id,task_id,state_version,type,evidence_ref)
          VALUES ($1,$2,$3,1,'created',$4)`,
          [event, owner, task, retainedSource],
        );
        await client.query(
          `INSERT INTO security_events (id,owner_id,type,evidence_ref)
          VALUES (gen_random_uuid(),$1,'cancel_breach',$2)`,
          [owner, JSON.stringify({ source_message_id: message })],
        );
      } finally {
        await client.end();
      }

      await deployment(url, async (database) => {
        await expect(database.upgrade()).rejects.toMatchObject({
          code: 'migration_failed_reconcile_before_retry',
        });
        expect(await database.classify()).toMatchObject({ kind: 'supported', version: '0041' });
      });

      const maintenance = new pg.Client({ connectionString: url });
      await maintenance.connect();
      try {
        const facts = `SELECT jsonb_build_object(
          'conversations',(SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM conversations x),
          'runs',(SELECT jsonb_agg(to_jsonb(x)) FROM agent_runs x),
          'tasks',(SELECT jsonb_agg(to_jsonb(x)) FROM tasks x),
          'events',(SELECT jsonb_agg(to_jsonb(x)) FROM task_events x),
          'security',(SELECT jsonb_agg(to_jsonb(x)) FROM security_events x)) AS value`;
        const original = (await maintenance.query(facts)).rows[0].value;
        await maintenance.query("SELECT set_config('along.bot_cutover_ids',$1,false)", [selected]);
        await expect(maintenance.query(cleanup)).rejects.toThrow('retained table security_events');
        await maintenance.query('ROLLBACK');
        expect((await maintenance.query(facts)).rows[0].value).toEqual(original);

        // This fixture introduced the blocking reference deliberately. Put it
        // back to the independent provenance it would have in the clean case.
        await maintenance.query('UPDATE security_events SET evidence_ref=$1', [retainedSource]);
        await maintenance.query(cleanup);
        expect((await maintenance.query(facts)).rows[0].value).toMatchObject({
          conversations: [expect.objectContaining({ id: retained })],
          runs: null,
          tasks: original.tasks,
          events: original.events,
        });
        expect(
          (
            await maintenance.query(`SELECT
          (SELECT count(*)::int FROM run_attempts) AS attempts,
          (SELECT count(*)::int FROM run_checkpoints) AS checkpoints,
          (SELECT count(*)::int FROM tool_invocations) AS invocations,
          (SELECT count(*)::int FROM messages) AS messages,
          (SELECT array_agg(id) FROM approvals) AS approvals`)
          ).rows[0],
        ).toEqual({
          attempts: 0,
          checkpoints: 0,
          invocations: 0,
          messages: 0,
          approvals: [retainedApproval],
        });
        await maintenance.query("SELECT set_config('along.bot_cutover_ids',$1,false)", [retained]);
        await maintenance.query(cleanup);
      } finally {
        await maintenance.end();
      }

      await deployment(url, async (database) => {
        expect((await database.upgrade()).version).toBe('0070');
        expect((await database.initialize()).version).toBe('0070');
      });
      const drift = new pg.Client({ connectionString: url });
      await drift.connect();
      try {
        await drift.query(
          'ALTER TABLE conversations DISABLE TRIGGER conversations_personal_bot_immutable',
        );
      } finally {
        await drift.end();
      }
      await deployment(url, async (database) => {
        expect((await database.classify()).kind).toBe('unknown');
      });
    } finally {
      await admin.query(`DROP DATABASE "${name}"`);
    }
  }, 120000);

  it('preserves two owners and committed effects across cutover, rollback and retry', async () => {
    await isolated(async (url) => {
      await deployment(
        url,
        async (db) => expect((await db.initialize()).version).toBe('0041'),
        directory,
      );
      const [owner, otherOwner, first, second, third, run, wait, attempt, message, approval, task] =
        Array.from({ length: 11 }, () => randomUUID());
      const facts = (client: pg.Client) =>
        client
          .query(`SELECT jsonb_build_object(
          'conversations', (SELECT jsonb_agg(to_jsonb(c) - 'bot_id' ORDER BY id) FROM conversations c),
          'messages', (SELECT jsonb_agg(jsonb_build_object('opening_display_content', null) || (to_jsonb(m) - 'skill') ORDER BY id) FROM messages m),
          'runs', (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM agent_runs r),
          'attempts', (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM run_attempts a),
          'checkpoints', (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM run_checkpoints p),
          'approvals', (SELECT jsonb_agg(jsonb_build_object('decided_at', null) || to_jsonb(a) ORDER BY id) FROM approvals a),
          'tasks', (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM tasks t),
          'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM task_events e),
          'outbox', (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM outbox o)
        ) AS value`)
          .then(({ rows }) => rows[0].value);
      const before = await sql(url, async (client) => {
        await client.query('INSERT INTO users (id,auth_email) VALUES ($1,$2)', [
          owner,
          `${owner}@fixture.test`,
        ]);
        await client.query(
          `INSERT INTO conversations (id,owner_id,title,status)
           VALUES ($1,$4,'first','open'),($2,$4,'second','closed'),($3,$5,'third','open')`,
          [first, second, third, owner, otherOwner],
        );
        await client.query(
          `INSERT INTO agent_runs (id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens)
           VALUES ($1,$3,$4,'historical','chat','running',2,100),
                  ($2,$5,$6,'historical','chat','suspended_approval',2,100)`,
          [run, wait, owner, first, otherOwner, third],
        );
        await client.query(
          `INSERT INTO messages (id,owner_id,conversation_id,role,content,source_run_id)
           VALUES ($1,$2,$3,'assistant','historical reply',$4)`,
          [message, owner, first, run],
        );
        await client.query(
          'INSERT INTO run_attempts (id,owner_id,run_id,attempt_no) VALUES ($1,$2,$3,1)',
          [attempt, owner, run],
        );
        await client.query(
          `INSERT INTO run_checkpoints (id,owner_id,attempt_id,seq,kind,stream_protocol_version)
           VALUES (gen_random_uuid(),$1,$2,1,'thread.started','1')`,
          [owner, attempt],
        );
        await client.query(
          `INSERT INTO approvals (id,owner_id,conversation_id,fire_at_utc,wall_time,timezone_id,
            resolved_utc_offset_seconds,tzdb_version,presentation_hash,presentation_version,state,expires_at)
           VALUES ($1,$2,$3,'2030-01-01Z','2030-01-01 00:00','UTC',0,'fixture','approved-text','v1','consumed',now())`,
          [approval, owner, first],
        );
        await client.query(
          `INSERT INTO tasks (id,owner_id,source_approval_id,fire_at_utc,wall_time,timezone_id,
            resolved_utc_offset_seconds,tzdb_version)
           VALUES ($1,$2,$3,'2030-01-01Z','2030-01-01 00:00','UTC',0,'fixture')`,
          [task, owner, approval],
        );
        await client.query(
          `INSERT INTO task_events (id,owner_id,task_id,state_version,type,evidence_ref)
           VALUES (gen_random_uuid(),$1,$2,1,'created',$3)`,
          [owner, task, approval],
        );
        await client.query(
          `INSERT INTO outbox (id,owner_id,task_id,expected_state_version,command,idempotency_key,status)
           VALUES (gen_random_uuid(),$1,$2,1,'{"kind":"send"}','legacy-effect','acked_unknown')`,
          [owner, task],
        );
        return facts(client);
      });
      const preserve = { preserveLegacyHistory: true };
      const expectRollback = (code: string) =>
        deployment(url, async (db) => {
          await expect(db.upgrade(preserve)).rejects.toMatchObject({ code });
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0041' });
        });
      await expectRollback('legacy_history_owner_missing');
      await sql(url, async (client) => {
        expect(await facts(client)).toEqual(before);
        await client.query('INSERT INTO users (id,auth_email) VALUES ($1,$2)', [
          otherOwner,
          `${otherOwner}@fixture.test`,
        ]);
        // Fail after bot inserts and the conversation update have executed.
        await client.query(`CREATE FUNCTION refuse_legacy_bot_constraint() RETURNS event_trigger
          LANGUAGE plpgsql AS $$
          BEGIN
            IF EXISTS (SELECT FROM pg_attribute WHERE attrelid='conversations'::regclass
              AND attname='bot_id' AND attnotnull) THEN
              RAISE EXCEPTION 'fixture refuses final bot_id constraint';
            END IF;
          END; $$;
          CREATE EVENT TRIGGER legacy_bot_failure ON ddl_command_end WHEN TAG IN ('ALTER TABLE')
            EXECUTE FUNCTION refuse_legacy_bot_constraint()`);
      });
      await expectRollback('migration_failed_reconcile_before_retry');
      await sql(url, async (client) => {
        expect(await facts(client)).toEqual(before);
        expect(
          (
            await client.query(`SELECT to_regclass('personal_bots') AS bots,
            to_regclass('legacy_history_bots') AS markers`)
          ).rows,
        ).toEqual([{ bots: null, markers: null }]);
        await client.query(`DROP EVENT TRIGGER legacy_bot_failure;
          CREATE FUNCTION refuse_post_history_table() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF to_regclass('news_wechat_bindings') IS NOT NULL THEN
              RAISE EXCEPTION 'fixture refuses 0043';
            END IF;
          END; $$;
          CREATE EVENT TRIGGER post_history_failure ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
            EXECUTE FUNCTION refuse_post_history_table()`);
      });
      const unknownRun = randomUUID();
      await deployment(url, async (db) => {
        expect(await db.blockingWaitingRuns([wait, unknownRun])).toEqual([wait, unknownRun]);
        expect(
          await db.blockingWaitingRuns([wait, unknownRun], { beforeLegacyCutover: true }),
        ).toEqual([unknownRun]);
        await expect(db.upgrade(preserve)).rejects.toMatchObject({
          code: 'migration_failed_reconcile_before_retry',
        });
        expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0042' });
        expect(await db.blockingWaitingRuns([wait, unknownRun])).toEqual([unknownRun]);
      });
      const markerRows = 'SELECT owner_id,bot_id FROM legacy_history_bots ORDER BY owner_id';
      const committedMarkers = await sql(url, async (client) => {
        await client.query('DROP EVENT TRIGGER post_history_failure');
        return (await client.query(markerRows)).rows;
      });
      expect(committedMarkers.map(({ owner_id }) => owner_id)).toEqual([owner, otherOwner].sort());
      await deployment(url, async (db) => {
        expect((await db.upgrade(preserve)).version).toBe('0070');
        expect(await db.blockingWaitingRuns([wait, unknownRun])).toEqual([unknownRun]);
      });
      await sql(url, async (client) => {
        const after = await facts(client);
        expect(after).toEqual({
          ...before,
          messages: before.messages.map((row: Record<string, unknown>) => ({
            ...row,
            reply_run_id: null,
          })),
          conversations: before.conversations.map((row: Record<string, unknown>) => ({
            ...row,
            status: 'closed',
          })),
        });
        expect((await client.query(markerRows)).rows).toEqual(committedMarkers);
        const mapped = new Map(committedMarkers.map(({ owner_id, bot_id }) => [owner_id, bot_id]));
        const assignments = new Map(
          (await client.query('SELECT id,bot_id FROM conversations')).rows.map(({ id, bot_id }) => [
            id,
            bot_id,
          ]),
        );
        expect(assignments).toEqual(
          new Map([
            [first, mapped.get(owner)],
            [second, mapped.get(owner)],
            [third, mapped.get(otherOwner)],
          ]),
        );
        await expect(
          client.query('UPDATE conversations SET owner_id=$1,bot_id=$2 WHERE id=$3', [
            otherOwner,
            mapped.get(otherOwner),
            first,
          ]),
        ).rejects.toThrow('conversation Bot ownership is immutable');
        await expect(
          client.query(
            'UPDATE legacy_history_bots SET bot_id=gen_random_uuid() WHERE owner_id=$1',
            [owner],
          ),
        ).rejects.toMatchObject({ code: '23503' });
        await client.query("UPDATE conversations SET status='open' WHERE id=$1", [first]);
      });
      await deployment(url, async (db) => {
        expect(await db.classify()).toMatchObject({
          kind: 'unknown',
          version: '0070',
          reason: 'baseline_legacy_history_mismatch',
        });
      });
    });
  }, 120000);

  it('converges with no history on both a fresh install and an explicit empty 0041 upgrade', async () => {
    for (const upgrade of [false, true]) {
      await isolated(async (url) => {
        if (upgrade)
          await deployment(
            url,
            async (db) => expect((await db.initialize()).version).toBe('0041'),
            directory,
          );
        await deployment(url, async (db) => {
          const result = upgrade
            ? await db.upgrade({ preserveLegacyHistory: true })
            : await db.initialize();
          expect(result).toMatchObject({ kind: 'supported', version: '0070' });
        });
        await sql(url, async (client) => {
          expect((await client.query('SELECT * FROM legacy_history_bots')).rows).toEqual([]);
          expect((await client.query('SELECT * FROM personal_bots')).rows).toEqual([]);
        });
      });
    }
  }, 120000);
});
