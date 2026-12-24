import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { deployment, sql } from './fixtures/deployment-database.js';
import { isolatedFromMigrationPrefix } from './fixtures/history-template.js';
import { copyMigrationsThrough } from './fixtures/migrations.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;
const hash = 'a'.repeat(64);

async function originalFacts(client: pg.Client) {
  return (
    await client.query(`SELECT jsonb_build_object(
    'ledger', (SELECT jsonb_agg(to_jsonb(x) ORDER BY version) FROM schema_migrations x WHERE version <= '0052'),
    'bots', (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM personal_bots x),
    'conversations', (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM conversations x),
    'messages', (SELECT jsonb_agg(jsonb_build_object('opening_display_content', null, 'reply_run_id', null) || to_jsonb(x) ORDER BY id) FROM messages x),
    'runs', (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM agent_runs x),
    'approvals', (SELECT jsonb_agg(jsonb_build_object('decided_at', null) || to_jsonb(x) ORDER BY id) FROM approvals x),
    'tasks', (SELECT jsonb_agg(jsonb_build_object('series_id',null,'series_revision',null,'series_slot_key',null) || to_jsonb(x) ORDER BY id) FROM tasks x),
    'outbox', (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM outbox x),
    'tool_invocations', (SELECT jsonb_agg(to_jsonb(x) ORDER BY invocation_id) FROM tool_invocations x),
    'identity_mail', (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM identity_mail_deliveries x),
    'news', (SELECT jsonb_agg(to_jsonb(x) ORDER BY edition_id) FROM news_deliveries x),
    'wechat_bindings', (SELECT jsonb_agg(to_jsonb(x) ORDER BY id) FROM news_wechat_bindings x),
    'wechat_deliveries', (SELECT jsonb_agg(to_jsonb(x) ORDER BY run_id) FROM bot_run_wechat_deliveries x)
  ) AS facts`)
  ).rows[0].facts;
}

// 0092 (A3) retires legacy news_wechat_bindings.credential_ciphertext to NULL after
// preserving the live credential in channel_bindings.
function retiredWechatBindings(before: Record<string, unknown>) {
  return {
    ...before,
    wechat_bindings: (before.wechat_bindings as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      credential_ciphertext: null,
    })),
  };
}

async function seedOldDatabase(client: pg.Client) {
  const owner = randomUUID();
  const bot = randomUUID();
  const conversation = randomUUID();
  const run = randomUUID();
  const message = randomUUID();
  const invocation = randomUUID();
  const approval = randomUUID();
  const task = randomUUID();
  const command = randomUUID();
  const challenge = randomUUID();
  const mail = randomUUID();
  const binding = randomUUID();
  const edition = randomUUID();
  await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
    owner,
    `${owner}@test.invalid`,
  ]);
  await client.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
    bot,
    owner,
    {
      name: 'Existing Bot',
      introduction: '',
      role: '',
      instructions: '',
      model_selection: null,
      tool_ids: [],
      workspace_ids: [],
    },
  ]);
  await client.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
    conversation,
    owner,
    bot,
  ]);
  await client.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','historical input')",
    [message, owner, conversation],
  );
  await client.query(
    `INSERT INTO agent_runs(id,owner_id,conversation_id,input_message_id,agent_revision,mode,budget_max_iterations,budget_max_tokens)
    VALUES($1,$2,$3,$4,'historical','chat',3,100)`,
    [run, owner, conversation, message],
  );
  await client.query(
    `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,state)
    VALUES($1,$2,$3,$4,'historical-call',$5,'historical-request','send',$6,2,'non_transactional','{}','unknown')`,
    [invocation, owner, conversation, run, randomUUID(), hash],
  );
  await client.query(
    `INSERT INTO approvals(id,owner_id,conversation_id,original_text,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version,presentation_hash,presentation_version,expires_at)
    VALUES($1,$2,$3,'historical approval','2035-02-03 01:00Z','2035-02-03 09:00','Asia/Shanghai',28800,'legacy-tzdb','original-hash','v1','2035-02-02 01:00Z')`,
    [approval, owner, conversation],
  );
  await client.query(
    `INSERT INTO tasks(id,owner_id,source_approval_id,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version,original_note)
    VALUES($1,$2,$3,'2035-02-03 01:00Z','2035-02-03 09:00','Asia/Shanghai',28800,'legacy-tzdb','existing reminder')`,
    [task, owner, approval],
  );
  await client.query(
    `INSERT INTO outbox(id,owner_id,task_id,expected_state_version,command,idempotency_key,status)
    VALUES($1,$2,$3,1,'{}','historical-reminder-command','acked_unknown')`,
    [command, owner, task],
  );
  await client.query(
    `INSERT INTO identity_challenges(id,purpose,token_digest,token_key_id,user_id,lookup_digest,lookup_key_id,generation,contact_revision,created_at,expires_at)
    VALUES($1,'reset_password',decode($2,'hex'),'old-key',$3,decode($2,'hex'),'old-key',1,1,'2035-02-01','2035-02-02')`,
    [challenge, hash, owner],
  );
  await client.query(
    `INSERT INTO identity_mail_deliveries(id,challenge_id,generation,purpose,status,created_at,updated_at)
    VALUES($1,$2,1,'reset_password','submitting','2035-02-01','2035-02-01')`,
    [mail, challenge],
  );
  await client.query(
    `INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id,credential_ciphertext)
    VALUES($1,$2,'old-recipient','old-ciphertext')`,
    [binding, owner],
  );
  await client.query(
    `INSERT INTO bot_run_wechat_deliveries(run_id,owner_id,binding_id,bot_name,status,permitted_at)
    VALUES($1,$2,$3,'Existing Bot','unknown','2035-02-01')`,
    [run, owner, binding],
  );
  await client.query(
    `INSERT INTO news_subscriptions(owner_id,binding_id,topics,enabled,enabled_at)
    VALUES($1,$2,ARRAY['world'],true,'2035-02-01')`,
    [owner, binding],
  );
  await client.query(
    `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until)
    VALUES($1,$2,$3,'2035-02-01','UTC','2035-02-01',ARRAY['world'],$4,'2035-02-02')`,
    [edition, owner, binding, randomUUID()],
  );
  await client.query("INSERT INTO news_deliveries(edition_id,status) VALUES($1,'unknown')", [
    edition,
  ]);
  return { owner, bot, conversation, run, message, invocation, command, task, mail, edition };
}

databaseTests('0053–0055 event cutover against isolated PG16', () => {
  const admin = new pg.Pool({ connectionString, max: 1 });
  let oldDirectory: string;

  beforeAll(async () => {
    expect(
      (await admin.query("SELECT current_setting('server_version_num')::int / 10000 AS major"))
        .rows[0].major,
    ).toBe(16);
    oldDirectory = await mkdtemp(join(tmpdir(), 'event-inbox-0052-'));
    await copyMigrationsThrough(oldDirectory, '0052');
  });

  afterAll(async () => {
    await admin.end();
    if (oldDirectory) await rm(oldDirectory, { recursive: true, force: true });
  });

  async function from0052(use: (url: string) => Promise<void>) {
    await isolatedFromMigrationPrefix(
      connectionString!,
      {
        migrationsDirectory: oldDirectory,
        expectedVersion: '0052',
        databasePrefix: 'event_inbox',
      },
      use,
    );
  }

  it('upgrades existing facts with zero backfill and inventories each handoff state without writes', async () => {
    await from0052(async (url) => {
      const { ids, before } = await sql(url, async (client) => ({
        ids: await seedOldDatabase(client),
        before: await originalFacts(client),
      }));
      const { owner, conversation, run, invocation, command, task, mail, edition } = ids;
      const inventory = {
        runsRequiringReview: [{ id: run, status: 'running' }],
        unknownEffects: {
          toolInvocations: [{ invocation_id: invocation, run_id: run, state: 'unknown' }],
          reminderCommands: [{ id: command, task_id: task, status: 'acked_unknown' }],
          identityMail: [{ id: mail, status: 'submitting' }],
          news: [{ edition_id: edition, status: 'unknown' }],
          followupNotices: [],
        },
        events: [],
        followups: [],
        followupResults: [],
      };
      await deployment(url, async (db) => {
        expect(await db.classify()).toEqual({
          kind: 'supported',
          version: '0052',
          reason: 'explicit_upgrade_required',
        });
        expect(await db.inspectEventCutover('0052')).toEqual({ version: '0052', ...inventory });
        await expect(db.initialize()).rejects.toMatchObject({ code: 'explicit_upgrade_required' });
        expect((await db.upgrade()).version).toBe('0098');
        expect(await db.inspectEventCutover('0055')).toEqual({ version: '0055', ...inventory });
      });
      const queued = randomUUID();
      const handed = randomUUID();
      const rejected = randomUUID();
      await sql(url, async (client) => {
        expect(await originalFacts(client)).toEqual(retiredWechatBindings(before));
        const activeBindings = await client.query(
          `SELECT id, owner_id, channel_kind, platform_user_id, credential_ciphertext FROM channel_bindings`,
        );
        expect(activeBindings.rows).toEqual([
          {
            id: before.wechat_bindings[0].id,
            owner_id: owner,
            channel_kind: 'wechat_ilink',
            platform_user_id: 'old-recipient',
            credential_ciphertext: 'old-ciphertext',
          },
        ]);
        const versions = await client.query(
          "SELECT version FROM schema_migrations WHERE version > '0052' ORDER BY version",
        );
        expect(versions.rows.map(({ version }) => version)).toEqual([
          '0053',
          '0054',
          '0055',
          '0056',
          '0057',
          '0058',
          '0059',
          '0060',
          '0061',
          '0062',
          '0063',
          '0064',
          '0065',
          '0066',
          '0067',
          '0068',
          '0069',
          '0070',
          '0071',
          '0072',
          '0073',
          '0074',
          '0075',
          '0076',
          '0077',
          '0078',
          '0079',
          '0080',
          '0081',
          '0082',
          '0083',
          '0084',
          '0085',
          '0086',
          '0087',
          '0088',
          '0089',
          '0090',
          '0091',
          '0092',
          '0093',
          '0094',
          '0095',
          '0096',
          '0097',
          '0098',
        ]);
        await client.query(
          `INSERT INTO agent_event_inbox(id,owner_id,conversation_id,source,source_key,payload_hash,run_id,handed_off_at,rejected_at,rejection_reason)
          VALUES ($1,$4,$5,'chat','queued',$7,NULL,NULL,NULL,NULL),
                 ($2,$4,$5,'chat','handed',$7,$6,now(),NULL,NULL),
                 ($3,$4,$5,'chat','rejected',$7,NULL,NULL,now(),'fixture')`,
          [queued, handed, rejected, owner, conversation, run, hash],
        );
        await client.query(`CREATE FUNCTION event_cutover_reject_restart_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'restart attempted DDL'; END; $$;
          CREATE EVENT TRIGGER event_cutover_restart_readonly ON ddl_command_start EXECUTE FUNCTION event_cutover_reject_restart_ddl()`);
      });
      const expectedEvents = [
        { id: queued, source: 'chat', run_id: null, run_status: null, state: 'unhanded' },
        { id: handed, source: 'chat', run_id: run, run_status: 'running', state: 'handed_off' },
        { id: rejected, source: 'chat', run_id: null, run_status: null, state: 'rejected' },
      ].sort((left, right) => left.id.localeCompare(right.id));
      for (let restart = 0; restart < 2; restart++) {
        await deployment(url, async (db) => {
          expect((await db.initialize()).version).toBe('0098');
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.inspectEventCutover('0055')).toEqual({
            version: '0055',
            ...inventory,
            events: expectedEvents,
          });
        });
      }
      await sql(url, async (client) =>
        expect(await originalFacts(client)).toEqual(retiredWechatBindings(before)),
      );
    });
  }, 90_000);

  it('rolls back a DDL failure and leaves committed facts intact for explicit retry', async () => {
    await from0052(async (url) => {
      const before = await sql(url, async (client) => {
        await seedOldDatabase(client);
        await client.query(`CREATE FUNCTION reject_0053_index() RETURNS event_trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF to_regclass('public.agent_event_inbox') IS NOT NULL THEN
              RAISE EXCEPTION '0053 failed after creating its inbox table';
            END IF;
          END; $$;
          CREATE EVENT TRIGGER cutover_index_failure ON ddl_command_start WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION reject_0053_index()`);
        return originalFacts(client);
      });
      await deployment(url, async (db) => {
        await expect(db.upgrade()).rejects.toMatchObject({
          code: 'migration_failed_reconcile_before_retry',
        });
        expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0052' });
      });
      await sql(url, async (client) => {
        const { rows } =
          await client.query(`SELECT to_regclass('public.agent_event_inbox') AS inbox,
          to_regclass('public.conversations_inbox_owner_key') AS conversation_scope,
          to_regclass('public.agent_runs_inbox_scope_key') AS run_scope,
          (SELECT max(version) FROM schema_migrations) AS version`);
        expect(rows).toEqual([
          { inbox: null, conversation_scope: null, run_scope: null, version: '0052' },
        ]);
        expect(await originalFacts(client)).toEqual(before);
        await client.query('DROP EVENT TRIGGER cutover_index_failure');
      });
      await deployment(url, async (db) => expect((await db.upgrade()).version).toBe('0098'));
      await sql(url, async (client) =>
        expect(await originalFacts(client)).toEqual(retiredWechatBindings(before)),
      );
    });
  }, 90_000);

  it('refuses unstamped or forged versions and rejects structural drift with a valid ledger', async () => {
    await from0052(async (url) => {
      await sql(url, (client) =>
        client.query(
          'ALTER TABLE conversations ADD CONSTRAINT conversations_inbox_owner_key UNIQUE (id,owner_id)',
        ),
      );
      await deployment(url, async (db) => {
        expect(await db.classify()).toEqual({
          kind: 'unknown',
          version: '0052',
          reason: 'baseline_unstamped_migration_objects',
        });
        await expect(db.upgrade()).rejects.toMatchObject({ code: 'unsupported_upgrade_source' });
      });
      await sql(url, (client) =>
        client.query(`ALTER TABLE conversations DROP CONSTRAINT conversations_inbox_owner_key;
        INSERT INTO schema_migrations(version) VALUES ('0053')`),
      );
      await deployment(url, async (db) =>
        expect(await db.classify()).toMatchObject({ kind: 'unknown', version: '0053' }),
      );
      await sql(url, (client) =>
        client.query("DELETE FROM schema_migrations WHERE version='0053'"),
      );
      await deployment(url, async (db) => expect((await db.upgrade()).version).toBe('0098'));
      await sql(url, (client) =>
        client.query(`ALTER TABLE agent_followups DROP CONSTRAINT agent_followups_check;
        ALTER TABLE agent_followups ADD CONSTRAINT agent_followups_check CHECK (expires_at >= due_at)`),
      );
      await deployment(url, async (db) =>
        expect(await db.classify()).toMatchObject({
          kind: 'unknown',
          version: '0098',
          reason: 'baseline_additional_constraints_mismatch',
        }),
      );
      await sql(url, (client) =>
        client.query(`ALTER TABLE agent_followups DROP CONSTRAINT agent_followups_check;
        ALTER TABLE agent_followups ADD CONSTRAINT agent_followups_check CHECK (expires_at > due_at);
        DROP INDEX agent_followup_results_pending;
        CREATE INDEX agent_followup_results_pending ON agent_followup_results (recorded_at, followup_id)
        WHERE delivery_status='unknown'`),
      );
      await deployment(url, async (db) =>
        expect(await db.classify()).toMatchObject({
          kind: 'unknown',
          version: '0098',
          reason: 'baseline_additional_indexes_mismatch',
        }),
      );
    });
  }, 90_000);
});
