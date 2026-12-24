import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import type { ConversationDeps } from '../../src/agent/execution/contracts.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { prepareImRunWechatReply } from '../../src/agent/execution/result/wechat-summary.js';
import { cancelConversationRun, startConversationRun } from '../../src/agent/run/public.js';
import { withOwnerTransaction, withTransaction } from '../../src/db/transaction.js';
import { createTaskApproval } from '../../src/features/approvals/public.js';
import {
  buildDeliveryIdempotencyKey,
  chargeInboundRateLimit,
  claimInboundCursorLease,
  claimNextInboundMessage,
  commitInboundPollBatch,
  createChannelBindings,
  enqueueInboundCmdReply,
  expireStaleInboundMessages,
  IM_CHAT_RATE_LIMIT_POLICY,
  IM_COMMAND_RATE_LIMIT_POLICY,
  markInboundMessageAdmittedInTx,
  readInboundAuthorizationState,
  sealWechatIlinkBinding,
  syncAcceptedInboundReplies,
  upsertInboundAuthorization,
} from '../../src/features/channels/public.js';
import {
  createContextPolicy,
  freezeImR3Context,
  insertAttempt,
  insertImConversation,
} from '../../src/features/conversations/public.js';
import { freezeRunWechat } from '../../src/features/run-result-wechat/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { createApp } from '../../src/http/app.js';
import {
  consumeApiRateLimit,
  resolveApiRateLimitPolicy,
  resolveEffectiveApiRateLimitPolicy,
} from '../../src/platform/rate-limit/api-rate-limit.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import { runChannelInboundConsumeTick } from '../../src/worker/channel-inbound.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const ORIGIN = 'http://localhost:3000';

const roleUrl = (base: string, user: string, password: string) => {
  const u = new URL(base);
  u.username = user;
  u.password = password;
  return u.toString();
};

const imOrigin = (bindingId: string, authEnabledAt: string) => ({
  authKind: 'channel_im' as const,
  channelKind: 'wechat_ilink' as const,
  bindingId,
  authEnabledAt,
});

async function seedBinding(pool: Pool, ownerId: string, peerId = `wx-${randomUUID()}`) {
  const bindingId = randomUUID();
  const ciphertext = sealWechatIlinkBinding(ownerId, bindingId, {
    origin: 'https://ilinkai.weixin.qq.com',
    token: 'tok-test',
    botId: 'bot-1',
    recipient: peerId,
    contextToken: 'ctx-initial',
  });
  await withOwnerTransaction(pool, ownerId, (c) =>
    c.query(
      `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
       VALUES ($1, $2, 'wechat_ilink', $3, $4, 'active')`,
      [bindingId, ownerId, peerId, ciphertext],
    ),
  );
  return { bindingId, peerId, ciphertext };
}

async function seedModelDefault(pool: Pool, ownerId: string) {
  const providerId = randomUUID();
  const versionId = randomUUID();
  await withOwnerTransaction(pool, ownerId, async (c) => {
    await c.query(
      `INSERT INTO model_providers (id, owner_id, name, enabled, current_version_id)
       VALUES ($1, $2, 'Test Provider', true, $3)`,
      [providerId, ownerId, versionId],
    );
    await c.query(
      `INSERT INTO model_provider_versions (id, owner_id, provider_id, base_url, credential_ciphertext)
       VALUES ($1, $2, $3, 'https://models.example.com/v1', 'enc-dummy')`,
      [versionId, ownerId, providerId],
    );
    await c.query(
      `INSERT INTO model_provider_models (provider_id, model_id) VALUES ($1, 'gpt-test')`,
      [providerId],
    );
    await c.query(
      `INSERT INTO model_provider_defaults (owner_id, provider_id, model_id) VALUES ($1, $2, 'gpt-test')`,
      [ownerId, providerId],
    );
  });
}

function makeConvDeps(pool: Pool): ConversationDeps & { close: () => Promise<void> } {
  const runDriver = createRunDriver(pool, { orphanScan: false });
  return {
    pool,
    runDriver,
    timeContext: loadTimeContext('2025a'),
    harness: {
      maxIterations: 4,
      maxTokens: 4000,
      contextPolicy: createContextPolicy({
        completionCap: 4096,
        model: 'gpt-test',
        modelWindowTokens: 128000,
      }),
    } as ConversationDeps['harness'],
    modelTransport: () =>
      ({
        async *stream() {
          yield { type: 'text', text: '测试回复' };
          yield { type: 'done' };
        },
      }) as unknown as ReturnType<NonNullable<ConversationDeps['modelTransport']>>,
    close: () => runDriver.shutdown(),
  };
}

async function seedOwnerWithBotAndBinding(
  dbPool: Pool,
  appPool: Pool,
  botConfig: Record<string, unknown> = { name: 'Alpha' },
) {
  const session = await seedAdmittedSession(dbPool);
  const ownerId = session.userId;
  const { bindingId, peerId, ciphertext } = await seedBinding(dbPool, ownerId);
  const botId = await seedPersonalBot(dbPool, ownerId, { config: botConfig });
  const auth = await upsertInboundAuthorization(appPool, ownerId, {
    enabled: true,
    expectedBindingId: bindingId,
    defaultBotId: botId,
  });
  return { session, ownerId, bindingId, peerId, ciphertext, botId, auth };
}

async function insertRun(
  client: PoolClient,
  opts: {
    ownerId: string;
    convId: string;
    content: string;
    status?: string;
    frozenContext?: Record<string, unknown>;
    goalResult?: Record<string, unknown>;
    withAttempt?: boolean;
  },
) {
  const msgId = randomUUID();
  const runId = randomUUID();
  await client.query(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content) VALUES ($1, $2, $3, 'user', $4)`,
    [msgId, opts.ownerId, opts.convId, opts.content],
  );
  await client.query(
    `INSERT INTO agent_runs (id, owner_id, conversation_id, agent_revision, mode, status, budget_max_iterations, budget_max_tokens, execution, tools_allowlist, frozen_context, input_message_id, goal_result)
     VALUES ($1, $2, $3, 'fix', 'chat', $4, 4, 1000, 'harness', '[]'::jsonb, $5::jsonb, $6, $7::jsonb)`,
    [
      runId,
      opts.ownerId,
      opts.convId,
      opts.status ?? 'done',
      JSON.stringify(opts.frozenContext ?? { authorization_revision: 'delegation/1' }),
      msgId,
      opts.goalResult ? JSON.stringify(opts.goalResult) : null,
    ],
  );
  if (opts.withAttempt) {
    await insertAttempt(client, {
      attemptId: randomUUID(),
      ownerId: opts.ownerId,
      runId,
      attemptNo: 1,
    });
  }
  return { msgId, runId };
}

async function enqueueInbound(
  workerPool: Pool,
  ownerId: string,
  bindingId: string,
  messages: Array<{ id: string; text: string; tsMs: number; ctx?: string }>,
  cursor = `c-${randomUUID()}`,
) {
  const cur = await claimInboundCursorLease(
    workerPool,
    { owner_id: ownerId, channel_kind: 'wechat_ilink', binding_id: bindingId },
    `w-${randomUUID().slice(0, 8)}`,
  );
  return commitInboundPollBatch(workerPool, cur!, {
    ok: true,
    nextCursor: cursor,
    messages: messages.map((m) => ({
      externalMessageId: m.id,
      timestampMs: m.tsMs,
      contextToken: m.ctx ?? `ctx-${m.id}`,
      kind: 'text' as const,
      text: m.text,
    })),
    drops: [],
  });
}

async function withLockBarrier(
  appPool: Pool,
  dbPool: Pool,
  ownerId: string,
  holdLock: (client: PoolClient) => Promise<void>,
  startAction: () => Promise<unknown>,
  whileBlocked?: () => Promise<void>,
): Promise<void> {
  const blocker = await appPool.connect();
  let action: Promise<unknown> | null = null;
  try {
    await blocker.query('BEGIN');
    await blocker.query(`SELECT set_config('app.current_owner_id', $1, true)`, [ownerId]);
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    await holdLock(blocker);
    action = startAction();
    let sawBlock = false;
    for (let i = 0; i < 200; i++) {
      const { rows } = await dbPool.query(
        'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [pid],
      );
      if (rows.length > 0) {
        sawBlock = true;
        break;
      }
      await Bun.sleep(15);
    }
    expect(sawBlock).toBe(true);
    if (whileBlocked) await whileBlocked();
    await blocker.query('COMMIT');
  } catch (err) {
    await blocker.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    blocker.release();
  }
  await action;
}

const countOwnerRows = async (pool: Pool, table: string, ownerId: string) =>
  (
    await pool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ${table} WHERE owner_id = $1`,
      [ownerId],
    )
  ).rows[0]!.c;

maybe('#401 Inc-4: explicit WeChat iLink inbound, commands, fencing & isolation (PG16)', () => {
  const savedEnv = {
    key: process.env.MODEL_PROVIDER_ENCRYPTION_KEY,
    auth: process.env.BETTER_AUTH_SECRET,
    origin: process.env.APP_ORIGIN,
    rlEnabled: process.env.API_RATE_LIMIT_ENABLED,
    rlMult: process.env.API_RATE_LIMIT_MULTIPLIER,
  };
  let db: IntegrationDatabase;
  let appPool: Pool;
  let workerPool: Pool;
  const tempRoles: string[] = [];

  beforeAll(async () => {
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
    process.env.APP_ORIGIN = ORIGIN;
    process.env.API_RATE_LIMIT_ENABLED = 'true';
    process.env.API_RATE_LIMIT_MULTIPLIER = '1';

    db = await createIntegrationDatabase();
    const { rows: roles } = await db.pool.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('along_app', 'along_worker')`,
    );
    if (roles.length < 2) {
      throw new Error('Precondition failed: along_app and along_worker roles must already exist');
    }
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const appRole = `tmp_inc4_app_${suffix}`;
    const wrkRole = `tmp_inc4_wrk_${suffix}`;
    const pw = randomBytes(16).toString('hex');
    // Match runtime: worker needs BYPASSRLS (PostgreSQL does not inherit BYPASSRLS via IN ROLE).
    await db.pool.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${pw}' IN ROLE along_app`);
    tempRoles.push(appRole);
    await db.pool.query(
      `CREATE ROLE ${wrkRole} LOGIN BYPASSRLS PASSWORD '${pw}' IN ROLE along_worker`,
    );
    tempRoles.push(wrkRole);
    appPool = new Pool({ connectionString: roleUrl(db.connectionString, appRole, pw), max: 6 });
    workerPool = new Pool({ connectionString: roleUrl(db.connectionString, wrkRole, pw), max: 8 });
  });

  afterAll(async () => {
    const errors: unknown[] = [];
    for (const p of [appPool, workerPool]) {
      if (p) await p.end().catch((e) => errors.push(e));
    }
    const adminPool = db?.pool;
    for (const role of [...tempRoles].reverse()) {
      await adminPool?.query(`DROP ROLE IF EXISTS ${role}`).catch((e) => errors.push(e));
    }
    await db?.close().catch((e) => errors.push(e));
    for (const [k, v] of [
      ['MODEL_PROVIDER_ENCRYPTION_KEY', savedEnv.key],
      ['BETTER_AUTH_SECRET', savedEnv.auth],
      ['APP_ORIGIN', savedEnv.origin],
      ['API_RATE_LIMIT_ENABLED', savedEnv.rlEnabled],
      ['API_RATE_LIMIT_MULTIPLIER', savedEnv.rlMult],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (errors.length > 0) throw new AggregateError(errors, 'inc-4 integration cleanup failed');
  });

  test('HTTP GET/PUT /inbound enforces session, CSRF, Origin, required binding_id (400/409), read-only Bot rejection & least privilege', async () => {
    const session = await seedAdmittedSession(db.pool);
    const ownerId = session.userId;
    const { bindingId } = await seedBinding(db.pool, ownerId);
    const botId = await seedPersonalBot(db.pool, ownerId);
    const legacyBotId = await seedPersonalBot(db.pool, ownerId, { config: { name: 'Legacy' } });
    await db.pool.query(`INSERT INTO legacy_history_bots (owner_id, bot_id) VALUES ($1, $2)`, [
      ownerId,
      legacyBotId,
    ]);
    const app = createApp({ pool: appPool, apiRateLimitEnabled: false });
    const req = (
      method: string,
      path: string,
      body?: unknown,
      extra: Record<string, string> = {},
    ) =>
      app.handle(
        new Request(`${ORIGIN}${path}`, {
          method,
          headers: {
            origin: ORIGIN,
            cookie: `better-auth.session_token=${session.token}`,
            'x-csrf-token': session.csrfToken,
            'content-type': 'application/json',
            ...extra,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
      );

    expect((await app.handle(new Request(`${ORIGIN}/api/v1/channels/wechat/inbound`))).status).toBe(
      401,
    );
    expect(
      (
        await req(
          'PUT',
          '/api/v1/channels/wechat/inbound',
          { enabled: false },
          { 'x-csrf-token': '' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await req(
          'PUT',
          '/api/v1/channels/wechat/inbound',
          { enabled: false },
          { origin: 'https://evil.test' },
        )
      ).status,
    ).toBe(403);

    const initial = (await (await req('GET', '/api/v1/channels/wechat/inbound')).json()) as {
      data: { binding_id: string; enabled: boolean; binding_status: string };
    };
    expect(initial.data).toMatchObject({
      binding_id: bindingId,
      binding_status: 'active',
      enabled: false,
    });

    expect(
      (
        await req('PUT', '/api/v1/channels/wechat/inbound', {
          enabled: true,
          binding_id: randomUUID(),
          default_bot_id: botId,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await req('PUT', '/api/v1/channels/wechat/inbound', {
          enabled: true,
          binding_id: bindingId,
          default_bot_id: legacyBotId,
        })
      ).status,
    ).toBe(400);
    expect((await req('PUT', '/api/v1/channels/wechat/inbound', { enabled: false })).status).toBe(
      400,
    );
    expect(
      (
        await req('PUT', '/api/v1/channels/wechat/inbound', {
          enabled: false,
          binding_id: randomUUID(),
        })
      ).status,
    ).toBe(409);

    const ok = await req('PUT', '/api/v1/channels/wechat/inbound', {
      enabled: true,
      binding_id: bindingId,
      default_bot_id: botId,
    });
    expect(ok.status).toBe(200);
    const okData = (await ok.json()) as {
      data: { enabled: boolean; default_bot_id: string; enabled_at: string };
    };
    expect(okData.data.enabled).toBe(true);
    expect(okData.data.default_bot_id).toBe(botId);
    expect(okData.data.enabled_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    await expect(
      withOwnerTransaction(appPool, ownerId, (c) =>
        c.query(
          `INSERT INTO channel_inbound_messages (id, owner_id, channel_kind, binding_id, external_message_id, idempotency_key, message_kind, status, admit_deadline_at)
           VALUES ($1, $2, 'wechat_ilink', $3, 'x', $4, 'text', 'received', now() + interval '1 hour')`,
          [randomUUID(), ownerId, bindingId, `k-${randomUUID()}`],
        ),
      ),
    ).rejects.toThrow();
    await expect(
      withTransaction(workerPool, (c) =>
        c.query(`UPDATE channel_inbound_authorizations SET enabled = false WHERE owner_id = $1`, [
          ownerId,
        ]),
      ),
    ).rejects.toThrow();
  });

  test('microsecond enabled_at boundary, monotonic received_at, atomic head-of-line claim, -14 needs_rebind & rebind isolation', async () => {
    const { ownerId, bindingId, auth } = await seedOwnerWithBotAndBinding(db.pool, appPool);
    const enabledMs = new Date(auth.enabled_at!).getTime();

    const b1 = await enqueueInbound(workerPool, ownerId, bindingId, [
      { id: 'old-1', text: 'backlog', tsMs: enabledMs - 10 },
      { id: 'new-1', text: '/new', tsMs: enabledMs + 5 },
      { id: 'new-2', text: 'hello', tsMs: enabledMs + 6 },
    ]);
    expect(b1).toMatchObject({ accepted: 2, dropped: 1, sessionExpired: false, staleLease: false });

    const { rows: msgs } = await db.pool.query<{ external_message_id: string; ts_us: string }>(
      `SELECT external_message_id, (EXTRACT(EPOCH FROM received_at) * 1000000)::bigint::text AS ts_us
         FROM channel_inbound_messages WHERE owner_id = $1 ORDER BY received_at ASC`,
      [ownerId],
    );
    expect(msgs.map((m) => m.external_message_id)).toEqual(['new-1', 'new-2']);
    expect(BigInt(msgs[1]!.ts_us)).toBeGreaterThan(BigInt(msgs[0]!.ts_us));

    // Atomic head-of-line claim + stale cursor token rejected.
    expect(
      (await claimNextInboundMessage(workerPool, ownerId, bindingId, 'w-a'))?.externalMessageId,
    ).toBe('new-1');
    expect(await claimNextInboundMessage(workerPool, ownerId, bindingId, 'w-b')).toBeNull();
    const cur = await claimInboundCursorLease(
      workerPool,
      { owner_id: ownerId, channel_kind: 'wechat_ilink', binding_id: bindingId },
      'w-c',
    );
    expect(
      (
        await commitInboundPollBatch(
          workerPool,
          { ...cur!, fencingToken: 'stale' },
          { ok: true, nextCursor: 'x', messages: [], drops: [] },
        )
      ).staleLease,
    ).toBe(true);

    // Exact microsecond boundary: enabled_at = .123800Z rejects .123000Z without refreshing context_token.
    const preciseIso = '2026-12-24T12:00:00.123800Z';
    await db.pool.query(
      `UPDATE channel_inbound_authorizations SET enabled_at = $2::timestamptz WHERE owner_id = $1`,
      [ownerId, preciseIso],
    );
    const beforeCipher = (
      await db.pool.query<{ credential_ciphertext: string }>(
        `SELECT credential_ciphertext FROM channel_bindings WHERE id=$1`,
        [bindingId],
      )
    ).rows[0]!.credential_ciphertext;
    const subMs = await commitInboundPollBatch(workerPool, cur!, {
      ok: true,
      nextCursor: 'sub-ms',
      messages: [
        {
          externalMessageId: 'sub-ms-drop',
          timestampMs: Date.parse('2026-12-24T12:00:00.123Z'),
          contextToken: 'bad-ctx',
          kind: 'text',
          text: 'old',
        },
      ],
      drops: [],
    });
    expect(subMs.dropped).toBe(1);
    expect(
      (
        await db.pool.query<{ credential_ciphertext: string }>(
          `SELECT credential_ciphertext FROM channel_bindings WHERE id=$1`,
          [bindingId],
        )
      ).rows[0]!.credential_ciphertext,
    ).toBe(beforeCipher);

    // -14 marks binding needs_rebind; rebind does not inherit inbound authorization or cursor.
    const expCur = await claimInboundCursorLease(
      workerPool,
      { owner_id: ownerId, channel_kind: 'wechat_ilink', binding_id: bindingId },
      'w-exp14',
    );
    expect(
      (
        await commitInboundPollBatch(workerPool, expCur!, {
          ok: false,
          kind: 'session_expired',
          failureCode: 'ilink_-14',
        })
      ).sessionExpired,
    ).toBe(true);
    expect(
      (
        await db.pool.query<{ status: string }>(`SELECT status FROM channel_bindings WHERE id=$1`, [
          bindingId,
        ])
      ).rows[0]!.status,
    ).toBe('needs_rebind');
    await createChannelBindings(appPool).remove(ownerId);
    const newBind = await seedBinding(db.pool, ownerId, 'wx-new');
    expect(await readInboundAuthorizationState(appPool, ownerId)).toMatchObject({
      binding_id: newBind.bindingId,
      enabled: false,
      default_bot_id: null,
      active_conversation_id: null,
    });
    expect(
      buildDeliveryIdempotencyKey({
        sourceKind: 'im_cmd_reply',
        inboundMessageId: 'x',
        channelKind: 'wechat_ilink',
      }),
    ).toBe('im_cmd_reply:x:wechat_ilink');
  });

  test('disable + re-enable skips old pending im_cmd_reply and im_run_reply and rejects stale received rows', async () => {
    const { ownerId, bindingId, botId, auth } = await seedOwnerWithBotAndBinding(db.pool, appPool);
    const msgId = randomUUID();
    await withOwnerTransaction(workerPool, ownerId, async (c) => {
      await c.query(
        `INSERT INTO channel_inbound_messages (id, owner_id, channel_kind, binding_id, external_message_id, idempotency_key, message_kind, status, admit_deadline_at, received_at)
         VALUES ($1, $2, 'wechat_ilink', $3, 'gen1-msg', $4, 'command', 'received', clock_timestamp() + interval '15 min', clock_timestamp())`,
        [msgId, ownerId, bindingId, `in:${msgId}`],
      );
      await enqueueInboundCmdReply(c, {
        ownerId,
        channelKind: 'wechat_ilink',
        bindingId,
        inboundMessageId: msgId,
        authEnabledAtUtc: auth.enabled_at!,
        text: 'old gen1 cmd reply',
      });
      const convId = randomUUID();
      await insertImConversation(c, { id: convId, ownerId, botId });
      const { runId } = await insertRun(c, {
        ownerId,
        convId,
        content: 'gen1 run',
        frozenContext: {
          authorization_revision: 'delegation/1',
          channelOrigin: imOrigin(bindingId, auth.enabled_at!),
        },
      });
      await freezeRunWechat(c, {
        ownerId,
        runId,
        botName: 'B',
        channelOrigin: imOrigin(bindingId, auth.enabled_at!),
      });
    });

    await upsertInboundAuthorization(appPool, ownerId, {
      enabled: false,
      expectedBindingId: bindingId,
    });
    const auth2 = await upsertInboundAuthorization(appPool, ownerId, {
      enabled: true,
      expectedBindingId: bindingId,
      defaultBotId: botId,
    });
    expect(auth2.enabled_at).not.toBe(auth.enabled_at);

    let sends = 0;
    await runUnifiedChannelDeliveryTick(workerPool, {
      send: async () => {
        sends++;
        return { status: 'accepted' };
      },
    });
    expect(sends).toBe(0);
    const { rows: dlvs } = await db.pool.query<{
      source_kind: string;
      status: string;
      failure_code: string;
    }>(
      `SELECT source_kind, status, failure_code FROM channel_deliveries WHERE owner_id = $1 ORDER BY source_kind ASC`,
      [ownerId],
    );
    expect(dlvs).toEqual([
      {
        source_kind: 'im_cmd_reply',
        status: 'skipped',
        failure_code: 'inbound_auth_generation_changed',
      },
      {
        source_kind: 'im_run_reply',
        status: 'skipped',
        failure_code: 'inbound_auth_generation_changed',
      },
    ]);

    const claim = await claimNextInboundMessage(workerPool, ownerId, bindingId, 'w-gen2');
    expect(
      await chargeInboundRateLimit(workerPool, claim!, {
        policy: IM_CHAT_RATE_LIMIT_POLICY,
        replyOnLimit: 'rl',
      }),
    ).toEqual({
      ok: false,
      reason: 'inbound_auth_revoked',
    });
  });

  test('/new, /bot, background pause control plane (im_cmd_reply delivers) & /stop scope guards', async () => {
    const {
      ownerId,
      bindingId,
      botId: botA,
      auth,
    } = await seedOwnerWithBotAndBinding(db.pool, appPool, { name: 'Alpha' });
    const botB = await seedPersonalBot(db.pool, ownerId, { config: { name: 'Beta' } });
    const convDeps = makeConvDeps(workerPool);
    try {
      await db.pool.query(
        `INSERT INTO account_background_pauses (owner_id, paused_since, paused_until, updated_at)
         VALUES ($1, clock_timestamp(), clock_timestamp() + interval '1 hour', clock_timestamp())`,
        [ownerId],
      );
      const baseTs = new Date(auth.enabled_at!).getTime() + 50;
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'c1', text: '/new', tsMs: baseTs },
        { id: 'c2', text: '/bot Beta', tsMs: baseTs + 1 },
      ]);
      await runChannelInboundConsumeTick({ pool: workerPool, rateLimitEnabled: false });
      expect(
        (await readInboundAuthorizationState(appPool, ownerId)).active_conversation_id,
      ).not.toBeNull();
      await runChannelInboundConsumeTick({ pool: workerPool, rateLimitEnabled: false });
      expect(await readInboundAuthorizationState(appPool, ownerId)).toMatchObject({
        default_bot_id: botB,
        active_conversation_id: null,
      });

      await runUnifiedChannelDeliveryTick(workerPool, {
        send: async () => ({ status: 'accepted' }),
      });
      const { rows: cmds } = await db.pool.query<{ payload_text: string; status: string }>(
        `SELECT payload_text, status FROM channel_deliveries WHERE owner_id = $1 AND source_kind = 'im_cmd_reply' ORDER BY created_at ASC`,
        [ownerId],
      );
      expect(cmds.map((r) => r.status)).toEqual(['accepted', 'accepted']);
      expect(cmds[0]!.payload_text).toContain('已开启新对话');
      expect(cmds[1]!.payload_text).toContain('Beta');

      // IM /stop must refuse non-IM Run.
      const convId = randomUUID();
      let webRunId = '';
      await withOwnerTransaction(workerPool, ownerId, async (c) => {
        await insertImConversation(c, { id: convId, ownerId, botId: botA });
        webRunId = (
          await insertRun(c, {
            ownerId,
            convId,
            content: 'web',
            status: 'running',
            withAttempt: true,
          })
        ).runId;
      });
      await expect(
        cancelConversationRun(
          convDeps,
          ownerId,
          convId,
          webRunId,
          randomUUID(),
          { idempotency_key: randomUUID(), reason: 'im_stop_command' },
          undefined,
          null,
          null,
          undefined,
          {
            channelKind: 'wechat_ilink',
            bindingId,
            authEnabledAt: auth.enabled_at!,
            verifyAndMark: async () => 'cancel',
          },
        ),
      ).rejects.toThrow(/IM \/stop cannot cancel/i);
    } finally {
      await convDeps.close();
    }
  });

  test('freezeImR3Context isolates Web turns, keeps newest 4096 safe IM rows & projects safe clarification', async () => {
    const { ownerId, bindingId, botId, auth } = await seedOwnerWithBotAndBinding(db.pool, appPool);
    const origin = imOrigin(bindingId, auth.enabled_at!);
    await withOwnerTransaction(workerPool, ownerId, async (c) => {
      const convId = randomUUID();
      await insertImConversation(c, { id: convId, ownerId, botId });
      await insertRun(c, { ownerId, convId, content: 'WEB_SECRET_TOKEN_DO_NOT_LEAK' });
      const { runId: imRun1 } = await insertRun(c, {
        ownerId,
        convId,
        content: 'IM_SAFE_TURN_1',
        frozenContext: { authorization_revision: 'delegation/1', channelOrigin: origin },
        goalResult: {
          status: 'blocked',
          outcomes: [{ description: 'need time', status: 'blocked', receipt_refs: [] }],
          clarification: { kind: 'time', question: '请问要在几点提醒你？' },
          answer: '请问要在几点提醒你？',
        },
      });
      const { msgId: imMsg2, runId: imRun2 } = await insertRun(c, {
        ownerId,
        convId,
        content: 'IM_SAFE_TURN_2',
        status: 'running',
        frozenContext: { authorization_revision: 'delegation/1', channelOrigin: origin },
      });
      const frozen = await freezeImR3Context(c, {
        ownerId,
        conversationId: convId,
        runId: imRun2,
        userMessageId: imMsg2,
        channelKind: 'wechat_ilink',
        bindingId,
        authEnabledAt: auth.enabled_at!,
      });
      expect(frozen.summary).toBeNull();
      expect(frozen.messages.map((m) => m.content)).toEqual(['IM_SAFE_TURN_1']);
      expect(JSON.stringify(frozen)).not.toContain('WEB_SECRET_TOKEN_DO_NOT_LEAK');

      const reply = await prepareImRunWechatReply(
        c,
        { ownerId, conversationId: convId, runId: imRun1 },
        '助手',
      );
      expect(reply).toContain('需要补充信息');
      expect(reply).toContain('请问要在几点提醒你？');
      expect(reply).not.toContain('receipt_refs');

      // >4096 safe IM messages keep the newest window (not the oldest 4096).
      const bigConv = randomUUID();
      await insertImConversation(c, { id: bigConv, ownerId, botId });
      await c.query(
        `WITH seq AS (
           SELECT i, gen_random_uuid() AS mid, gen_random_uuid() AS rid,
                  clock_timestamp() - make_interval(secs => (4100 - i)) AS ts
             FROM generate_series(0, 4097) AS i
         ),
         ins_m AS (
           INSERT INTO messages (id, owner_id, conversation_id, role, content, created_at)
           SELECT mid, $1, $2, 'user', 'im-seq-' || i, ts FROM seq
         )
         INSERT INTO agent_runs (id, owner_id, conversation_id, agent_revision, mode, status, budget_max_iterations, budget_max_tokens, execution, tools_allowlist, frozen_context, input_message_id, created_at)
         SELECT rid, $1, $2, 'fix', 'chat', 'done', 4, 1000, 'harness', '[]'::jsonb, $3::jsonb, mid, ts FROM seq`,
        [
          ownerId,
          bigConv,
          JSON.stringify({ authorization_revision: 'delegation/1', channelOrigin: origin }),
        ],
      );
      const { msgId: curMsg, runId: curRun } = await insertRun(c, {
        ownerId,
        convId: bigConv,
        content: 'im-cur',
        status: 'running',
        frozenContext: { authorization_revision: 'delegation/1', channelOrigin: origin },
      });
      const bigContents = (
        await freezeImR3Context(c, {
          ownerId,
          conversationId: bigConv,
          runId: curRun,
          userMessageId: curMsg,
          channelKind: 'wechat_ilink',
          bindingId,
          authEnabledAt: auth.enabled_at!,
        })
      ).messages.map((m) => m.content);
      expect(bigContents).toContain('im-seq-4097');
      expect(bigContents).not.toContain('im-seq-0');
    });
  });

  test('real /new stale lease rollback, post-lock deadline expiry, admission+replay+24h redelivery, real /stop decisions, shared rate limit & approval guard', async () => {
    const errors: Array<{ phase: string; error: unknown }> = [];
    const onError = (phase: string, error: unknown) => errors.push({ phase, error });
    const { ownerId, bindingId, botId, auth } = await seedOwnerWithBotAndBinding(db.pool, appPool, {
      name: 'Primary',
      tool_ids: [
        'get_user_prefs',
        'create_reminder',
        'list_tasks',
        'list_recurring_reminders',
        'create_recurring_reminder',
        'update_recurring_reminder',
        'cancel_recurring_reminder',
        'workspace_read',
        'feishu_docx_read',
        'remember_memory',
        'sandbox_run',
        'browser_use',
      ],
    });
    await seedModelDefault(db.pool, ownerId);
    const convDeps = makeConvDeps(workerPool);
    try {
      // 1. Real /new stale lease rollback (zero orphan conv & zero extra identity_rate_limits charge).
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'stale-new', text: '/new', tsMs: Date.now() + 1 },
      ]);
      const beforeConvs = await countOwnerRows(db.pool, 'conversations', ownerId);
      const beforeRl = (
        await db.pool.query<{ c: string }>(
          `SELECT COALESCE(SUM(count), 0)::text AS c FROM identity_rate_limits WHERE action=$1`,
          [IM_COMMAND_RATE_LIMIT_POLICY.scope],
        )
      ).rows[0]!.c;
      let claimB: Awaited<ReturnType<typeof claimNextInboundMessage>> = null;
      await withLockBarrier(
        appPool,
        db.pool,
        ownerId,
        async (c) => {
          await c.query('SELECT id FROM personal_bots WHERE id=$1 FOR UPDATE', [botId]);
        },
        () =>
          runChannelInboundConsumeTick({
            pool: workerPool,
            workerId: 'w-old',
            rateLimitEnabled: true,
            onError,
          }),
        async () => {
          await db.pool.query(
            `UPDATE channel_inbound_messages SET processing_lease_expires_at = clock_timestamp() - interval '1 second' WHERE owner_id=$1 AND external_message_id='stale-new'`,
            [ownerId],
          );
          claimB = await claimNextInboundMessage(workerPool, ownerId, bindingId, 'w-new');
          expect(claimB?.fencingToken.startsWith('w-new:')).toBe(true);
        },
      );
      expect(await countOwnerRows(db.pool, 'conversations', ownerId)).toBe(beforeConvs);
      expect(
        (
          await db.pool.query<{ c: string }>(
            `SELECT COALESCE(SUM(count), 0)::text AS c FROM identity_rate_limits WHERE action=$1`,
            [IM_COMMAND_RATE_LIMIT_POLICY.scope],
          )
        ).rows[0]!.c,
      ).toBe(beforeRl);
      await db.pool.query(
        `UPDATE channel_inbound_messages SET processing_lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1`,
        [claimB!.id],
      );
      await runChannelInboundConsumeTick({
        pool: workerPool,
        workerId: 'w-new-done',
        rateLimitEnabled: true,
        onError,
      });
      expect(
        (
          await db.pool.query<{ status: string }>(
            `SELECT status FROM channel_inbound_messages WHERE id=$1`,
            [claimB!.id],
          )
        ).rows[0]!.status,
      ).toBe('handled');

      // 2. Post-lock admit_deadline_at expiry while blocked on auth lock -> expired + wiped ciphertext + zero charge.
      const expMsgId = randomUUID();
      await withOwnerTransaction(workerPool, ownerId, (c) =>
        c.query(
          `INSERT INTO channel_inbound_messages (id, owner_id, channel_kind, binding_id, external_message_id, idempotency_key, message_kind, status, admit_deadline_at, received_at, processing_lease_owner, processing_lease_expires_at)
           VALUES ($1, $2, 'wechat_ilink', $3, 'exp-1', $4, 'text', 'processing', clock_timestamp() + interval '350 milliseconds', clock_timestamp(), 'w-exp', clock_timestamp() + interval '30 second')`,
          [expMsgId, ownerId, bindingId, `in:${expMsgId}`],
        ),
      );
      await withLockBarrier(
        appPool,
        db.pool,
        ownerId,
        async (c) => {
          await c.query(
            'SELECT binding_id FROM channel_inbound_authorizations WHERE owner_id=$1 FOR UPDATE',
            [ownerId],
          );
        },
        async () => {
          const res = await chargeInboundRateLimit(
            workerPool,
            {
              id: expMsgId,
              ownerId,
              channelKind: 'wechat_ilink',
              bindingId,
              externalMessageId: 'exp-1',
              messageKind: 'text',
              payloadCiphertext: null,
              rateLimitChargedAt: null,
              receivedAt: new Date(),
              receivedAtUtc: auth.enabled_at!,
              fencingToken: 'w-exp',
            },
            { policy: IM_COMMAND_RATE_LIMIT_POLICY, replyOnLimit: 'rl' },
          );
          expect(res).toEqual({ ok: false, reason: 'expired' });
        },
        () => Bun.sleep(450),
      );
      expect(
        (
          await db.pool.query<{
            status: string;
            payload_ciphertext: string | null;
            rate_limit_charged_at: Date | null;
          }>(
            `SELECT status, payload_ciphertext, rate_limit_charged_at FROM channel_inbound_messages WHERE id=$1`,
            [expMsgId],
          )
        ).rows[0],
      ).toEqual({ status: 'expired', payload_ciphertext: null, rate_limit_charged_at: null });

      // 3. Real startConversationRun (minimal along_worker) + merged im_run_reply + Q5 allowlist + replay + >24h redelivery.
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'adm-msg-1', text: '帮我查一下今天的日程，查完发我微信', tsMs: Date.now() + 2 },
      ]);
      await runChannelInboundConsumeTick({
        pool: workerPool,
        conversationDeps: convDeps,
        rateLimitEnabled: false,
        onError,
      });
      const adm = (
        await db.pool.query<{
          id: string;
          status: string;
          admitted_run_id: string;
          reply_delivery_id: string;
          payload_ciphertext: string | null;
          route_conversation_id: string;
        }>(
          `SELECT id, status, admitted_run_id, reply_delivery_id, payload_ciphertext, route_conversation_id FROM channel_inbound_messages WHERE owner_id=$1 AND external_message_id='adm-msg-1'`,
          [ownerId],
        )
      ).rows[0]!;
      expect(adm.status).toBe('admitted');
      expect(adm.payload_ciphertext).toBeNull();
      expect(
        (
          await db.pool.query<{ source_kind: string; id: string }>(
            `SELECT source_kind, id FROM channel_deliveries WHERE owner_id=$1 AND source_id=$2`,
            [ownerId, adm.admitted_run_id],
          )
        ).rows,
      ).toEqual([{ source_kind: 'im_run_reply', id: adm.reply_delivery_id }]);
      const allowlist = (
        await db.pool.query<{ tools_allowlist: string[] }>(
          `SELECT tools_allowlist FROM agent_runs WHERE id=$1`,
          [adm.admitted_run_id],
        )
      ).rows[0]!.tools_allowlist;
      for (const excluded of [
        'create_recurring_reminder',
        'update_recurring_reminder',
        'cancel_recurring_reminder',
        'workspace_read',
        'feishu_docx_read',
        'remember_memory',
        'sandbox_run',
        'browser_use',
      ]) {
        expect(allowlist).not.toContain(excluded);
      }

      const replayBranches: string[] = [];
      const replayRes = await startConversationRun(
        convDeps,
        ownerId,
        adm.id,
        {
          conversation_id: adm.route_conversation_id,
          raw_text: '帮我查一下今天的日程，查完发我微信',
        },
        adm.id,
        null,
        undefined,
        {
          channelOrigin: { ...imOrigin(bindingId, auth.enabled_at!), inboundMessageId: adm.id },
          channelSource: {
            channelKind: 'wechat_ilink',
            bindingId,
            authEnabledAt: auth.enabled_at!,
            inboundMessageId: adm.id,
            expectedBotId: botId,
            createConversationIfMissing: false,
            finalize: async (c, facts) => {
              replayBranches.push(facts.branch);
              await markInboundMessageAdmittedInTx(c, {
                ownerId,
                inboundMessageId: adm.id,
                runId: facts.runId,
                conversationId: facts.conversationId,
                replyDeliveryId: facts.replyDeliveryId,
              });
            },
          },
        },
      );
      expect(replayBranches).toEqual(['replay']);
      expect(replayRes.runId).toBe(adm.admitted_run_id);

      // Cross-24h purge & redelivery: admitted row stays admitted with zero duplicate Run/delivery.
      await db.pool.query(
        `DELETE FROM conversation_idempotency WHERE owner_id=$1 AND idempotency_key=$2`,
        [ownerId, adm.id],
      );
      await db.pool.query(
        `UPDATE channel_inbound_messages SET admit_deadline_at = clock_timestamp() - interval '25 hours' WHERE id=$1`,
        [adm.id],
      );
      await expireStaleInboundMessages(workerPool);
      const beforeRuns = await countOwnerRows(db.pool, 'agent_runs', ownerId);
      const beforeDlvs = await countOwnerRows(db.pool, 'channel_deliveries', ownerId);
      expect(
        (
          await enqueueInbound(workerPool, ownerId, bindingId, [
            { id: 'adm-msg-1', text: '帮我查一下今天的日程，查完发我微信', tsMs: Date.now() + 3 },
          ])
        ).accepted,
      ).toBe(0);
      await runChannelInboundConsumeTick({
        pool: workerPool,
        conversationDeps: convDeps,
        rateLimitEnabled: false,
        onError,
      });
      expect(await countOwnerRows(db.pool, 'agent_runs', ownerId)).toBe(beforeRuns);
      expect(await countOwnerRows(db.pool, 'channel_deliveries', ownerId)).toBe(beforeDlvs);
      expect(
        (
          await db.pool.query<{
            status: string;
            admitted_run_id: string;
            reply_delivery_id: string;
          }>(
            `SELECT status, admitted_run_id, reply_delivery_id FROM channel_inbound_messages WHERE id=$1`,
            [adm.id],
          )
        ).rows[0],
      ).toEqual({
        status: 'admitted',
        admitted_run_id: adm.admitted_run_id,
        reply_delivery_id: adm.reply_delivery_id,
      });

      // 4. Real Worker /stop: route switch -> 'no_action' (Run stays running); active -> cancelled; revoke barrier -> rolled back.
      const switchedConv = randomUUID();
      const otherConv = randomUUID();
      let switchedRun = '';
      await withOwnerTransaction(workerPool, ownerId, async (c) => {
        await insertImConversation(c, { id: switchedConv, ownerId, botId });
        await insertImConversation(c, { id: otherConv, ownerId, botId });
        switchedRun = (
          await insertRun(c, {
            ownerId,
            convId: switchedConv,
            content: 'im task',
            status: 'running',
            withAttempt: true,
            frozenContext: {
              authorization_revision: 'delegation/1',
              channelOrigin: imOrigin(bindingId, auth.enabled_at!),
            },
          })
        ).runId;
        await c.query(
          `UPDATE channel_inbound_authorizations SET active_conversation_id=$2 WHERE owner_id=$1`,
          [ownerId, switchedConv],
        );
      });
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'stop-sw', text: '/stop', tsMs: Date.now() + 5 },
      ]);
      await withLockBarrier(
        appPool,
        db.pool,
        ownerId,
        async (c) => {
          await c.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE', [switchedConv]);
          await c.query(
            `UPDATE channel_inbound_authorizations SET active_conversation_id=$2 WHERE owner_id=$1`,
            [ownerId, otherConv],
          );
        },
        () =>
          runChannelInboundConsumeTick({
            pool: workerPool,
            conversationDeps: convDeps,
            rateLimitEnabled: false,
            onError,
          }),
      );
      expect(
        (
          await db.pool.query<{ status: string }>(`SELECT status FROM agent_runs WHERE id=$1`, [
            switchedRun,
          ])
        ).rows[0]!.status,
      ).toBe('running');
      expect(
        (
          await db.pool.query<{ payload_text: string }>(
            `SELECT d.payload_text FROM channel_inbound_messages m JOIN channel_deliveries d ON d.id=m.reply_delivery_id WHERE m.owner_id=$1 AND m.external_message_id='stop-sw'`,
            [ownerId],
          )
        ).rows[0]!.payload_text,
      ).toContain('未停止旧任务');

      await db.pool.query(
        `UPDATE channel_inbound_authorizations SET active_conversation_id=$2 WHERE owner_id=$1`,
        [ownerId, switchedConv],
      );
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'stop-ok', text: '/stop', tsMs: Date.now() + 6 },
      ]);
      await runChannelInboundConsumeTick({
        pool: workerPool,
        conversationDeps: convDeps,
        rateLimitEnabled: false,
        onError,
      });
      expect(
        (
          await db.pool.query<{ status: string }>(`SELECT status FROM agent_runs WHERE id=$1`, [
            switchedRun,
          ])
        ).rows[0]!.status,
      ).toBe('cancelled');

      // 5. Shared Web HTTP policy + IM conversations:messages rate-limit window.
      const prevMult = process.env.API_RATE_LIMIT_MULTIPLIER;
      process.env.API_RATE_LIMIT_MULTIPLIER = String(1 / 30);
      try {
        const webEffective = resolveEffectiveApiRateLimitPolicy(
          resolveApiRateLimitPolicy('POST', '/api/v1/conversations/messages')!,
        );
        expect(webEffective.limit).toBe(1);
        await consumeApiRateLimit(db.pool, { ...webEffective, subject: ownerId });
        const sharedId = randomUUID();
        await withOwnerTransaction(workerPool, ownerId, (c) =>
          c.query(
            `INSERT INTO channel_inbound_messages (id, owner_id, channel_kind, binding_id, external_message_id, idempotency_key, message_kind, status, admit_deadline_at, received_at, processing_lease_owner, processing_lease_expires_at)
             VALUES ($1, $2, 'wechat_ilink', $3, 'shared-rl', $4, 'text', 'processing', clock_timestamp() + interval '15 min', clock_timestamp(), 'w-rl', clock_timestamp() + interval '30 second')`,
            [sharedId, ownerId, bindingId, `in:${sharedId}`],
          ),
        );
        expect(
          await chargeInboundRateLimit(
            workerPool,
            {
              id: sharedId,
              ownerId,
              channelKind: 'wechat_ilink',
              bindingId,
              externalMessageId: 'shared-rl',
              messageKind: 'text',
              payloadCiphertext: null,
              rateLimitChargedAt: null,
              receivedAt: new Date(),
              receivedAtUtc: auth.enabled_at!,
              fencingToken: 'w-rl',
            },
            { policy: IM_CHAT_RATE_LIMIT_POLICY, replyOnLimit: 'rl' },
          ),
        ).toEqual({ ok: false, reason: 'rate_limited' });
      } finally {
        if (prevMult === undefined) delete process.env.API_RATE_LIMIT_MULTIPLIER;
        else process.env.API_RATE_LIMIT_MULTIPLIER = prevMult;
      }

      // 6. Real pending approval untouched by "确认" / "同意发送", no nonexistent paths in guidance.
      await withOwnerTransaction(workerPool, ownerId, async (c) => {
        const apprConv = randomUUID();
        await insertImConversation(c, { id: apprConv, ownerId, botId });
        await createTaskApproval(c, {
          ownerId,
          conversationId: apprConv,
          fireAtUtc: new Date(Date.now() + 3_600_000).toISOString(),
          wallTime: '2027-01-01 09:00',
          timezoneId: 'Asia/Shanghai',
          fold: 0,
          foldChoice: 'none',
          offsetSeconds: 28800,
          tzdbVersion: '2025a',
          originalText: 'pay rent',
        });
      });
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'ap-1', text: '确认', tsMs: Date.now() + 10 },
        { id: 'ap-2', text: '同意发送', tsMs: Date.now() + 11 },
      ]);
      await runChannelInboundConsumeTick({
        pool: workerPool,
        conversationDeps: convDeps,
        rateLimitEnabled: false,
        onError,
      });
      await runChannelInboundConsumeTick({
        pool: workerPool,
        conversationDeps: convDeps,
        rateLimitEnabled: false,
        onError,
      });
      expect(
        (
          await db.pool.query<{ state: string }>(
            `SELECT state FROM approvals WHERE owner_id=$1 LIMIT 1`,
            [ownerId],
          )
        ).rows[0]!.state,
      ).toBe('pending');
      const { rows: guidance } = await db.pool.query<{ payload_text: string }>(
        `SELECT payload_text FROM channel_deliveries WHERE owner_id=$1 AND source_kind='im_cmd_reply' AND payload_text LIKE '%无法用于确认%'`,
        [ownerId],
      );
      expect(guidance.length).toBeGreaterThanOrEqual(2);
      for (const g of guidance) {
        expect(g.payload_text).not.toContain('/document-approvals');
        expect(g.payload_text).not.toContain('/external-action-approvals');
      }

      // 7. syncAcceptedInboundReplies flips to 'replied' ONLY after linked im_run_reply is 'accepted'.
      expect(await syncAcceptedInboundReplies(workerPool)).toBe(0);
      await db.pool.query(`UPDATE channel_deliveries SET status='accepted' WHERE id=$1`, [
        adm.reply_delivery_id,
      ]);
      expect(await syncAcceptedInboundReplies(workerPool)).toBe(1);
      expect(
        (
          await db.pool.query<{ status: string }>(
            `SELECT status FROM channel_inbound_messages WHERE id=$1`,
            [adm.id],
          )
        ).rows[0]!.status,
      ).toBe('replied');

      // 8. Dual-connection barrier: /stop blocked behind disable rolls back cancellation with zero deadlock.
      const revRun = (
        await withOwnerTransaction(workerPool, ownerId, async (c) => {
          const revConv = randomUUID();
          await insertImConversation(c, { id: revConv, ownerId, botId });
          const r = await insertRun(c, {
            ownerId,
            convId: revConv,
            content: 'rev',
            status: 'running',
            withAttempt: true,
            frozenContext: {
              authorization_revision: 'delegation/1',
              channelOrigin: imOrigin(bindingId, auth.enabled_at!),
            },
          });
          await c.query(
            `UPDATE channel_inbound_authorizations SET active_conversation_id=$2 WHERE owner_id=$1`,
            [ownerId, revConv],
          );
          return r;
        })
      ).runId;
      await enqueueInbound(workerPool, ownerId, bindingId, [
        { id: 'stop-rev', text: '/stop', tsMs: Date.now() + 20 },
      ]);
      await withLockBarrier(
        appPool,
        db.pool,
        ownerId,
        async (c) => {
          await c.query(
            `SELECT owner_id FROM channel_bindings WHERE owner_id=$1 AND status='active' FOR SHARE`,
            [ownerId],
          );
          const upd = await c.query(
            `UPDATE channel_inbound_authorizations SET enabled=false, revoked_at=clock_timestamp(), updated_at=clock_timestamp() WHERE owner_id=$1`,
            [ownerId],
          );
          expect(upd.rowCount).toBe(1);
        },
        () =>
          runChannelInboundConsumeTick({
            pool: workerPool,
            conversationDeps: convDeps,
            rateLimitEnabled: false,
            onError,
          }),
      );
      expect(
        (
          await db.pool.query<{ status: string }>(`SELECT status FROM agent_runs WHERE id=$1`, [
            revRun,
          ])
        ).rows[0]!.status,
      ).toBe('running');
      expect(
        (
          await db.pool.query<{ status: string; failure_reason: string }>(
            `SELECT status, failure_reason FROM channel_inbound_messages WHERE owner_id=$1 AND external_message_id='stop-rev'`,
            [ownerId],
          )
        ).rows[0],
      ).toEqual({ status: 'rejected', failure_reason: 'inbound_auth_revoked' });

      expect(errors).toEqual([]);
    } finally {
      await convDeps.close();
    }
  });
});
