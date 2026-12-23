import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { httpStatusForError } from '@along/contracts';
import { fixtureBotConfig } from '../helpers/bot-conversation.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import {
  consumeApiRateLimitWithClient,
  resolveEffectiveApiRateLimitPolicy,
} from '../../src/platform/rate-limit/api-rate-limit.js';
import { credentialKey, encryptCredential } from '../../src/platform/crypto/index.js';
import {
  buildDeliveryIdempotencyKey,
  createChannelBindings,
  createWechatIlinkProvider,
  deliverOneChannelItem,
  enqueueChannelDelivery,
  recoverTimedOutChannelDeliveries,
  rotateChannelCredentials,
  runChannelDeliveryTick,
  sealWechatIlinkBinding,
  sealWechatIlinkPairing,
  type ChannelDeliveryCandidate,
  type DeliverChannelOptions,
} from '../../src/features/channels/public.js';
import {
  admitTestUser,
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const INIT_ROLES = new URL('../../../../infra/db/init-roles.sql', import.meta.url);
const CRASH_WORKER = fileURLToPath(new URL('./channels-permit-crash-worker.ts', import.meta.url));

const allowSource: DeliverChannelOptions['verifySource'] = async () => ({ ok: true });

maybe('channels delivery engine, bindings, rate limit and rotation (PG16)', () => {
  let db: IntegrationDatabase;
  let appPool: Pool;
  let workerPool: Pool;
  const savedKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
  const savedRing = process.env.APP_CREDENTIAL_KEYRING_JSON;
  const savedAuth = process.env.BETTER_AUTH_SECRET;
  const savedOrigin = process.env.APP_ORIGIN;
  const appRole = `ch_app_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const workerRole = `ch_wrk_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const appPass = randomBytes(16).toString('hex');
  const workerPass = randomBytes(16).toString('hex');

  function roleUrl(user: string, pass: string) {
    const parsed = new URL(db.connectionString);
    parsed.username = user;
    parsed.password = pass;
    return parsed.toString();
  }

  async function seedOwnerWithBinding(recipient = `wx-${randomUUID()}`) {
    const owner = randomUUID();
    const bindingId = randomUUID();
    await db.pool.query('INSERT INTO users (id, auth_email) VALUES ($1, $2)', [
      owner,
      `${owner}@ch.test`,
    ]);
    await admitTestUser(db.pool, owner);
    const ciphertext = sealWechatIlinkBinding(owner, bindingId, {
      origin: 'https://ilinkai.weixin.qq.com',
      token: 'tok-ok',
      botId: 'bot-1',
      recipient,
      contextToken: 'ctx-ok',
    });
    await withOwnerTransaction(appPool, owner, async (client) => {
      await client.query(
        `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
         VALUES ($1, $2, 'wechat_ilink', $3, $4, 'active')`,
        [bindingId, owner, recipient, ciphertext],
      );
      await client.query(
        `INSERT INTO news_wechat_bindings (id, owner_id, platform_user_id, credential_ciphertext)
         VALUES ($1, $2, $3, $4)`,
        [bindingId, owner, recipient, ciphertext],
      );
    });
    return { owner, bindingId, recipient };
  }

  async function enqueueOne(
    owner: string,
    bindingId: string,
    sourceKind: ChannelDeliveryCandidate['source_kind'],
    opts: { expiresAt?: Date; idempotencyKey?: string; payloadText?: string } = {},
  ): Promise<ChannelDeliveryCandidate & { client_id: string }> {
    const sourceId = randomUUID();
    const key =
      opts.idempotencyKey ??
      buildDeliveryIdempotencyKey({
        sourceKind: 'news',
        editionId: sourceId,
        channelKind: 'wechat_ilink',
      });
    const inserted = await withOwnerTransaction(appPool, owner, (client) =>
      enqueueChannelDelivery(client, {
        ownerId: owner,
        channelKind: 'wechat_ilink',
        bindingId,
        sourceKind,
        sourceId,
        idempotencyKey: key,
        payloadText: opts.payloadText ?? 'payload',
        ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
      }),
    );
    return {
      id: inserted.id,
      owner_id: owner,
      channel_kind: 'wechat_ilink',
      binding_id: bindingId,
      source_kind: sourceKind,
      source_id: sourceId,
      client_id: inserted.client_id,
    };
  }

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    delete process.env.APP_CREDENTIAL_KEYRING_JSON;
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
    process.env.APP_ORIGIN = 'http://localhost:3000';

    await db.pool.query(await readFile(INIT_ROLES, 'utf8'));
    await db.pool.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appPass}' IN ROLE along_app`);
    await db.pool.query(
      `CREATE ROLE ${workerRole} NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS LOGIN PASSWORD '${workerPass}' IN ROLE along_worker`,
    );
    appPool = new Pool({ connectionString: roleUrl(appRole, appPass), max: 4 });
    workerPool = new Pool({ connectionString: roleUrl(workerRole, workerPass), max: 6 });
  }, 90_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await db?.pool?.query(`DROP ROLE IF EXISTS ${appRole}, ${workerRole}`).catch(() => undefined);
    await db?.close();
    if (savedKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = savedKey;
    if (savedRing === undefined) delete process.env.APP_CREDENTIAL_KEYRING_JSON;
    else process.env.APP_CREDENTIAL_KEYRING_JSON = savedRing;
    if (savedAuth === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = savedAuth;
    if (savedOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = savedOrigin;
  }, 30_000);

  test('P1-1: unreadable 429 body converges to unknown via deliverOneChannelItem and never retries', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();
    const candidate = await enqueueOne(owner, bindingId, 'news');
    const adapter = createWechatIlinkProvider(async () => {
      const response = new Response(null, { status: 429 });
      Object.defineProperty(response, 'text', {
        value: async () => {
          throw new Error('reset during body read');
        },
      });
      return response;
    });
    const status = await deliverOneChannelItem(workerPool, candidate, {
      verifySource: allowSource,
      send: adapter.send,
    });
    expect(status).toBe('unknown');
    const row = (
      await workerPool.query(
        'SELECT status, failure_code, attempt_count FROM channel_deliveries WHERE id=$1',
        [candidate.id],
      )
    ).rows[0];
    expect(row).toEqual({
      status: 'unknown',
      failure_code: 'ambiguous_http_429',
      attempt_count: 1,
    });
  }, 90_000);

  test('P1-2: requires verifySource, rejects drifted candidate identity, skips inactive owner before verifySource', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();
    const candidate = await enqueueOne(owner, bindingId, 'news');

    // Missing verifySource fails closed at runtime.
    await expect(
      deliverOneChannelItem(workerPool, candidate, {} as DeliverChannelOptions),
    ).rejects.toThrow('verifySource fence is required');

    // Drifted source_id / channel_kind must refuse to permit or send.
    let sends = 0;
    const drifted = await deliverOneChannelItem(
      workerPool,
      { ...candidate, source_id: randomUUID(), channel_kind: 'feishu_bot' },
      {
        verifySource: allowSource,
        send: async () => {
          sends++;
          return { status: 'accepted', receiptId: 'x' };
        },
      },
    );
    expect(drifted).toBeNull();
    expect(sends).toBe(0);
    expect(
      (await workerPool.query('SELECT status FROM channel_deliveries WHERE id=$1', [candidate.id]))
        .rows[0].status,
    ).toBe('pending');

    // Inactive owner skips without invoking verifySource.
    const inactiveOwner = randomUUID();
    const inactiveBinding = randomUUID();
    await db.pool.query('INSERT INTO users (id, auth_email) VALUES ($1, $2)', [
      inactiveOwner,
      `${inactiveOwner}@ch.test`,
    ]);
    const inactiveCipher = sealWechatIlinkBinding(inactiveOwner, inactiveBinding, {
      origin: 'https://ilinkai.weixin.qq.com',
      token: 'tok-inactive',
      botId: 'bot-inactive',
      recipient: `wx-${inactiveOwner}`,
      contextToken: 'ctx-inactive',
    });
    await withOwnerTransaction(appPool, inactiveOwner, async (client) => {
      await client.query(
        `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
         VALUES ($1, $2, 'wechat_ilink', $3, $4, 'active')`,
        [inactiveBinding, inactiveOwner, `wx-${inactiveOwner}`, inactiveCipher],
      );
    });
    const inactiveCandidate = await enqueueOne(inactiveOwner, inactiveBinding, 'news');
    let verifyCalled = false;
    await deliverOneChannelItem(workerPool, inactiveCandidate, {
      verifySource: async () => {
        verifyCalled = true;
        return { ok: true };
      },
      send: async () => {
        sends++;
        return { status: 'accepted', receiptId: 'x' };
      },
    });
    expect(verifyCalled).toBe(false);
    expect(sends).toBe(0);
    expect(
      (
        await workerPool.query('SELECT status, failure_code FROM channel_deliveries WHERE id=$1', [
          inactiveCandidate.id,
        ])
      ).rows[0],
    ).toEqual({ status: 'skipped', failure_code: 'owner_inactive' });
  }, 90_000);

  test('P1-3: concurrent claims grant at most one permit and late response cannot overwrite timed-out unknown', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();
    const candidate = await enqueueOne(owner, bindingId, 'news');

    // 1. Two independent workers race for the same pending delivery.
    let raceSends = 0;
    const secondWorkerPool = new Pool({
      connectionString: roleUrl(workerRole, workerPass),
      max: 2,
    });
    try {
      await Promise.all([
        deliverOneChannelItem(workerPool, candidate, {
          verifySource: allowSource,
          send: async () => {
            raceSends++;
            return { status: 'accepted', receiptId: 'winner' };
          },
        }),
        deliverOneChannelItem(secondWorkerPool, candidate, {
          verifySource: allowSource,
          send: async () => {
            raceSends++;
            return { status: 'accepted', receiptId: 'loser' };
          },
        }),
      ]);
    } finally {
      await secondWorkerPool.end();
    }
    expect(raceSends).toBe(1);

    // 2. Paused in-flight send -> sweeper marks unknown -> late accepted response does not overwrite.
    const lateCandidate = await enqueueOne(owner, bindingId, 'news');
    const enteredSend = Promise.withResolvers<void>();
    const releaseSend = Promise.withResolvers<void>();
    const inflight = deliverOneChannelItem(workerPool, lateCandidate, {
      verifySource: allowSource,
      send: async () => {
        enteredSend.resolve();
        await releaseSend.promise;
        return { status: 'accepted', receiptId: 'late-receipt' };
      },
    });
    await enteredSend.promise;
    const seenSending = await workerPool.query(
      'SELECT status FROM channel_deliveries WHERE id=$1',
      [lateCandidate.id],
    );
    expect(seenSending.rows[0].status).toBe('sending');
    await workerPool.query(
      `UPDATE channel_deliveries SET permitted_at = clock_timestamp() - interval '6 minutes' WHERE id=$1`,
      [lateCandidate.id],
    );
    expect(await recoverTimedOutChannelDeliveries(workerPool)).toBeGreaterThanOrEqual(1);
    releaseSend.resolve();
    expect(await inflight).toBeNull();
    const afterLate = (
      await workerPool.query(
        'SELECT status, failure_code, provider_receipt_id FROM channel_deliveries WHERE id=$1',
        [lateCandidate.id],
      )
    ).rows[0];
    expect(afterLate).toEqual({
      status: 'unknown',
      failure_code: 'permit_timeout',
      provider_receipt_id: null,
    });
  }, 90_000);

  test('P1-3: ambiguous COMMIT response never triggers outbound HTTP send', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();
    const candidate = await enqueueOne(owner, bindingId, 'news');

    const proxyPool = new Proxy(workerPool, {
      get(target, prop, receiver) {
        if (prop === 'connect') {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(cTarget, cProp, cReceiver) {
                if (cProp === 'query') {
                  return async (text: unknown, params?: unknown) => {
                    const result = await Reflect.apply(
                      cTarget.query as (...args: unknown[]) => Promise<unknown>,
                      cTarget,
                      params === undefined ? [text] : [text, params],
                    );
                    if (typeof text === 'string' && text.trim().toUpperCase() === 'COMMIT') {
                      throw new Error('connection terminated after commit');
                    }
                    return result;
                  };
                }
                return Reflect.get(cTarget, cProp, cReceiver);
              },
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Pool;

    let sends = 0;
    await expect(
      deliverOneChannelItem(proxyPool, candidate, {
        verifySource: allowSource,
        send: async () => {
          sends++;
          return { status: 'accepted', receiptId: 'should-never-send' };
        },
      }),
    ).rejects.toThrow('connection terminated after commit');
    expect(sends).toBe(0);
    // Row stays sending so the 5-minute sweeper converges it to unknown rather than resending.
    expect(
      (await workerPool.query('SELECT status FROM channel_deliveries WHERE id=$1', [candidate.id]))
        .rows[0].status,
    ).toBe('sending');
  }, 90_000);

  test('P1-3: SIGKILL child worker after permit COMMIT converges to unknown with <= 1 outbound send', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();
    const candidate = await enqueueOne(owner, bindingId, 'news');
    const dir = await mkdtemp(join(tmpdir(), 'along-ch-crash-'));
    const logPath = join(dir, 'sends.log');
    try {
      const child = spawn(
        process.execPath,
        [CRASH_WORKER, roleUrl(workerRole, workerPass), JSON.stringify(candidate), logPath],
        { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: process.env },
      );
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('crash worker timed out')), 15_000);
        child.once('message', (msg) => {
          if ((msg as { phase?: string }).phase === 'permit_committed') {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`crash worker exited early with ${code}`));
        });
      });
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));

      await workerPool.query(
        `UPDATE channel_deliveries SET permitted_at = clock_timestamp() - interval '6 minutes' WHERE id=$1`,
        [candidate.id],
      );
      let subsequentSendsForCandidate = 0;
      await runChannelDeliveryTick(workerPool, {
        verifySource: allowSource,
        send: async (_c, _o, _b, _r, _t, clientId) => {
          if (clientId === candidate.client_id) subsequentSendsForCandidate++;
          return { status: 'accepted', receiptId: 'forbidden-resend' };
        },
      });
      const recorded = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean);
      expect(recorded).toEqual([candidate.client_id]);
      expect(subsequentSendsForCandidate).toBe(0);
      expect(
        (
          await workerPool.query(
            'SELECT status, failure_code FROM channel_deliveries WHERE id=$1',
            [candidate.id],
          )
        ).rows[0],
      ).toEqual({ status: 'unknown', failure_code: 'permit_timeout' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  test('P1-4 & P2-3: post-permit deadline aborts inside adapter, 429 exhausts maxAttempts=3, retry-time revocation skips', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();

    // P2-3: Deadline expires right before adapter invokes fetcher.
    const expiring = await enqueueOne(owner, bindingId, 'reminder', {
      expiresAt: new Date(Date.now() + 60_000),
      idempotencyKey: buildDeliveryIdempotencyKey({
        sourceKind: 'reminder',
        taskId: randomUUID(),
        fireAtUtc: new Date().toISOString(),
        channelKind: 'wechat_ilink',
      }),
    });
    let fetcherCalls = 0;
    const adapter = createWechatIlinkProvider(async () => {
      fetcherCalls++;
      return Response.json({ ret: 0, message_id: '1' });
    });
    let clockCalls = 0;
    const expStatus = await deliverOneChannelItem(workerPool, expiring, {
      verifySource: allowSource,
      // First two calls (permit tx + pre-send outer check) see active window; adapter pre-fetch check sees expiry.
      now: () => {
        clockCalls++;
        return clockCalls <= 2 ? new Date(Date.now()) : new Date(Date.now() + 120_000);
      },
      send: adapter.send,
    });
    expect(expStatus).toBe('skipped');
    expect(fetcherCalls).toBe(0);
    expect(
      (
        await workerPool.query('SELECT status, failure_code FROM channel_deliveries WHERE id=$1', [
          expiring.id,
        ])
      ).rows[0],
    ).toEqual({ status: 'skipped', failure_code: 'past_fire_window_after_permit' });

    // App-role duplicate enqueue (SELECT, INSERT only) must return inserted=false with the same id & client_id.
    const dupKey = buildDeliveryIdempotencyKey({
      sourceKind: 'news',
      editionId: randomUUID(),
      channelKind: 'wechat_ilink',
    });
    const firstInsert = await withOwnerTransaction(appPool, owner, (client) =>
      enqueueChannelDelivery(client, {
        ownerId: owner,
        channelKind: 'wechat_ilink',
        bindingId,
        sourceKind: 'news',
        sourceId: randomUUID(),
        idempotencyKey: dupKey,
        payloadText: 'first',
      }),
    );
    const secondInsert = await withOwnerTransaction(appPool, owner, (client) =>
      enqueueChannelDelivery(client, {
        ownerId: owner,
        channelKind: 'wechat_ilink',
        bindingId,
        sourceKind: 'news',
        sourceId: randomUUID(),
        idempotencyKey: dupKey,
        payloadText: 'second',
      }),
    );
    expect(firstInsert.inserted).toBe(true);
    expect(secondInsert.inserted).toBe(false);
    expect(secondInsert.id).toBe(firstInsert.id);
    expect(secondInsert.client_id).toBe(firstInsert.client_id);

    // P1-4 #3a: Exhaust maxAttempts = 3 on explicit 429 without message_id.
    const retryCandidate = await enqueueOne(owner, bindingId, 'news');
    const seenClientIds: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const outcome = await deliverOneChannelItem(workerPool, retryCandidate, {
        verifySource: allowSource,
        maxAttempts: 3,
        send: async (_c, _o, _b, _r, _t, clientId) => {
          seenClientIds.push(clientId);
          return { status: 'failed', failureCode: 'http_429', retryable: true };
        },
      });
      expect(outcome).toBe(attempt < 3 ? 'pending' : 'failed');
      if (attempt < 3) {
        // Verify real backoff: eligible_at is in the future and an immediate tick will not pick it up early.
        const delayed = (
          await workerPool.query<{ delayed: boolean }>(
            'SELECT eligible_at > clock_timestamp() AS delayed FROM channel_deliveries WHERE id=$1',
            [retryCandidate.id],
          )
        ).rows[0].delayed;
        expect(delayed).toBe(true);
        let earlySends = 0;
        await runChannelDeliveryTick(workerPool, {
          verifySource: allowSource,
          send: async (_c, _o, _b, _r, _t, clientId) => {
            if (clientId === retryCandidate.client_id) earlySends++;
            return { status: 'accepted', receiptId: 'too-early' };
          },
        });
        expect(earlySends).toBe(0);
        await workerPool.query(
          `UPDATE channel_deliveries SET eligible_at = clock_timestamp() - interval '1 second' WHERE id=$1`,
          [retryCandidate.id],
        );
      }
    }
    expect(seenClientIds).toEqual([
      retryCandidate.client_id,
      retryCandidate.client_id,
      retryCandidate.client_id,
    ]);
    let extraSends = 0;
    await runChannelDeliveryTick(workerPool, {
      verifySource: allowSource,
      send: async () => {
        extraSends++;
        return { status: 'accepted', receiptId: 'x' };
      },
    });
    expect(extraSends).toBe(0);
    expect(
      (
        await workerPool.query('SELECT status, attempt_count FROM channel_deliveries WHERE id=$1', [
          retryCandidate.id,
        ])
      ).rows[0],
    ).toEqual({ status: 'failed', attempt_count: 3 });

    // P1-4 #3b: Source revoked before retry attempt -> skipped with zero outbound.
    const revokedRetry = await enqueueOne(owner, bindingId, 'news');
    await deliverOneChannelItem(workerPool, revokedRetry, {
      verifySource: allowSource,
      maxAttempts: 3,
      send: async () => ({ status: 'failed', failureCode: 'http_429', retryable: true }),
    });
    await workerPool.query(
      `UPDATE channel_deliveries SET eligible_at = clock_timestamp() - interval '1 second' WHERE id=$1`,
      [revokedRetry.id],
    );
    let sendsAfterRevoke = 0;
    await deliverOneChannelItem(workerPool, revokedRetry, {
      verifySource: async () => ({ ok: false, failureCode: 'source_revoked' }),
      maxAttempts: 3,
      send: async () => {
        sendsAfterRevoke++;
        return { status: 'accepted', receiptId: 'no' };
      },
    });
    expect(sendsAfterRevoke).toBe(0);
    expect(
      (
        await workerPool.query('SELECT status, failure_code FROM channel_deliveries WHERE id=$1', [
          revokedRetry.id,
        ])
      ).rows[0],
    ).toEqual({ status: 'skipped', failure_code: 'source_revoked' });

    // Real bindings.remove() prior to permit skips with binding_revoked and zero outbound (distinct from source fence denial).
    const unboundOwner = await seedOwnerWithBinding();
    const unboundCandidate = await enqueueOne(unboundOwner.owner, unboundOwner.bindingId, 'news');
    await createChannelBindings(appPool).remove(unboundOwner.owner);
    let sendsAfterUnbind = 0;
    await runChannelDeliveryTick(workerPool, {
      verifySource: allowSource,
      send: async (_c, _o, _b, _r, _t, clientId) => {
        if (clientId === unboundCandidate.client_id) sendsAfterUnbind++;
        return { status: 'accepted', receiptId: 'no' };
      },
    });
    expect(sendsAfterUnbind).toBe(0);
    expect(
      (
        await workerPool.query('SELECT status, failure_code FROM channel_deliveries WHERE id=$1', [
          unboundCandidate.id,
        ])
      ).rows[0],
    ).toEqual({ status: 'skipped', failure_code: 'binding_revoked' });
  }, 90_000);

  test('P1-4: real createChannelBindings.poll maps cross-account conflict to STATE_CONFLICT with full rollback, and second connection proves true lock order', async () => {
    const first = await seedOwnerWithBinding('wx-shared-real-poll');
    const second = await seedOwnerWithBinding('wx-second-original');
    const pairId = randomUUID();
    const secondBotId = randomUUID();
    await withOwnerTransaction(appPool, second.owner, async (client) => {
      await client.query(
        `INSERT INTO personal_bots (id, owner_id, config) VALUES ($1, $2, $3::jsonb)`,
        [secondBotId, second.owner, JSON.stringify(fixtureBotConfig(second.owner))],
      );
      await client.query(
        `INSERT INTO channel_inbound_authorizations (owner_id, channel_kind, binding_id, enabled, default_bot_id, enabled_at)
         VALUES ($1, 'wechat_ilink', $2, true, $3, clock_timestamp())`,
        [second.owner, second.bindingId, secondBotId],
      );
      await client.query(
        `INSERT INTO channel_pairings (owner_id, channel_kind, id, secret_ciphertext, expires_at)
         VALUES ($1, 'wechat_ilink', $2, $3, clock_timestamp() + interval '5 minutes')`,
        [
          second.owner,
          pairId,
          sealWechatIlinkPairing(second.owner, pairId, {
            qrcode: 'qr-conflict',
            origin: 'https://ilinkai.weixin.qq.com',
            status: 'waiting',
          }),
        ],
      );
    });

    const controlledProvider = createWechatIlinkProvider(async () =>
      Response.json({ status: 'expired' }),
    );
    controlledProvider.poll = async () => ({
      status: 'bound',
      credential: {
        origin: 'https://ilinkai.weixin.qq.com',
        token: 'tok-conflict',
        botId: 'bot-2',
        recipient: first.recipient,
        contextToken: 'ctx-conflict',
      },
    });
    const bindings = createChannelBindings(appPool, { provider: controlledProvider });
    await expect(bindings.poll(second.owner, pairId)).rejects.toMatchObject({
      code: 400010,
      errorCode: 'STATE_CONFLICT',
    });
    expect(httpStatusForError(400010)).toBe(409);

    // Original binding in both channel_bindings and news_wechat_bindings, plus active inbound auth, must survive rollback; no bind audit added.
    const cbRow = (
      await db.pool.query('SELECT id, revoked_at FROM channel_bindings WHERE id=$1', [
        second.bindingId,
      ])
    ).rows[0];
    const legRow = (
      await db.pool.query('SELECT id, revoked_at FROM news_wechat_bindings WHERE id=$1', [
        second.bindingId,
      ])
    ).rows[0];
    expect(cbRow.revoked_at).toBeNull();
    expect(legRow.revoked_at).toBeNull();
    const inboundRow = (
      await db.pool.query<{ enabled: boolean; revoked_at: Date | null }>(
        `SELECT enabled, revoked_at FROM channel_inbound_authorizations
         WHERE owner_id=$1 AND channel_kind='wechat_ilink' AND binding_id=$2`,
        [second.owner, second.bindingId],
      )
    ).rows[0];
    expect(inboundRow).toEqual({ enabled: true, revoked_at: null });
    const auditCount = await db.pool.query(
      `SELECT count(*)::int AS c FROM security_audit_events WHERE owner_id=$1 AND resource_id=$2`,
      [second.owner, pairId],
    );
    expect(auditCount.rows[0].c).toBe(0);

    // True lock-order check: a second independent PG connection can FOR UPDATE NOWAIT the delivery row while verifySource runs.
    const dlv = await enqueueOne(first.owner, first.bindingId, 'reminder', {
      idempotencyKey: buildDeliveryIdempotencyKey({
        sourceKind: 'reminder',
        taskId: randomUUID(),
        fireAtUtc: new Date().toISOString(),
        channelKind: 'wechat_ilink',
      }),
    });
    let secondConnAcquiredNowait = false;
    await deliverOneChannelItem(workerPool, dlv, {
      verifySource: async () => {
        const probe = await workerPool.connect();
        try {
          await probe.query('BEGIN');
          const locked = await probe.query(
            'SELECT id FROM channel_deliveries WHERE id=$1 FOR UPDATE NOWAIT',
            [dlv.id],
          );
          secondConnAcquiredNowait = locked.rowCount === 1;
          await probe.query('ROLLBACK');
        } finally {
          probe.release();
        }
        return { ok: false, failureCode: 'source_cancelled' };
      },
      send: async () => {
        throw new Error('must not send when verifySource denies');
      },
    });
    expect(secondConnAcquiredNowait).toBe(true);
    expect(
      (
        await workerPool.query('SELECT status, failure_code FROM channel_deliveries WHERE id=$1', [
          dlv.id,
        ])
      ).rows[0],
    ).toEqual({ status: 'skipped', failure_code: 'source_cancelled' });
  }, 90_000);

  test('P2-1: real createApp signed-session HTTP tests cover all 5 /api/v1/channels/wechat endpoints', async () => {
    const session = await seedAdmittedSession(db.pool);
    const bindingId = randomUUID();
    const recipient = `wx-http-${randomUUID()}`;
    const ciphertext = sealWechatIlinkBinding(session.userId, bindingId, {
      origin: 'https://ilinkai.weixin.qq.com',
      token: 'tok-http',
      botId: 'bot-http',
      recipient,
      contextToken: 'ctx-http',
    });
    await withOwnerTransaction(appPool, session.userId, async (client) => {
      await client.query(
        `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
         VALUES ($1, $2, 'wechat_ilink', $3, $4, 'active')`,
        [bindingId, session.userId, recipient, ciphertext],
      );
      await client.query(
        `INSERT INTO news_wechat_bindings (id, owner_id, platform_user_id, credential_ciphertext)
         VALUES ($1, $2, $3, $4)`,
        [bindingId, session.userId, recipient, ciphertext],
      );
    });

    const app = createApp({
      pool: appPool,
      tzdbVersion: '2025a',
      apiRateLimitEnabled: false,
    });
    const cookie = `better-auth.session_token=${session.token}`;
    const deliveriesBefore = (
      await db.pool.query('SELECT count(*)::int AS c FROM channel_deliveries WHERE owner_id=$1', [
        session.userId,
      ])
    ).rows[0].c;

    // Signed-session GET returns active binding_id with no-store.
    const getRes = await app.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat', {
        headers: { cookie },
      }),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('cache-control')).toBe('no-store');
    expect(((await getRes.json()) as { data: unknown }).data).toEqual({ binding_id: bindingId });

    // Wrong Origin rejected with 403.
    const badOrigin = await app.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat/pair', {
        method: 'POST',
        headers: { cookie, origin: 'https://evil.example', 'x-csrf-token': session.csrfToken },
      }),
    );
    expect(badOrigin.status).toBe(403);

    // Missing/wrong CSRF rejected with 403.
    const badCsrf = await app.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat/test', {
        method: 'POST',
        headers: { cookie, origin: 'http://localhost:3000', 'x-csrf-token': 'wrong' },
      }),
    );
    expect(badCsrf.status).toBe(403);

    // Non-session actor rejected with 403.
    const noSessionApp = createApp({
      pool: appPool,
      tzdbVersion: '2025a',
      apiRateLimitEnabled: false,
      resolveActor: async () => ({
        ownerId: session.userId,
        sessionId: '',
        displayName: 'ext',
        timezoneId: 'Asia/Shanghai',
        authKind: 'extension_token',
      }),
    });
    const nonSessionRes = await noSessionApp.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat', { headers: { cookie } }),
    );
    expect(nonSessionRes.status).toBe(403);

    // POST /poll with valid session/Origin/CSRF returns { status: 'expired' } for unknown pair_id.
    const pollRes = await app.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat/poll', {
        method: 'POST',
        headers: {
          cookie,
          origin: 'http://localhost:3000',
          'x-csrf-token': session.csrfToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ pair_id: randomUUID() }),
      }),
    );
    expect(pollRes.status).toBe(200);
    expect(((await pollRes.json()) as { data: unknown }).data).toEqual({ status: 'expired' });

    // POST /test does not insert into channel_deliveries (uses stubbed global fetch briefly).
    const prevFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => Response.json({ ret: 0, message_id: '7' }), {
      preconnect: () => undefined,
    }) as typeof fetch;
    try {
      const testRes = await app.handle(
        new Request('http://localhost:3000/api/v1/channels/wechat/test', {
          method: 'POST',
          headers: {
            cookie,
            origin: 'http://localhost:3000',
            'x-csrf-token': session.csrfToken,
          },
        }),
      );
      expect(testRes.status).toBe(200);
      expect(((await testRes.json()) as { data: unknown }).data).toEqual({ status: 'accepted' });
    } finally {
      globalThis.fetch = prevFetch;
    }
    const deliveriesAfter = (
      await db.pool.query('SELECT count(*)::int AS c FROM channel_deliveries WHERE owner_id=$1', [
        session.userId,
      ])
    ).rows[0].c;
    expect(deliveriesAfter).toBe(deliveriesBefore);

    // DELETE revokes both channel_bindings and legacy news_wechat_bindings mirror.
    const delRes = await app.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat', {
        method: 'DELETE',
        headers: {
          cookie,
          origin: 'http://localhost:3000',
          'x-csrf-token': session.csrfToken,
        },
      }),
    );
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { data: unknown }).data).toEqual({ binding_id: null });
    expect(
      (await db.pool.query('SELECT revoked_at FROM channel_bindings WHERE id=$1', [bindingId]))
        .rows[0].revoked_at,
    ).not.toBeNull();
    expect(
      (await db.pool.query('SELECT revoked_at FROM news_wechat_bindings WHERE id=$1', [bindingId]))
        .rows[0].revoked_at,
    ).not.toBeNull();
  }, 90_000);

  test('consumeApiRateLimitWithClient returns retryAfter without throwing and shares transaction atomicity', async () => {
    const owner = randomUUID();
    const policy = resolveEffectiveApiRateLimitPolicy(
      { scope: 'conversations:messages', dimension: 'owner', limit: 1, windowSeconds: 60 },
      {},
    );
    const c1 = await db.pool.connect();
    try {
      await c1.query('BEGIN');
      expect(await consumeApiRateLimitWithClient(c1, { ...policy, subject: owner })).toBe(0);
      await c1.query('ROLLBACK');
    } finally {
      c1.release();
    }
    const c2 = await db.pool.connect();
    try {
      await c2.query('BEGIN');
      expect(await consumeApiRateLimitWithClient(c2, { ...policy, subject: owner })).toBe(0);
      const retry = await consumeApiRateLimitWithClient(c2, { ...policy, subject: owner });
      expect(retry).toBeGreaterThan(0);
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }
  }, 90_000);

  test('rotateChannelCredentials rotates bindings, pairings and non-null inbound payload_ciphertext', async () => {
    const { owner, bindingId } = await seedOwnerWithBinding();
    const pairingId = randomUUID();
    const inboundId = randomUUID();
    const key = credentialKey();
    await db.pool.query(
      `INSERT INTO channel_pairings (owner_id, channel_kind, id, secret_ciphertext, expires_at)
       VALUES ($1, 'wechat_ilink', $2, $3, clock_timestamp() + interval '5 minutes')`,
      [
        owner,
        pairingId,
        sealWechatIlinkPairing(owner, pairingId, {
          qrcode: 'qr',
          origin: 'https://ilinkai.weixin.qq.com',
          status: 'waiting',
        }),
      ],
    );
    await db.pool.query(
      `INSERT INTO channel_inbound_messages
         (id, owner_id, channel_kind, binding_id, external_message_id, idempotency_key, message_kind, payload_ciphertext, status, admit_deadline_at)
       VALUES ($1, $2, 'wechat_ilink', $3, 'ext-1', $4, 'text', $5, 'received', clock_timestamp() + interval '15 minutes')`,
      [
        inboundId,
        owner,
        bindingId,
        `in:${inboundId}`,
        encryptCredential(key, owner, `channel:inbound:${inboundId}`, 'hello im'),
      ],
    );

    const k1 = randomBytes(32).toString('base64');
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({ active: 'k1', keys: { k1 } });
    const dry = await rotateChannelCredentials(workerPool, {
      apply: false,
      batchSize: 10,
      activeKeyId: 'k1',
    });
    expect(dry.wouldRotate).toBeGreaterThanOrEqual(3);
    expect(dry.rotated).toBe(0);

    const applied = await rotateChannelCredentials(workerPool, {
      apply: true,
      batchSize: 10,
      activeKeyId: 'k1',
    });
    expect(applied.rotated).toBe(dry.wouldRotate);

    const bindingCipher = (
      await db.pool.query('SELECT credential_ciphertext FROM channel_bindings WHERE id=$1', [
        bindingId,
      ])
    ).rows[0].credential_ciphertext as string;
    const pairingCipher = (
      await db.pool.query('SELECT secret_ciphertext FROM channel_pairings WHERE id=$1', [pairingId])
    ).rows[0].secret_ciphertext as string;
    const inboundCipher = (
      await db.pool.query('SELECT payload_ciphertext FROM channel_inbound_messages WHERE id=$1', [
        inboundId,
      ])
    ).rows[0].payload_ciphertext as string;
    expect(bindingCipher.startsWith('v1:k1:')).toBe(true);
    expect(pairingCipher.startsWith('v1:k1:')).toBe(true);
    expect(inboundCipher.startsWith('v1:k1:')).toBe(true);
  }, 90_000);
});
