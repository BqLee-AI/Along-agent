import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { withOwnerTransaction, withTransaction } from '../../src/db/transaction.js';
import { insertAttempt } from '../../src/features/conversations/run/repository.js';
import {
  buildDeliveryIdempotencyKey,
  createChannelBindings,
  enqueueChannelDelivery,
  sealWechatIlinkBinding,
} from '../../src/features/channels/public.js';
import {
  addModel,
  createProvider,
  readModelGrantRevision,
  resolveSelection,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import {
  createProactiveService,
  readProactiveActivity,
} from '../../src/features/proactive-service/public.js';
import {
  freezeRunWechat,
  readRunWechatStatus,
} from '../../src/features/run-result-wechat/public.js';
import type { StandingOffice } from '../../src/features/standing-tasks/authority.js';
import { listStandingTaskRunProjection } from '../../src/features/standing-tasks/projection.js';
import { createStandingTasksService } from '../../src/features/standing-tasks/public.js';
import { createApp } from '../../src/http/app.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const MIGRATION_0092 = new URL(
  '../../../../infra/migrations/0092_cutover_legacy_wechat_deliveries.sql',
  import.meta.url,
);
const INIT_ROLES = new URL('../../../../infra/db/init-roles.sql', import.meta.url);
const CHANNELS_DIR = new URL('../../src/features/channels', import.meta.url);

function stripOuterTx(sql: string): string {
  return sql.replace(/^\s*(?:--[^\n]*\n|\s)*BEGIN\s*;/i, '').replace(/COMMIT\s*;\s*$/i, '');
}

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listTsFiles(full)));
    else if (entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

describe('channels boundary purity (static)', () => {
  test('features/channels does not contain agent tool-name blacklists or legacy news imports', async () => {
    const dir = CHANNELS_DIR.pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const files = await listTsFiles(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = await readFile(file, 'utf8');
      expect(content).not.toContain('sandbox_run');
      expect(content).not.toContain('feishu_docx_read');
      expect(content).not.toContain('workspace_');
      expect(content).not.toContain('news-briefings');
    }
  });
});

maybe('0092 legacy WeChat cutover upgrade and runtime invariants (PG16)', () => {
  const savedKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
  const savedAuth = process.env.BETTER_AUTH_SECRET;
  const savedOrigin = process.env.APP_ORIGIN;

  beforeAll(() => {
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
    process.env.APP_ORIGIN = 'http://localhost:3000';
  });

  afterAll(() => {
    if (savedKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = savedKey;
    if (savedAuth === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = savedAuth;
    if (savedOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = savedOrigin;
  });

  test('0092 aborts on fresh (<5m) sending rows, proactive sending with NULL permitted_at, missing standing wechatBindingId, and 6-column reconciliation conflict', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0092' });
    try {
      const owner = randomUUID();
      const binding = randomUUID();
      const otherBinding = randomUUID();
      await db.pool.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
        owner,
        `${owner}@cut.test`,
      ]);
      const botId = await seedPersonalBot(db.pool, owner);
      await db.pool.query(
        `INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id,credential_ciphertext)
         VALUES($1,$2,$3,'legacy-cipher')`,
        [binding, owner, `wx-${owner}`],
      );
      await db.pool.query(
        `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status,revoked_at)
         VALUES($1,$3,'wechat_ilink',$4,'ch-cipher','active',NULL),
               ($2,$3,'wechat_ilink',$5,'ch-cipher-2','revoked',clock_timestamp())`,
        [binding, otherBinding, owner, `wx-${owner}`, `wx2-${owner}`],
      );
      await db.pool.query(
        `INSERT INTO news_subscriptions(owner_id,binding_id,topics,enabled,enabled_at) VALUES($1,$2,ARRAY['ai'],true,now())`,
        [owner, binding],
      );
      const edition = randomUUID();
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
         VALUES($1,$2,$3,'2026-12-20','UTC',now(),ARRAY['ai'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [edition, owner, binding],
      );
      await db.pool.query(
        `INSERT INTO news_deliveries(edition_id,status,permitted_at) VALUES($1,'sending',clock_timestamp())`,
        [edition],
      );

      const migSql = stripOuterTx(await readFile(MIGRATION_0092, 'utf8'));
      const assertAbort = async (pattern: RegExp) => {
        const client = await db.pool.connect();
        try {
          await client.query('BEGIN');
          await expect(client.query(migSql)).rejects.toThrow(pattern);
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      };

      // 1. Fresh (<5m) news sending row.
      await assertAbort(/active legacy WeChat sending rows/);

      // 2. P2-2: proactive_deliveries row with status='sending' AND permitted_at IS NULL.
      await db.pool.query("UPDATE news_deliveries SET status='accepted' WHERE edition_id=$1", [
        edition,
      ]);
      await db.pool.query(
        `INSERT INTO proactive_service_settings(owner_id,enabled,policy,binding,wechat_binding_id)
         VALUES($1,true,'{"channel":"wechat"}'::jsonb,'{}'::jsonb,$2)`,
        [owner, binding],
      );
      const nullSendingMatter = randomUUID();
      await db.pool.query(
        `INSERT INTO proactive_matters(owner_id,id,anchor_source_id,matter_key,bot_id,conversation_id,status,consent_id,visibility,revision,result)
         VALUES($1,$2,'a-null','k-null',$3,NULL,'open',gen_random_uuid(),'timely',1,'{}'::jsonb)`,
        [owner, nullSendingMatter, botId],
      );
      await db.pool.query(
        `INSERT INTO proactive_deliveries(owner_id,matter_id,revision,binding_id,status,settings_revision,permitted_at)
         VALUES($1,$2,1,$3,'sending',1,NULL)`,
        [owner, nullSendingMatter, binding],
      );
      await assertAbort(/active legacy WeChat sending rows/);

      // 3. Invalid standing wechatBindingId.
      await db.pool.query(
        "UPDATE proactive_deliveries SET status='unknown',recorded_at=clock_timestamp() WHERE matter_id=$1",
        [nullSendingMatter],
      );
      const taskId = randomUUID();
      const runId = randomUUID();
      await db.pool.query(
        `INSERT INTO standing_tasks(owner_id,id,status,definition,authority,next_fire_at,next_slot)
         VALUES($1,$2,'paused','{}'::jsonb,'{}'::jsonb,NULL,NULL)`,
        [owner, taskId],
      );
      await db.pool.query(
        `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
         VALUES($1,$2,$3,1,1,'trial',now()+interval '1 hour',now())`,
        [owner, runId, taskId],
      );
      await db.pool.query(
        `INSERT INTO standing_task_results(owner_id,run_id,status,basis,recorded_at)
         VALUES($1,$2,'draft',decode(repeat('00',32),'hex'),now())`,
        [owner, runId],
      );
      await db.pool.query(
        `INSERT INTO standing_task_drafts(owner_id,run_id,content,digest,authority,proof)
         VALUES($1,$2,'draft'::bytea,decode(repeat('00',32),'hex'),'{}'::jsonb,'{}'::jsonb)`,
        [owner, runId],
      );
      await db.pool.query(
        `INSERT INTO standing_task_deliveries(owner_id,run_id,channel,status,due_at,recorded_at)
         VALUES($1,$2,'wechat','pending',now(),now())`,
        [owner, runId],
      );
      await assertAbort(/valid frozen wechatBindingId/);

      // 4. P2-4: 6-column reconciliation conflict (same idempotency_key, mismatched binding_id)
      // must abort 0092 and roll back the entire transaction cleanly.
      await db.pool.query('DELETE FROM standing_task_deliveries WHERE owner_id=$1 AND run_id=$2', [
        owner,
        runId,
      ]);
      const conflictEdition = randomUUID();
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
         VALUES($1,$2,$3,'2026-12-21','UTC',now(),ARRAY['ai'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [conflictEdition, owner, binding],
      );
      const conflictKey = `news:${conflictEdition}:wechat_ilink`;
      const conflictId = randomUUID();
      await db.pool.query(
        `INSERT INTO channel_deliveries(id,owner_id,channel_kind,binding_id,source_kind,source_id,idempotency_key,client_id,status,payload_text,eligible_at)
         VALUES($1,$2,'wechat_ilink',$3,'news',$4,$5,$6,'pending','',clock_timestamp())`,
        [conflictId, owner, otherBinding, conflictEdition, conflictKey, `along-dlv-${conflictId}`],
      );
      await assertAbort(/failed channel_deliveries reconciliation/);
      expect(
        (await db.pool.query("SELECT version FROM schema_migrations WHERE version='0092'")).rows,
      ).toEqual([]);
      expect(
        (await db.pool.query('SELECT binding_id FROM channel_deliveries WHERE id=$1', [conflictId]))
          .rows[0].binding_id,
      ).toBe(otherBinding);
    } finally {
      await db.close();
    }
  }, 90_000);

  test('0092 upgrades full 5-state x 4-source fixtures as non-BYPASSRLS owner, verifies 2 worker ticks, clears secrets, retargets FKs, and serves GET /news/editions under along_app RLS', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0092' });
    const management = new Pool({ connectionString: databaseUrl!, max: 1 });
    const ownerRole = `cut_own_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const appRole = `cut_app_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const workerRole = `cut_wrk_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const appPass = randomBytes(12).toString('hex');
    const workerPass = randomBytes(12).toString('hex');
    let appPool: Pool | undefined;
    let workerPool: Pool | undefined;
    try {
      const initRolesSql = await readFile(INIT_ROLES, 'utf8');
      await db.pool.query(initRolesSql);
      await db.pool.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appPass}' IN ROLE along_app`);
      await db.pool.query(
        `CREATE ROLE ${workerRole} NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS LOGIN PASSWORD '${workerPass}' IN ROLE along_worker`,
      );

      const aliceSession = await seedAdmittedSession(db.pool, { timezoneId: 'UTC' });
      const alice = aliceSession.userId;
      const binding = randomUUID();
      const revokedBinding = randomUUID();
      const aliceCipher = sealWechatIlinkBinding(alice, binding, {
        origin: 'https://ilinkai.weixin.qq.com',
        token: 'tok-alice',
        botId: 'bot-alice',
        recipient: 'wx-alice',
        contextToken: 'ctx-alice',
      });
      const botId = await seedPersonalBot(db.pool, alice);
      const convId = randomUUID();
      await db.pool.query(
        `INSERT INTO conversations (id, owner_id, bot_id, title, anchor_received_at_utc)
         VALUES ($1, $2, $3, 'Fixture', '2026-01-01T00:00:00Z')`,
        [convId, alice, botId],
      );

      // Seed active + revoked legacy bindings and an unmirrored pairing (A3: must NOT fail 0092).
      await db.pool.query(
        `INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id,credential_ciphertext,revoked_at)
         VALUES($1,$3,'wx-alice','legacy-secret',NULL),
               ($2,$3,'wx-old','legacy-old-secret',clock_timestamp())`,
        [binding, revokedBinding, alice],
      );
      await db.pool.query(
        `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status,revoked_at)
         VALUES($1,$3,'wechat_ilink','wx-alice',$4,'active',NULL),
               ($2,$3,'wechat_ilink','wx-old','revoked-ch-secret','revoked',clock_timestamp())`,
        [binding, revokedBinding, alice, aliceCipher],
      );
      await db.pool.query(
        `INSERT INTO news_wechat_pairings(owner_id,id,secret_ciphertext,expires_at)
         VALUES($1,gen_random_uuid(),'old-pair-secret',clock_timestamp()+interval '5 minutes')`,
        [alice],
      );

      // 1. News fixtures: pending, >5m sending, accepted, REAL news_deliveries.status='failed', unknown.
      await db.pool.query(
        `INSERT INTO news_subscriptions(owner_id,binding_id,topics,enabled,enabled_at) VALUES($1,$2,ARRAY['tech'],true,now())`,
        [alice, binding],
      );
      const newsPending = randomUUID();
      const newsSending = randomUUID();
      const newsAccepted = randomUUID();
      const newsFailed = randomUUID();
      const newsUnknown = randomUUID();
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items) VALUES
         ($1,$6,$7,'2026-12-19','UTC',now()-interval '1 hour',ARRAY['tech'],gen_random_uuid(),now(),'complete','[{"section":"topic","summary":"Tech update","sources":[{"name":"Src","url":"https://example.com"}]}]'::jsonb),
         ($2,$6,$7,'2026-12-18','UTC',now()-interval '1 hour',ARRAY['tech'],gen_random_uuid(),now(),'partial','[]'::jsonb),
         ($3,$6,$7,'2026-12-17','UTC',now()-interval '1 hour',ARRAY['tech'],gen_random_uuid(),now(),'complete','[]'::jsonb),
         ($4,$6,$7,'2026-12-16','UTC',now()-interval '1 hour',ARRAY['tech'],gen_random_uuid(),now(),'complete','[]'::jsonb),
         ($5,$6,$7,'2026-12-15','UTC',now()-interval '1 hour',ARRAY['tech'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [newsPending, newsSending, newsAccepted, newsFailed, newsUnknown, alice, binding],
      );
      await db.pool.query(
        `INSERT INTO news_deliveries(edition_id,status,permitted_at) VALUES
         ($1,'sending',clock_timestamp()-interval '6 minutes'),
         ($2,'accepted',clock_timestamp()-interval '1 hour'),
         ($3,'failed',clock_timestamp()-interval '1 hour'),
         ($4,'unknown',clock_timestamp()-interval '1 hour')`,
        [newsSending, newsAccepted, newsFailed, newsUnknown],
      );

      // 2. Bot run fixtures: pending, unbound, >5m sending, accepted, failed, unknown.
      const makeRun = async (status: string) => {
        const rid = randomUUID();
        await db.pool.query(
          `WITH m AS (
             INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES(gen_random_uuid(),$2,$3,'user','hi') RETURNING id
           )
           INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens,execution,input_message_id,status,frozen_context)
           SELECT $1,$2,$3,'fix','chat',4,1000,'harness',id,$4,'{"authorization_revision":"delegation/1"}'::jsonb FROM m`,
          [rid, alice, convId, status],
        );
        return rid;
      };
      const botPending = await makeRun('done');
      const botUnbound = await makeRun('done');
      const botSending = await makeRun('done');
      const botAccepted = await makeRun('done');
      const botFailed = await makeRun('done');
      const botUnknown = await makeRun('done');
      await db.pool.query(
        `INSERT INTO bot_run_wechat_deliveries(run_id,owner_id,binding_id,bot_name,status,permitted_at) VALUES
         ($1,$7,$8,'BotA','pending',NULL),
         ($2,$7,NULL,'BotA','unbound',NULL),
         ($3,$7,$8,'BotA','sending',clock_timestamp()-interval '6 minutes'),
         ($4,$7,$8,'BotA','accepted',clock_timestamp()-interval '1 hour'),
         ($5,$7,$8,'BotA','failed',clock_timestamp()-interval '1 hour'),
         ($6,$7,$8,'BotA','unknown',clock_timestamp()-interval '1 hour')`,
        [botPending, botUnbound, botSending, botAccepted, botFailed, botUnknown, alice, binding],
      );

      // 3. Standing fixtures: real active task + valid authority/proof so real
      // verifyStandingWechatDeliverySource executes end-to-end after 0092 upgrade.
      const { id: providerId } = await createProvider(db.pool, alice, 'cutover model');
      const modelId = 'cutover-model';
      await updateProvider(db.pool, alice, providerId, {
        base_url: 'https://inference.example.test/v1',
      });
      await addModel(db.pool, alice, providerId, modelId);
      const destination = await withTransaction(db.pool, async (c) => {
        const { version_id } = await resolveSelection(c, alice, {
          provider_id: providerId,
          model_id: modelId,
        });
        return { provider_id: providerId, model_id: modelId, version_id };
      });
      const destinationEpoch = randomUUID();
      await db.pool.query(
        'INSERT INTO account_memory_settings(owner_id,binding,binding_epoch) VALUES($1,$2,$3)',
        [alice, destination, destinationEpoch],
      );
      const modelGrantRevision = await withOwnerTransaction(db.pool, alice, async (c) => {
        const rev = await readModelGrantRevision(c, alice, destination);
        if (!rev) throw new Error('missing model grant revision');
        return rev;
      });
      const botRevision = (
        await db.pool.query<{ revision: number }>(
          'SELECT revision FROM personal_bots WHERE id=$1',
          [botId],
        )
      ).rows[0]!.revision;
      const standingAuthority = {
        botId,
        botRevision,
        botName: 'Cutover Bot',
        destination,
        destinationEpoch,
        modelGrantRevision,
        wechatBindingId: binding,
        office: [],
        memory: [],
      };
      const standingProof = { office: [] };
      const nextFireAt = new Date(Date.now() + 86_400_000).toISOString();
      const taskId = randomUUID();
      await db.pool.query(
        `INSERT INTO standing_tasks(owner_id,id,status,definition,authority,next_fire_at,next_slot)
         VALUES($1,$2,'active','{}'::jsonb,$3::jsonb,$4::timestamptz,$5::jsonb)`,
        [
          alice,
          taskId,
          JSON.stringify(standingAuthority),
          nextFireAt,
          JSON.stringify({ fireAt: nextFireAt, localDate: '2026-12-25' }),
        ],
      );
      const makeStanding = async (
        channel: string,
        status: string,
        options?: { permittedAgo?: string; dueAtIso?: string; retryAtIso?: string },
      ) => {
        const srun = randomUUID();
        await db.pool.query(
          `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
           VALUES($1,$2,$3,1,1,'trial',now()+interval '1 hour',now())`,
          [alice, srun, taskId],
        );
        await db.pool.query(
          `INSERT INTO standing_task_results(owner_id,run_id,status,basis,recorded_at)
           VALUES($1,$2,'draft',decode(repeat('00',32),'hex'),now())`,
          [alice, srun],
        );
        await db.pool.query(
          `INSERT INTO standing_task_drafts(owner_id,run_id,content,digest,authority,proof)
           VALUES($1,$2,'draft'::bytea,decode(repeat('00',32),'hex'),$3::jsonb,$4::jsonb)`,
          [alice, srun, JSON.stringify(standingAuthority), JSON.stringify(standingProof)],
        );
        await db.pool.query(
          `INSERT INTO standing_task_deliveries(owner_id,run_id,channel,status,due_at,retry_at,permitted_at,recorded_at)
           VALUES($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,${options?.permittedAgo ? `clock_timestamp()-interval '${options.permittedAgo}'` : 'NULL'},now())`,
          [
            alice,
            srun,
            channel,
            status,
            options?.dueAtIso ?? new Date(Date.now() - 120_000).toISOString(),
            options?.retryAtIso ?? null,
          ],
        );
        return srun;
      };
      const historicalDueAt = '2026-12-20T09:00:00.000Z';
      const historicalRetryAt = '2026-12-20T09:03:00.000Z';
      const stPending = await makeStanding('wechat', 'pending', {
        dueAtIso: historicalDueAt,
        retryAtIso: historicalRetryAt,
      });
      const stBrief = await makeStanding('brief', 'pending');
      const stSending = await makeStanding('wechat', 'sending', { permittedAgo: '6 minutes' });
      const stAccepted = await makeStanding('wechat', 'accepted', { permittedAgo: '1 hour' });
      const stFailed = await makeStanding('wechat', 'failed', { permittedAgo: '1 hour' });
      const stUnknown = await makeStanding('wechat', 'unknown', { permittedAgo: '1 hour' });

      // 4. Proactive fixtures: live pending (real valid settings/consent/snapshot) + A5 cancelled pending + >5m sending + accepted + failed + unknown.
      const aliceConsentId = randomUUID();
      await db.pool.query(
        `INSERT INTO proactive_service_settings(owner_id,enabled,consent_id,policy,binding,wechat_binding_id)
         VALUES($1,true,$2,'{"enabled":true,"document":false,"calendar":false,"memory":false,"draft":false,"channel":"wechat","ordinary":"timely"}'::jsonb,$3::jsonb,$4)`,
        [alice, aliceConsentId, JSON.stringify(destination), binding],
      );
      const matterResult = JSON.stringify({
        title: 'Cutover Matter',
        summary: 'Ready for WeChat notice',
        whyNow: 'Due now',
        citations: [],
        waitingFor: null,
        snapshot: {
          binding: destination,
          refs: [],
          memory: null,
          botRevisions: [],
          officeStamps: {},
        },
        fingerprint: 'fp',
        effectBasis: 'eb',
        timelyBasis: 'eb',
        ordinaryChoice: null,
      });
      const matterPendingLive = randomUUID();
      const matterPendingCancelled = randomUUID();
      const matterSending = randomUUID();
      const matterAccepted = randomUUID();
      const matterFailed = randomUUID();
      const matterUnknown = randomUUID();
      await db.pool.query(
        `INSERT INTO proactive_matters(owner_id,id,anchor_source_id,matter_key,bot_id,conversation_id,status,consent_id,visibility,revision,result)
         VALUES
         ($1,$2,'a1','k1',$8,$9,'open',$10,'timely',1,$11::jsonb),
         ($1,$3,'a2','k2',$8,NULL,'open',$10,'timely',2,$11::jsonb),
         ($1,$4,'a3','k3',$8,NULL,'open',$10,'timely',1,'{}'::jsonb),
         ($1,$5,'a4','k4',$8,NULL,'open',$10,'timely',1,'{}'::jsonb),
         ($1,$6,'a5','k5',$8,NULL,'open',$10,'timely',1,'{}'::jsonb),
         ($1,$7,'a6','k6',$8,NULL,'open',$10,'timely',1,'{}'::jsonb)`,
        [
          alice,
          matterPendingLive,
          matterPendingCancelled,
          matterSending,
          matterAccepted,
          matterFailed,
          matterUnknown,
          botId,
          convId,
          aliceConsentId,
          matterResult,
        ],
      );
      await db.pool.query(
        `INSERT INTO proactive_feedback(owner_id,matter_id,id,command,text,consent_id)
         VALUES($1,$2,gen_random_uuid(),'reply','wait',gen_random_uuid())`,
        [alice, matterPendingCancelled],
      );
      await db.pool.query(
        `INSERT INTO proactive_deliveries(owner_id,matter_id,revision,binding_id,status,settings_revision,eligible_at,permitted_at) VALUES
         ($1,$2,1,$8,'pending',1,clock_timestamp()-interval '2 minutes',NULL),
         ($1,$3,2,$8,'pending',1,clock_timestamp()-interval '2 minutes',NULL),
         ($1,$4,1,$8,'sending',1,clock_timestamp()-interval '10 minutes',clock_timestamp()-interval '6 minutes'),
         ($1,$5,1,$8,'accepted',1,clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour'),
         ($1,$6,1,$8,'failed',1,clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour'),
         ($1,$7,1,$8,'unknown',1,clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 hour')`,
        [
          alice,
          matterPendingLive,
          matterPendingCancelled,
          matterSending,
          matterAccepted,
          matterFailed,
          matterUnknown,
          binding,
        ],
      );

      // Run 0092 as a plain non-BYPASSRLS table owner and verify FORCE RLS restoration + idempotency.
      const touched = [
        'channel_deliveries',
        'channel_bindings',
        'channel_pairings',
        'news_wechat_bindings',
        'news_wechat_pairings',
        'news_subscriptions',
        'news_editions',
        'news_deliveries',
        'bot_run_wechat_deliveries',
        'standing_task_deliveries',
        'standing_task_drafts',
        'standing_task_runs',
        'proactive_deliveries',
        'proactive_matters',
        'proactive_feedback',
      ];
      const migSql = stripOuterTx(await readFile(MIGRATION_0092, 'utf8'));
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
        for (const tbl of touched) {
          await client.query(`ALTER TABLE ${tbl} OWNER TO ${ownerRole}`);
        }
        await client.query(`SET LOCAL ROLE ${ownerRole}`);
        await client.query(migSql);
        // Idempotent replay
        await client.query(migSql);
        await client.query('RESET ROLE');
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      // Re-run init-roles.sql and confirm narrow read-only grants survive.
      await db.pool.query(initRolesSql);

      // Assert FORCE RLS restored on every touched table.
      const rlsFlags = await db.pool.query<{ relname: string; relforcerowsecurity: boolean }>(
        `SELECT c.relname, c.relforcerowsecurity
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relname = ANY($1::text[])
          ORDER BY c.relname`,
        [touched],
      );
      expect(rlsFlags.rows.every((r) => r.relforcerowsecurity)).toBe(true);
      expect(rlsFlags.rows).toHaveLength(touched.length);

      // Assert >5m sending converged to unknown and all terminal statuses preserved by exact ID.
      const readStatus = async (sqlText: string, id: string) =>
        (await db.pool.query<{ status: string }>(sqlText, [id])).rows[0]?.status;
      expect(
        await readStatus('SELECT status FROM news_deliveries WHERE edition_id=$1', newsSending),
      ).toBe('unknown');
      expect(
        await readStatus('SELECT status FROM news_deliveries WHERE edition_id=$1', newsAccepted),
      ).toBe('accepted');
      expect(
        await readStatus('SELECT status FROM news_deliveries WHERE edition_id=$1', newsFailed),
      ).toBe('failed');
      expect(
        await readStatus('SELECT status FROM news_deliveries WHERE edition_id=$1', newsUnknown),
      ).toBe('unknown');
      expect(
        await readStatus(
          'SELECT status FROM bot_run_wechat_deliveries WHERE run_id=$1',
          botSending,
        ),
      ).toBe('unknown');
      expect(
        await readStatus(
          'SELECT status FROM bot_run_wechat_deliveries WHERE run_id=$1',
          botAccepted,
        ),
      ).toBe('accepted');
      expect(
        await readStatus('SELECT status FROM bot_run_wechat_deliveries WHERE run_id=$1', botFailed),
      ).toBe('failed');
      expect(
        await readStatus(
          'SELECT status FROM bot_run_wechat_deliveries WHERE run_id=$1',
          botUnknown,
        ),
      ).toBe('unknown');
      expect(
        await readStatus('SELECT status FROM standing_task_deliveries WHERE run_id=$1', stSending),
      ).toBe('unknown');
      expect(
        await readStatus('SELECT status FROM standing_task_deliveries WHERE run_id=$1', stAccepted),
      ).toBe('accepted');
      expect(
        await readStatus('SELECT status FROM standing_task_deliveries WHERE run_id=$1', stFailed),
      ).toBe('failed');
      expect(
        await readStatus('SELECT status FROM standing_task_deliveries WHERE run_id=$1', stUnknown),
      ).toBe('unknown');
      expect(
        await readStatus(
          'SELECT status FROM proactive_deliveries WHERE matter_id=$1',
          matterSending,
        ),
      ).toBe('unknown');
      expect(
        await readStatus(
          'SELECT status FROM proactive_deliveries WHERE matter_id=$1',
          matterAccepted,
        ),
      ).toBe('accepted');
      expect(
        await readStatus(
          'SELECT status FROM proactive_deliveries WHERE matter_id=$1',
          matterFailed,
        ),
      ).toBe('failed');
      expect(
        await readStatus(
          'SELECT status FROM proactive_deliveries WHERE matter_id=$1',
          matterUnknown,
        ),
      ).toBe('unknown');

      // Handed-over pending rows exited legacy tables; unbound/brief/terminal remained.
      expect(
        (
          await db.pool.query(
            "SELECT run_id, status FROM bot_run_wechat_deliveries WHERE status='pending'",
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await db.pool.query(
            'SELECT run_id, status FROM bot_run_wechat_deliveries WHERE run_id=$1',
            [botUnbound],
          )
        ).rows,
      ).toEqual([{ run_id: botUnbound, status: 'unbound' }]);
      expect(
        (
          await db.pool.query(
            "SELECT run_id, channel, status FROM standing_task_deliveries WHERE status='pending'",
          )
        ).rows,
      ).toEqual([{ run_id: stBrief, channel: 'brief', status: 'pending' }]);
      expect(
        (await db.pool.query("SELECT matter_id FROM proactive_deliveries WHERE status='pending'"))
          .rows,
      ).toEqual([]);

      // All 5 pending deliveries transferred into channel_deliveries with exact keys.
      const transferred = await db.pool.query<{
        source_kind: string;
        source_id: string;
        binding_id: string;
        idempotency_key: string;
        status: string;
      }>(
        'SELECT source_kind, source_id, binding_id, idempotency_key, status FROM channel_deliveries ORDER BY source_kind, source_id',
      );
      expect(transferred.rows).toHaveLength(5);
      expect(transferred.rows).toEqual(
        expect.arrayContaining([
          {
            source_kind: 'bot_run',
            source_id: botPending,
            binding_id: binding,
            idempotency_key: `bot_run:${botPending}:wechat_ilink`,
            status: 'pending',
          },
          {
            source_kind: 'news',
            source_id: newsPending,
            binding_id: binding,
            idempotency_key: `news:${newsPending}:wechat_ilink`,
            status: 'pending',
          },
          {
            source_kind: 'proactive',
            source_id: `${matterPendingLive}:1`,
            binding_id: binding,
            idempotency_key: `proactive:${matterPendingLive}:1:wechat_ilink`,
            status: 'pending',
          },
          {
            source_kind: 'proactive',
            source_id: `${matterPendingCancelled}:2`,
            binding_id: binding,
            idempotency_key: `proactive:${matterPendingCancelled}:2:wechat_ilink`,
            status: 'pending',
          },
          {
            source_kind: 'standing',
            source_id: stPending,
            binding_id: binding,
            idempotency_key: `standing:${stPending}:wechat_ilink`,
            status: 'pending',
          },
        ]),
      );

      // P2-1: standing historical retry migration keeps frozen due_at even when eligible_at=retry_at.
      const stProjBefore = await listStandingTaskRunProjection(db.pool, alice, {
        taskId,
        limit: 20,
      });
      const stItemBefore = stProjBefore.find((item) => item.id === stPending);
      expect(stItemBefore?.delivery?.dueAt).toBe(historicalDueAt);

      // A5 watermark backfilled BEFORE deleting pending proactive_deliveries.
      expect(
        (
          await db.pool.query(
            'SELECT delivery_cancelled_revision FROM proactive_matters WHERE id=$1',
            [matterPendingCancelled],
          )
        ).rows[0].delivery_cancelled_revision,
      ).toBe(2);

      // P2-4: Run 2 consecutive unified Worker ticks through REAL production
      // verifyStandingWechatDeliverySource & verifyProactiveWechatDeliverySource
      // (stubbing only external live verification and the outbound send adapter).
      const sentTexts: string[] = [];
      const standingOffice: StandingOffice = {
        listStandingSources: async () => [],
        freezeStandingSource: async () => {
          throw new Error('unexpected freezeStandingSource');
        },
        assertStandingSource: async () => undefined,
        readStandingSource: async () => {
          throw new Error('unexpected readStandingSource');
        },
        verifyStandingSource: async () => undefined,
        eligibleLocalEvidence: async () => [],
        verifyLocalEvidence: async () => true,
        verifyEvidence: async () => 'eligible',
      };
      const realStandingTasks = createStandingTasksService(db.pool, {
        office: standingOffice,
        origin: 'http://localhost:3000',
      });
      const proactiveOffice = {
        readSourceStamp: async () => 's',
        verifyLocalSourceStamps: async () => true,
        listEvidence: async () => [],
        verifyEvidence: async () => 'eligible' as const,
        verifyLocalEvidence: async () => true,
      };
      const realProactiveService = createProactiveService(db.pool, proactiveOffice, {
        readBinding: async () => destination,
      });
      for (let tick = 0; tick < 2; tick++) {
        await runUnifiedChannelDeliveryTick(db.pool, {
          batchSize: 20,
          standingTasks: realStandingTasks,
          proactiveService: realProactiveService,
          projectReply: async (_c, bindingArg) => `BOT_CUTOVER:${bindingArg.runId}`,
          send: async (_cred, _owner, _bindingId, _recipient, text) => {
            sentTexts.push(text);
            return { status: 'accepted' };
          },
        });
      }
      expect(sentTexts).toHaveLength(4);
      expect(sentTexts.some((t) => t.startsWith('Along 新闻简报 · '))).toBe(true);
      expect(sentTexts).toContain(`BOT_CUTOVER:${botPending}`);
      expect(
        sentTexts.some(
          (t) => t.startsWith('Along 已保存一份常事私人草稿。') && t.includes(`runId=${stPending}`),
        ),
      ).toBe(true);
      expect(
        sentTexts.some(
          (t) =>
            t.startsWith('Along 有一件待查看的主动事项。') &&
            t.includes(`conversation_id=${convId}`),
        ),
      ).toBe(true);
      expect(sentTexts.some((t) => t.includes(matterPendingCancelled))).toBe(false);
      expect(
        (
          await db.pool.query(
            "SELECT status FROM channel_deliveries WHERE source_kind='proactive' AND source_id=$1",
            [`${matterPendingCancelled}:2`],
          )
        ).rows[0].status,
      ).toBe('skipped');

      // A3: retired legacy ciphertexts cleared to NULL while preserving IDs.
      expect(
        (
          await db.pool.query(
            'SELECT count(*)::int AS c FROM news_wechat_bindings WHERE credential_ciphertext IS NOT NULL',
          )
        ).rows[0].c,
      ).toBe(0);
      expect(
        (
          await db.pool.query(
            'SELECT count(*)::int AS c FROM news_wechat_pairings WHERE secret_ciphertext IS NOT NULL',
          )
        ).rows[0].c,
      ).toBe(0);

      // Runtime read-only privileges on retired tables + P1-3 GET /api/v1/news/editions under along_app FORCE RLS.
      const roleUrl = (u: string, p: string) => {
        const parsed = new URL(db.connectionString);
        parsed.username = u;
        parsed.password = p;
        return parsed.toString();
      };
      appPool = new Pool({ connectionString: roleUrl(appRole, appPass), max: 2 });
      workerPool = new Pool({ connectionString: roleUrl(workerRole, workerPass), max: 2 });
      await expect(
        workerPool.query(`UPDATE news_wechat_bindings SET credential_ciphertext='x' WHERE id=$1`, [
          binding,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        workerPool.query(`UPDATE news_wechat_pairings SET secret_ciphertext='x'`),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        appPool.query(
          `INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id) VALUES(gen_random_uuid(),$1,'nope')`,
          [alice],
        ),
      ).rejects.toMatchObject({ code: '42501' });

      // P1-3: GET /api/v1/news/editions via restricted along_app connection pool + signed HTTP session.
      const bobSession = await seedAdmittedSession(db.pool, { timezoneId: 'UTC' });
      const bob = bobSession.userId;
      const appHttp = createApp({
        pool: appPool,
        tzdbVersion: 'fixture-v1',
        apiRateLimitEnabled: false,
      });
      const aliceEditionsRes = await appHttp.handle(
        new Request('http://localhost:3000/api/v1/news/editions', {
          headers: { cookie: `better-auth.session_token=${aliceSession.token}` },
        }),
      );
      expect(aliceEditionsRes.status).toBe(200);
      const aliceEditions = (
        (await aliceEditionsRes.json()) as {
          data: { items: Array<{ id: string; delivery: string }> };
        }
      ).data.items;
      expect(aliceEditions.find((item) => item.id === newsPending)?.delivery).toBe('accepted');
      expect(aliceEditions.find((item) => item.id === newsSending)?.delivery).toBe('unknown');
      expect(aliceEditions.find((item) => item.id === newsAccepted)?.delivery).toBe('accepted');
      expect(aliceEditions.find((item) => item.id === newsFailed)?.delivery).toBe('failed');
      expect(aliceEditions.find((item) => item.id === newsUnknown)?.delivery).toBe('unknown');

      const bobEditionsRes = await appHttp.handle(
        new Request('http://localhost:3000/api/v1/news/editions', {
          headers: { cookie: `better-auth.session_token=${bobSession.token}` },
        }),
      );
      expect(bobEditionsRes.status).toBe(200);
      expect(((await bobEditionsRes.json()) as { data: { items: unknown[] } }).data.items).toEqual(
        [],
      );

      // New binding present ONLY in channel_bindings works with news_subscriptions FK (no 23503).
      const bobBinding = randomUUID();
      await withOwnerTransaction(appPool, bob, async (c) => {
        await c.query(
          `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
           VALUES($1,$2,'wechat_ilink','wx-bob','bob-cipher','active')`,
          [bobBinding, bob],
        );
        await c.query(
          `INSERT INTO news_subscriptions(owner_id,binding_id,topics,enabled,enabled_at) VALUES($1,$2,ARRAY['sci'],true,now())`,
          [bob, bobBinding],
        );
      });
      expect(
        (
          await db.pool.query(
            'SELECT count(*)::int AS c FROM news_wechat_bindings WHERE owner_id=$1',
            [bob],
          )
        ).rows[0].c,
      ).toBe(0);
    } finally {
      // P2-3: nested finally cleanup without swallowing errors (matches apps/api/test/helpers/pg.ts).
      try {
        await appPool?.end();
      } finally {
        try {
          await workerPool?.end();
        } finally {
          try {
            await db.close();
          } finally {
            const dropTempRoles = async () => {
              const cleanupErrors: unknown[] = [];
              try {
                for (const role of [ownerRole, appRole, workerRole]) {
                  try {
                    await management.query(`DROP ROLE IF EXISTS "${role}"`);
                  } catch (error) {
                    cleanupErrors.push(error);
                  }
                }
              } finally {
                await management.end();
              }
              if (cleanupErrors.length > 0) {
                throw new AggregateError(
                  cleanupErrors,
                  'Failed to drop one or more temporary cutover test roles',
                );
              }
            };
            await dropTempRoles();
          }
        }
      }
    }
  }, 90_000);

  test('covers mixed bot_run+proactive scan, frozen 429 retry payload, real im_run_reply merge+worker send, paused account convergence, standing dueAt stability, and fairness', async () => {
    const db: IntegrationDatabase = await createIntegrationDatabase();
    try {
      const session = await seedAdmittedSession(db.pool, { timezoneId: 'UTC' });
      const other = await seedAdmittedSession(db.pool, { timezoneId: 'UTC' });
      const ownerId = session.userId;
      const otherId = other.userId;
      const bindingId = randomUUID();
      const otherBinding = randomUUID();
      const cipher = sealWechatIlinkBinding(ownerId, bindingId, {
        origin: 'https://ilinkai.weixin.qq.com',
        token: 't1',
        botId: 'b1',
        recipient: 'wx-1',
        contextToken: 'ctx-1',
      });
      const otherCipher = sealWechatIlinkBinding(otherId, otherBinding, {
        origin: 'https://ilinkai.weixin.qq.com',
        token: 't2',
        botId: 'b2',
        recipient: 'wx-2',
        contextToken: 'ctx-2',
      });
      await db.pool.query(
        `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status) VALUES
         ($1,$3,'wechat_ilink','wx-1',$4,'active'),
         ($2,$5,'wechat_ilink','wx-2',$6,'active')`,
        [bindingId, otherBinding, ownerId, cipher, otherId, otherCipher],
      );

      const botId = await seedPersonalBot(db.pool, ownerId);
      const convId = randomUUID();
      await db.pool.query(
        `INSERT INTO conversations (id, owner_id, bot_id, title, anchor_received_at_utc)
         VALUES ($1, $2, $3, 'Fixture', '2026-01-01T00:00:00Z')`,
        [convId, ownerId, botId],
      );

      const seedRun = async (status: 'running' | 'done') => {
        const rid = randomUUID();
        await db.pool.query(
          `WITH m AS (
             INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES(gen_random_uuid(),$2,$3,'user','req') RETURNING id
           )
           INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens,execution,input_message_id,status,frozen_context)
           SELECT $1,$2,$3,'fix','chat',4,1000,'harness',id,$4,'{"authorization_revision":"delegation/1"}'::jsonb FROM m`,
          [rid, ownerId, convId, status],
        );
        return rid;
      };

      // 1. Mixed proactive "<uuid>:<rev>" + non-terminal bot_run + terminal bot_run -> zero 22P02.
      const matterId = randomUUID();
      const proactiveConv = randomUUID();
      await db.pool.query(
        `INSERT INTO conversations (id, owner_id, bot_id, title, anchor_received_at_utc)
         VALUES ($1, $2, $3, 'Proactive', '2026-01-01T00:00:00Z')`,
        [proactiveConv, ownerId, botId],
      );
      const modelBinding = {
        provider_id: randomUUID(),
        model_id: 'm1',
        version_id: randomUUID(),
      };
      const consentId = randomUUID();
      await db.pool.query(
        `INSERT INTO proactive_service_settings(owner_id,enabled,consent_id,policy,binding,wechat_binding_id)
         VALUES($1,true,$4,'{"enabled":true,"document":false,"calendar":false,"memory":false,"draft":false,"channel":"wechat","ordinary":"timely"}'::jsonb,$2::jsonb,$3)`,
        [ownerId, JSON.stringify(modelBinding), bindingId, consentId],
      );
      await db.pool.query(
        `INSERT INTO proactive_matters(owner_id,id,anchor_source_id,matter_key,bot_id,conversation_id,status,consent_id,visibility,revision,result)
         VALUES($1,$2,'anc','mk',$3,$4,'open',$6,'timely',1,$5::jsonb)`,
        [
          ownerId,
          matterId,
          botId,
          proactiveConv,
          JSON.stringify({
            title: 'Matter',
            summary: 'S',
            whyNow: 'W',
            citations: [],
            waitingFor: null,
            snapshot: {
              binding: modelBinding,
              refs: [],
              memory: null,
              botRevisions: [],
              officeStamps: {},
            },
            fingerprint: 'fp',
            effectBasis: 'eb',
            timelyBasis: 'eb',
            ordinaryChoice: null,
          }),
          consentId,
        ],
      );
      await withOwnerTransaction(db.pool, ownerId, (client) =>
        enqueueChannelDelivery(client, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'proactive',
          sourceId: `${matterId}:1`,
          idempotencyKey: buildDeliveryIdempotencyKey({
            sourceKind: 'proactive',
            matterId,
            revision: 1,
            channelKind: 'wechat_ilink',
          }),
          payloadText: '',
          metadata: {
            matter_id: matterId,
            revision: 1,
            settings_revision: 1,
            eligible_at: new Date().toISOString(),
          },
        }),
      );
      const runningRun = await seedRun('running');
      const retryRun = await seedRun('done');
      await withOwnerTransaction(db.pool, ownerId, async (client) => {
        await freezeRunWechat(client, { ownerId, runId: runningRun, botName: 'B' });
        await freezeRunWechat(client, { ownerId, runId: retryRun, botName: 'B' });
      });

      const office = {
        readSourceStamp: async () => 's',
        verifyLocalSourceStamps: async () => true,
        listEvidence: async () => [],
        verifyEvidence: async () => 'eligible' as const,
        verifyLocalEvidence: async () => true,
      };
      const proactive = createProactiveService(db.pool, office, {
        readBinding: async () => modelBinding,
      });
      const replyId = randomUUID();
      await proactive.feedback({ ownerId, sessionId: session.sessionId }, proactiveConv, {
        id: replyId,
        command: 'reply',
        text: 'hold on',
      });
      const viewBefore = await proactive.readConversation(
        { ownerId, sessionId: session.sessionId },
        proactiveConv,
      );
      expect(viewBefore).toMatchObject({ availability: 'available', delivery: 'skipped' });
      const actBefore = await readProactiveActivity(
        db.pool,
        { ownerId, sessionId: session.sessionId, limit: 10 },
        office,
        async () => modelBinding,
      );
      expect(actBefore.find((e) => e.category === 'delivery')?.status).toBe('skipped');
      await db.pool.query(
        'UPDATE proactive_feedback SET processed_at=clock_timestamp() WHERE id=$1',
        [replyId],
      );
      const viewAfterProcessed = await proactive.readConversation(
        { ownerId, sessionId: session.sessionId },
        proactiveConv,
      );
      expect(viewAfterProcessed).toMatchObject({ availability: 'available', delivery: 'skipped' });

      // 2. Frozen 429 retry payload invariant (A7 · P0).
      let projectCalls = 0;
      const sentAttempts: { clientId: string; text: string }[] = [];
      for (let i = 1; i <= 3; i++) {
        await runUnifiedChannelDeliveryTick(db.pool, {
          proactiveService: proactive,
          projectReply: async () => {
            projectCalls++;
            return `FROZEN_ATTEMPT_${projectCalls}`;
          },
          send: async (_c, _o, _b, _r, text, clientId) => {
            sentAttempts.push({ clientId, text });
            return { status: 'failed', failureCode: 'http_429', retryable: true };
          },
        });
        if (i < 3) {
          await db.pool.query(
            `UPDATE channel_deliveries SET eligible_at = clock_timestamp() - interval '1 second'
              WHERE source_kind='bot_run' AND source_id=$1`,
            [retryRun],
          );
        }
      }
      expect(sentAttempts).toHaveLength(3);
      expect(new Set(sentAttempts.map((a) => a.clientId)).size).toBe(1);
      expect(sentAttempts.map((a) => a.text)).toEqual([
        'FROZEN_ATTEMPT_1',
        'FROZEN_ATTEMPT_1',
        'FROZEN_ATTEMPT_1',
      ]);
      expect(await readRunWechatStatus(db.pool, { ownerId, runId: retryRun })).toBe('failed');
      expect(await readRunWechatStatus(db.pool, { ownerId, runId: runningRun })).toBe('pending');

      // 3. P1-1: real production im_run_reply merge entry + real Worker 429 retry + accepted send + HTTP ?format=wechat-v1.
      const imBotId = await seedPersonalBot(db.pool, ownerId, { config: { name: 'IM Bot' } });
      const {
        rows: [imAuth],
      } = await withOwnerTransaction(db.pool, ownerId, (client) =>
        client.query<{ enabled_at_utc: string }>(
          `INSERT INTO channel_inbound_authorizations (
             owner_id, channel_kind, binding_id, enabled, default_bot_id, enabled_at
           )
           VALUES ($1, 'wechat_ilink', $2, true, $3, clock_timestamp())
           ON CONFLICT (owner_id, channel_kind, binding_id) DO UPDATE SET
             enabled = true, default_bot_id = EXCLUDED.default_bot_id, enabled_at = clock_timestamp(), revoked_at = NULL
           RETURNING to_char(enabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS enabled_at_utc`,
          [ownerId, bindingId, imBotId],
        ),
      );
      const imAuthEnabledAt = imAuth!.enabled_at_utc;
      const imRun = await seedRun('done');
      await withTransaction(db.pool, (client) =>
        insertAttempt(client, {
          ownerId,
          runId: imRun,
          attemptId: randomUUID(),
          attemptNo: 1,
        }),
      );
      await withOwnerTransaction(db.pool, ownerId, async (client) => {
        await freezeRunWechat(client, {
          ownerId,
          runId: imRun,
          botName: 'B',
          channelOrigin: {
            authKind: 'channel_im',
            channelKind: 'wechat_ilink',
            bindingId,
            authEnabledAt: imAuthEnabledAt,
          },
        });
        // Idempotent second call must not create duplicate im_run_reply or bot_run rows.
        await freezeRunWechat(client, {
          ownerId,
          runId: imRun,
          botName: 'B-renamed',
          channelOrigin: {
            authKind: 'channel_im',
            channelKind: 'wechat_ilink',
            bindingId,
            authEnabledAt: imAuthEnabledAt,
          },
        });
      });
      const imRows = await db.pool.query<{ source_kind: string; idempotency_key: string }>(
        'SELECT source_kind, idempotency_key FROM channel_deliveries WHERE source_id=$1 ORDER BY source_kind',
        [imRun],
      );
      expect(imRows.rows).toEqual([
        { source_kind: 'im_run_reply', idempotency_key: `im_run_reply:${imRun}:wechat_ilink` },
      ]);

      let imProjectCount = 0;
      const imSent: { clientId: string; text: string }[] = [];
      for (let attempt = 1; attempt <= 3; attempt++) {
        await runUnifiedChannelDeliveryTick(db.pool, {
          projectReply: async () => {
            imProjectCount++;
            return `IM_FROZEN_${imProjectCount}`;
          },
          send: async (_c, _o, _b, _r, text, clientId) => {
            imSent.push({ clientId, text });
            if (attempt === 1) {
              return { status: 'failed', failureCode: 'http_429', retryable: true };
            }
            return { status: 'accepted' };
          },
        });
        if (attempt === 1) {
          await db.pool.query(
            `UPDATE channel_deliveries SET eligible_at = clock_timestamp() - interval '1 second'
              WHERE source_kind='im_run_reply' AND source_id=$1`,
            [imRun],
          );
        }
      }
      expect(imSent).toHaveLength(2);
      expect(new Set(imSent.map((s) => s.clientId)).size).toBe(1);
      expect(imSent.map((s) => s.text)).toEqual(['IM_FROZEN_1', 'IM_FROZEN_1']);

      // Single-shot IM run exact send count = 1.
      const imSingleRun = await seedRun('done');
      await withOwnerTransaction(db.pool, ownerId, (client) =>
        freezeRunWechat(client, {
          ownerId,
          runId: imSingleRun,
          botName: 'B',
          channelOrigin: {
            authKind: 'channel_im',
            channelKind: 'wechat_ilink',
            bindingId,
            authEnabledAt: imAuthEnabledAt,
          },
        }),
      );
      let singleSendCount = 0;
      await runUnifiedChannelDeliveryTick(db.pool, {
        projectReply: async () => 'IM_SINGLE_OK',
        send: async () => {
          singleSendCount++;
          return { status: 'accepted' };
        },
      });
      expect(singleSendCount).toBe(1);

      const app = createApp({
        pool: db.pool,
        tzdbVersion: 'fixture-v1',
        apiRateLimitEnabled: false,
      });
      const cookie = `better-auth.session_token=${session.token}`;
      const runWechatRes = await app.handle(
        new Request(
          `http://localhost:3000/api/v1/conversations/${convId}/runs/${imRun}?format=wechat-v1`,
          { headers: { cookie } },
        ),
      );
      expect(runWechatRes.status).toBe(200);
      expect(
        ((await runWechatRes.json()) as { data: { wechat_delivery?: string } }).data
          .wechat_delivery,
      ).toBe('accepted');
      const runDefaultRes = await app.handle(
        new Request(`http://localhost:3000/api/v1/conversations/${convId}/runs/${imRun}`, {
          headers: { cookie },
        }),
      );
      expect(runDefaultRes.status).toBe(200);
      expect(
        ((await runDefaultRes.json()) as { data: Record<string, unknown> }).data,
      ).not.toHaveProperty('wechat_delivery');

      // 4. P2-1: standing-tasks projection preserves frozen metadata due_at across defer and 429 backoff.
      const stTask = randomUUID();
      const stRun = randomUUID();
      const frozenDueAt = '2026-12-20T08:00:00.000Z';
      await db.pool.query(
        `INSERT INTO standing_tasks(owner_id,id,status,definition,authority,next_fire_at,next_slot)
         VALUES($1,$2,'paused','{}'::jsonb,'{}'::jsonb,NULL,NULL)`,
        [ownerId, stTask],
      );
      await db.pool.query(
        `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
         VALUES($1,$2,$3,1,1,'trial',now()+interval '1 hour',now())`,
        [ownerId, stRun, stTask],
      );
      await withOwnerTransaction(db.pool, ownerId, (c) =>
        enqueueChannelDelivery(c, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'standing',
          sourceId: stRun,
          idempotencyKey: `standing:${stRun}:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date('2026-12-20T08:01:30.000Z'), // deferred +90s
          metadata: { standing_task_id: stTask, due_at: frozenDueAt },
        }),
      );
      const proj1 = await listStandingTaskRunProjection(db.pool, ownerId, { taskId: stTask });
      expect(proj1[0]?.delivery?.dueAt).toBe(frozenDueAt);
      await db.pool.query(
        `UPDATE channel_deliveries SET eligible_at='2026-12-20T08:05:00.000Z'::timestamptz, failure_code='http_429'
          WHERE source_kind='standing' AND source_id=$1`,
        [stRun],
      );
      const proj2 = await listStandingTaskRunProjection(db.pool, ownerId, { taskId: stTask });
      expect(proj2[0]?.delivery?.dueAt).toBe(frozenDueAt);
      // Clear the fixture standing delivery so it does not consume ownerId's rank-1 fairness slot below.
      await db.pool.query(
        `DELETE FROM channel_deliveries WHERE source_kind='standing' AND source_id=$1`,
        [stRun],
      );

      // 5. Fairness check: 1 owner with 10 pending news editions does not starve otherId inside batchSize=2.
      await db.pool.query(
        `INSERT INTO news_subscriptions(owner_id,binding_id,topics,enabled,enabled_at) VALUES
         ($1,$2,ARRAY['a'],true,now()),
         ($3,$4,ARRAY['b'],true,now())`,
        [ownerId, bindingId, otherId, otherBinding],
      );
      for (let d = 1; d <= 10; d++) {
        const eid = randomUUID();
        await db.pool.query(
          `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
           VALUES($1,$2,$3,$4::date,'UTC',now()-interval '1 hour',ARRAY['a'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
          [eid, ownerId, bindingId, `2026-11-${String(d).padStart(2, '0')}`],
        );
        await withOwnerTransaction(db.pool, ownerId, (c) =>
          enqueueChannelDelivery(c, {
            ownerId,
            channelKind: 'wechat_ilink',
            bindingId,
            sourceKind: 'news',
            sourceId: eid,
            idempotencyKey: `news:${eid}:wechat_ilink`,
            payloadText: '',
            eligibleAt: new Date(Date.now() - 60_000 + d),
          }),
        );
      }
      const otherEid = randomUUID();
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
         VALUES($1,$2,$3,'2026-11-20','UTC',now()-interval '1 hour',ARRAY['b'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [otherEid, otherId, otherBinding],
      );
      await withOwnerTransaction(db.pool, otherId, (c) =>
        enqueueChannelDelivery(c, {
          ownerId: otherId,
          channelKind: 'wechat_ilink',
          bindingId: otherBinding,
          sourceKind: 'news',
          sourceId: otherEid,
          idempotencyKey: `news:${otherEid}:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date(Date.now() - 10_000),
        }),
      );
      const pickedOwners: string[] = [];
      await runUnifiedChannelDeliveryTick(db.pool, {
        batchSize: 2,
        send: async (_c, owner) => {
          pickedOwners.push(owner);
          return { status: 'accepted' };
        },
      });
      expect(pickedOwners).toContain(otherId);
      expect(pickedOwners).toContain(ownerId);

      // 6. P1-2: Real account_background_pauses row converges all 4 sources + im_run_reply due pending to skipped
      // with zero external sends, and stays skipped after resuming; active owner is NOT starved.
      const pausedStandingRun = randomUUID();
      const pausedBotRun = await seedRun('done');
      const pausedImRun = await seedRun('done');
      const pausedNewsEid = randomUUID();
      const pausedMatter = randomUUID();
      await db.pool.query(
        `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
         VALUES($1,$2,$3,1,1,'trial',now()+interval '1 hour',now())`,
        [ownerId, pausedStandingRun, stTask],
      );
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
         VALUES($1,$2,$3,'2026-10-01','UTC',now()-interval '1 hour',ARRAY['a'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [pausedNewsEid, ownerId, bindingId],
      );
      await withOwnerTransaction(db.pool, ownerId, async (c) => {
        await enqueueChannelDelivery(c, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'news',
          sourceId: pausedNewsEid,
          idempotencyKey: `news:${pausedNewsEid}:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date(Date.now() - 30_000),
        });
        await freezeRunWechat(c, { ownerId, runId: pausedBotRun, botName: 'B' });
        await freezeRunWechat(c, {
          ownerId,
          runId: pausedImRun,
          botName: 'B',
          channelOrigin: {
            authKind: 'channel_im',
            channelKind: 'wechat_ilink',
            bindingId,
            authEnabledAt: imAuthEnabledAt,
          },
        });
        await enqueueChannelDelivery(c, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'standing',
          sourceId: pausedStandingRun,
          idempotencyKey: `standing:${pausedStandingRun}:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date(Date.now() - 30_000),
          metadata: {
            standing_task_id: stTask,
            due_at: new Date(Date.now() - 30_000).toISOString(),
          },
        });
        await enqueueChannelDelivery(c, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'proactive',
          sourceId: `${pausedMatter}:1`,
          idempotencyKey: `proactive:${pausedMatter}:1:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date(Date.now() - 30_000),
          metadata: {
            matter_id: pausedMatter,
            revision: 1,
            settings_revision: 1,
            eligible_at: new Date(Date.now() - 30_000).toISOString(),
          },
        });
      });
      // Seed an active otherId edition to verify paused owner does not starve active delivery.
      const activeEid = randomUUID();
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
         VALUES($1,$2,$3,'2026-10-02','UTC',now()-interval '1 hour',ARRAY['b'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [activeEid, otherId, otherBinding],
      );
      await withOwnerTransaction(db.pool, otherId, (c) =>
        enqueueChannelDelivery(c, {
          ownerId: otherId,
          channelKind: 'wechat_ilink',
          bindingId: otherBinding,
          sourceKind: 'news',
          sourceId: activeEid,
          idempotencyKey: `news:${activeEid}:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date(Date.now() - 30_000),
        }),
      );
      await db.pool.query(
        `INSERT INTO account_background_pauses(owner_id, paused_since, paused_until, resumed_at, updated_at)
         VALUES($1, clock_timestamp(), NULL, NULL, clock_timestamp())
         ON CONFLICT (owner_id) DO UPDATE SET paused_since=clock_timestamp(), paused_until=NULL, resumed_at=NULL, updated_at=clock_timestamp()`,
        [ownerId],
      );
      let pausedOwnerSends = 0;
      let activeOwnerSends = 0;
      await runUnifiedChannelDeliveryTick(db.pool, {
        batchSize: 50,
        send: async (_c, owner) => {
          if (owner === ownerId) pausedOwnerSends++;
          if (owner === otherId) activeOwnerSends++;
          return { status: 'accepted' };
        },
      });
      expect(pausedOwnerSends).toBe(0);
      expect(activeOwnerSends).toBe(1);
      const pausedStatuses = await db.pool.query<{
        source_kind: string;
        source_id: string;
        status: string;
        failure_code: string | null;
      }>(
        `SELECT source_kind, source_id, status, failure_code FROM channel_deliveries
          WHERE owner_id=$1 AND source_id = ANY($2::text[]) ORDER BY source_kind`,
        [
          ownerId,
          [pausedNewsEid, pausedBotRun, pausedImRun, pausedStandingRun, `${pausedMatter}:1`],
        ],
      );
      expect(pausedStatuses.rows).toHaveLength(5);
      for (const row of pausedStatuses.rows) {
        expect(row.status).toBe('skipped');
        expect(row.failure_code).toBe('background_paused');
      }
      // Resume pause -> re-run tick -> still zero sends.
      await db.pool.query(
        'UPDATE account_background_pauses SET resumed_at=clock_timestamp() WHERE owner_id=$1',
        [ownerId],
      );
      await runUnifiedChannelDeliveryTick(db.pool, {
        batchSize: 50,
        send: async (_c, owner) => {
          if (owner === ownerId) pausedOwnerSends++;
          return { status: 'accepted' };
        },
      });
      expect(pausedOwnerSends).toBe(0);

      // 7. Unbind prior to permit skips an explicitly pending delivery with binding_revoked and zero outbound send.
      const unbindCheckEid = randomUUID();
      await db.pool.query(
        `INSERT INTO news_editions(id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
         VALUES($1,$2,$3,'2026-10-03','UTC',now()+interval '1 minute',ARRAY['a'],gen_random_uuid(),now(),'complete','[]'::jsonb)`,
        [unbindCheckEid, ownerId, bindingId],
      );
      await withOwnerTransaction(db.pool, ownerId, (c) =>
        enqueueChannelDelivery(c, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'news',
          sourceId: unbindCheckEid,
          idempotencyKey: `news:${unbindCheckEid}:wechat_ilink`,
          payloadText: '',
          eligibleAt: new Date(Date.now() - 30_000),
        }),
      );
      expect(
        (
          await db.pool.query<{ status: string }>(
            "SELECT status FROM channel_deliveries WHERE owner_id=$1 AND source_kind='news' AND source_id=$2",
            [ownerId, unbindCheckEid],
          )
        ).rows[0]?.status,
      ).toBe('pending');
      await createChannelBindings(db.pool).remove(ownerId);
      let sendsAfterUnbind = 0;
      await runUnifiedChannelDeliveryTick(db.pool, {
        batchSize: 50,
        send: async (_c, owner) => {
          if (owner === ownerId) sendsAfterUnbind++;
          return { status: 'accepted' };
        },
      });
      expect(sendsAfterUnbind).toBe(0);
      expect(
        (
          await db.pool.query<{ status: string; failure_code: string | null }>(
            "SELECT status, failure_code FROM channel_deliveries WHERE owner_id=$1 AND source_kind='news' AND source_id=$2",
            [ownerId, unbindCheckEid],
          )
        ).rows[0],
      ).toEqual({ status: 'skipped', failure_code: 'binding_revoked' });
    } finally {
      await db.close();
    }
  }, 90_000);
});
