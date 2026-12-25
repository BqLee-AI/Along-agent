import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withOwnerTransaction, withTransaction } from '../../src/db/transaction.js';
import { insertAttempt } from '../../src/features/conversations/run/repository.js';
import {
  buildDeliveryIdempotencyKey,
  createChannelBindings,
  enqueueChannelDelivery,
  sealWechatIlinkBinding,
} from '../../src/features/channels/public.js';
import {
  createProactiveService,
  readProactiveActivity,
} from '../../src/features/proactive-service/public.js';
import {
  freezeRunWechat,
  readRunWechatStatus,
} from '../../src/features/run-result-wechat/public.js';
import { listStandingTaskRunProjection } from '../../src/features/standing-tasks/projection.js';
import { createApp } from '../../src/http/app.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const CHANNELS_DIR = new URL('../../src/features/channels', import.meta.url);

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
