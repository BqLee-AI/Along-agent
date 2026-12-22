import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EntitlementsViewSchema, EnvelopeSchema, PLAN_CATALOG } from '@along/contracts';
import { Pool } from 'pg';
import { withOwnerRead, withOwnerTransaction } from '../../src/db/transaction.js';
import { createBillingService } from '../../src/features/billing/service.js';
import { createStripeProvider } from '../../src/features/billing/stripe.js';
import {
  consumePlanQuota,
  resolveEffectiveEntitlements,
} from '../../src/features/entitlements/public.js';
import {
  createProactiveService,
  type ProactiveService,
} from '../../src/features/proactive-service/public.js';
import { LegacyPersonalBotListSchema } from '../../src/features/bots/schemas.js';
import { z } from 'zod';
import type { SeededSession } from '../../src/features/identity/public.js';
import { createApp, type App } from '../../src/http/app.js';
import { saveSettings } from '../../src/features/memory/account-store.js';
import {
  claimBrowserAction,
  requireOwnerRunCapacity,
} from '../../src/features/conversations/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { createRlsTestDatabase } from '../helpers/pg.js';
import { registerRunCapacityCases } from './run-capacity-cases.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

registerRunCapacityCases();

const origin = 'http://localhost:3000';
const config = {
  BILLING_ENABLED: 'true',
  // Reservations sign locally; no object transfer or external account is needed.
  WORKSPACE_BACKEND: 'cloud',
  OBJECT_STORAGE_ENDPOINT: 'https://storage.example.test',
  OBJECT_STORAGE_PUBLIC_ENDPOINT: '',
  OBJECT_STORAGE_BUCKET: 'quota-tests',
  OBJECT_STORAGE_ACCESS_KEY_ID: randomUUID(),
  OBJECT_STORAGE_SECRET_ACCESS_KEY: randomBytes(32).toString('hex'),
  MAX_STORAGE_BYTES_PER_OWNER: String(PLAN_CATALOG.free.maxStorageBytes + 1),
  STRIPE_SECRET_KEY: randomBytes(32).toString('hex'),
  STRIPE_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
  STRIPE_PRICE_ID_PRO_MONTHLY: 'price_monthly',
  STRIPE_PRICE_ID_PRO_YEARLY: 'price_yearly',
  APP_ORIGIN: origin,
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
};
const bot = {
  name: 'Assistant',
  introduction: '',
  role: '',
  instructions: '',
  tool_ids: [],
  workspace_ids: [],
  model_selection: null,
};
const botsPath = '/api/v1/bots';
const overridesPath = '/api/v1/admin/entitlement-overrides';
const entitlementsPath = '/api/v1/me/entitlements';
const webhookPath = '/api/v1/webhooks/billing/stripe';
function subscription(ownerId: string, id = 'sub_pro', status = 'active') {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    customer: `cus_${ownerId}`,
    status,
    metadata: { owner_id: ownerId },
    current_period_start: now - 86400,
    current_period_end: status === 'canceled' ? now - 60 : now + 86400,
    items: { data: [{ price: { id: config.STRIPE_PRICE_ID_PRO_MONTHLY }, quantity: 1 }] },
  };
}

function signedEvent(id: string, type: string, created: number, object: object) {
  const payload = JSON.stringify({ id, type, created, data: { object } }, null, 2);
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', config.STRIPE_WEBHOOK_SECRET)
    .update(`${t}.${payload}`)
    .digest('hex');
  return { payload, header: `t=${t},v1=${signature}` };
}

function webhook(
  app: App,
  id: string,
  type: string,
  created: number,
  object: object,
  tamper = false,
) {
  const { payload, header } = signedEvent(id, type, created, object);
  return app.handle(
    new Request(origin + webhookPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': header },
      body: tamper ? payload + ' ' : payload,
    }),
  );
}

(databaseUrl ? describe : describe.skip)(
  'subscription and entitlement boundaries on PostgreSQL',
  () => {
    const saved = Object.keys(config).map((key) => [key, process.env[key]] as const);
    let db: IntegrationDatabase;
    let app: App;
    let runtime: Pool;
    let owner: SeededSession, racer: SeededSession, admin: SeededSession, member: SeededSession;
    let storageOwner: SeededSession, checkoutOwner: SeededSession, tiedOwner: SeededSession;
    const binding = { provider_id: randomUUID(), model_id: 'byok', version_id: randomUUID() };
    let reads = 0;
    let proactive: ProactiveService;
    beforeAll(async () => {
      Object.assign(process.env, config);
      db = await createIntegrationDatabase();
      // Use migration grants, not table-owner privileges, whenever the runtime role is provisioned.
      const url = new URL(db.connectionString);
      if ((await db.pool.query("SELECT 1 FROM pg_roles WHERE rolname='along_app'")).rowCount) {
        url.searchParams.set('options', `${url.searchParams.get('options')} -crole=along_app`);
      }
      runtime = new Pool({ connectionString: url.href, max: 8 });
      owner = await seedAdmittedSession(db.pool);
      racer = await seedAdmittedSession(db.pool);
      admin = await seedAdmittedSession(db.pool);
      member = await seedAdmittedSession(db.pool);
      storageOwner = await seedAdmittedSession(db.pool);
      checkoutOwner = await seedAdmittedSession(db.pool);
      tiedOwner = await seedAdmittedSession(db.pool);
      await db.pool.query('INSERT INTO installation_admin(user_id) VALUES($1)', [admin.userId]);
      proactive = createProactiveService(
        db.pool,
        {
          readSourceStamp: async () => {
            reads++;
            return 'empty';
          },
          verifyLocalSourceStamps: async () => true,
          listEvidence: async () => [],
          verifyLocalEvidence: async () => true,
          verifyEvidence: async () => 'eligible',
        },
        { readBinding: async () => binding },
      );
      app = createApp({ pool: runtime, proactiveService: proactive, tzdbVersion: 'fixture-v1' });
    });
    afterAll(async () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await runtime?.end();
      await db?.close();
    });
    async function request(
      session: SeededSession,
      path: string,
      body?: object,
      headers: Record<string, string> = {},
      targetApp = app,
    ) {
      const response = await targetApp.handle(
        new Request(origin + path, {
          method: body ? 'POST' : 'GET',
          headers: {
            cookie: `better-auth.session_token=${encodeURIComponent(session.token)}`,
            origin,
            'x-csrf-token': session.csrfToken,
            'content-type': 'application/json',
            ...headers,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
      return { status: response.status, ...EnvelopeSchema.parse(await response.json()) };
    }
    async function view(session: SeededSession) {
      const result = await request(session, entitlementsPath);
      expect(result.status).toBe(200);
      return EntitlementsViewSchema.parse(result.data);
    }

    const stripeConfig = {
      secretKey: config.STRIPE_SECRET_KEY,
      webhookSecret: config.STRIPE_WEBHOOK_SECRET,
      monthlyPriceId: config.STRIPE_PRICE_ID_PRO_MONTHLY,
      yearlyPriceId: config.STRIPE_PRICE_ID_PRO_YEARLY,
      appOrigin: origin,
    };

    test('concurrent checkout, lost response, interval conflict and expiry share a durable reservation', async () => {
      const { userId } = checkoutOwner;
      const calls: string[] = [];
      const stripe = createStripeProvider(stripeConfig, async (_, init) => {
        calls.push(new Headers(init.headers).get('idempotency-key')!);
        if (calls.length === 1) throw new Error('lost response');
        return Response.json({
          id: `cs_${calls.length}`,
          url: `https://checkout.example.test/${calls.length}`,
        });
      });
      const billing = createBillingService(runtime, stripe);
      const start = () => billing.startCheckout(userId, 'monthly');
      await expect(start()).rejects.toMatchObject({ code: 502 });
      const persisted = await db.pool.query(
        `SELECT idempotency_key, checkout_url FROM billing_checkout_sessions
         WHERE owner_id=$1 AND status='pending'`,
        [userId],
      );
      expect(persisted.rows).toEqual([{ idempotency_key: calls[0], checkout_url: null }]);
      expect(await Promise.all(Array.from({ length: 6 }, start))).toEqual(
        Array(6).fill({ url: 'https://checkout.example.test/2' }),
      );
      expect(calls).toEqual([calls[0], calls[0]]);
      await expect(billing.startCheckout(userId, 'yearly')).rejects.toMatchObject({ code: 409 });
      await db.pool.query(
        `UPDATE billing_checkout_sessions SET expires_at=now()-interval '1 second' WHERE owner_id=$1`,
        [userId],
      );
      expect(await billing.startCheckout(userId, 'yearly')).toEqual({
        url: 'https://checkout.example.test/3',
      });
      expect(calls[2]).not.toBe(calls[0]);
      const now = Math.floor(Date.now() / 1000);
      const active = subscription(userId, 'sub_checkout');
      expect(
        (
          await webhook(app, 'evt_complete', 'checkout.session.completed', now, {
            mode: 'subscription',
            subscription: active,
          })
        ).status,
      ).toBe(200);
      await expect(start()).rejects.toMatchObject({ code: 409 });
      expect(
        (
          await db.pool.query(
            `SELECT provider_session_id, status FROM billing_checkout_sessions WHERE owner_id=$1 ORDER BY provider_session_id`,
            [userId],
          )
        ).rows,
      ).toEqual([
        { provider_session_id: 'cs_2', status: 'expired' },
        { provider_session_id: 'cs_3', status: 'completed' },
      ]);
      const conflict = await webhook(
        app,
        'evt_conflict',
        'customer.subscription.created',
        now + 1,
        subscription(userId, 'sub_conflict', 'trialing'),
      );
      expect(await conflict.json()).toMatchObject({ data: { status: 'failed' } });
      expect(
        (
          await db.pool.query(
            `SELECT status,error_code FROM billing_webhook_events WHERE provider_event_id='evt_conflict'`,
          )
        ).rows,
      ).toEqual([{ status: 'failed', error_code: 'CONFLICTING_ACTIVE_SUBSCRIPTION' }]);
      expect(
        (
          await db.pool.query(
            `SELECT outcome,resource_id FROM security_audit_events WHERE owner_id=$1 AND outcome='denied'`,
            [userId],
          )
        ).rows,
      ).toEqual([{ outcome: 'denied', resource_id: 'sub_conflict' }]);
      expect(
        (
          await db.pool.query(
            `SELECT provider_subscription_id FROM account_subscriptions WHERE owner_id=$1`,
            [userId],
          )
        ).rows,
      ).toEqual([{ provider_subscription_id: active.id }]);
    });

    test('owner cancellation expires Stripe before a monthly checkout can switch to yearly', async () => {
      const path = '/api/v1/billing/checkout';
      const cancel = `${path}/cancel`;
      const calls: string[] = [];
      let status = 'open';
      const respond = async (...[input, init]: Parameters<typeof globalThis.fetch>) => {
        if (typeof input !== 'string') throw new Error('expected Stripe URL');
        const req = new Request(input, init);
        const route = new URL(req.url).pathname;
        calls.push(`${req.method} ${route}`);
        if (route === '/v1/checkout/sessions') {
          const price = (await req.formData()).get('line_items[0][price]');
          return Response.json({
            id: `cs_${price}`,
            url: `https://checkout.example.test/${price}`,
          });
        }
        if (route.endsWith('/expire') && status !== 'expired')
          return new Response(null, { status: 400 });
        return Response.json({ id: 'cs_price_monthly', status });
      };
      const transport = spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
      );
      try {
        expect((await request(member, path, { interval: 'monthly' })).status).toBe(200);
        expect((await app.handle(new Request(origin + cancel, { method: 'POST' }))).status).toBe(
          401,
        );
        expect(
          (await request(member, cancel, {}, { origin: 'https://other.invalid' })).status,
        ).toBe(403);
        expect((await request(member, cancel, {}, { 'x-csrf-token': '' })).status).toBe(403);
        expect((await request(admin, cancel, {})).data).toEqual({ canceled: false });
        expect(calls).toEqual(['POST /v1/checkout/sessions']);
        expect((await request(member, cancel, {})).status).toBe(502);
        status = 'complete';
        expect((await request(member, cancel, {})).status).toBe(409);
        expect((await request(member, path, { interval: 'yearly' })).status).toBe(409);
        status = 'expired';
        calls.length = 0;
        const results = await Promise.all([
          request(member, cancel, {}),
          request(member, cancel, {}),
        ]);
        expect(results.map((r) => r.data)).toEqual(
          expect.arrayContaining([{ canceled: true }, { canceled: false }]),
        );
        expect(calls).toEqual(['POST /v1/checkout/sessions/cs_price_monthly/expire']);
        expect((await request(member, path, { interval: 'yearly' })).data).toEqual({
          url: 'https://checkout.example.test/price_yearly',
        });
        expect(
          (
            await db.pool.query(
              `SELECT interval,status FROM billing_checkout_sessions WHERE owner_id=$1 ORDER BY interval`,
              [member.userId],
            )
          ).rows,
        ).toEqual([
          { interval: 'monthly', status: 'canceled' },
          { interval: 'yearly', status: 'pending' },
        ]);
      } finally {
        transport.mockRestore();
      }
    });

    test('cancel recovers a lost session ID using the original durable key', async () => {
      const keys: string[] = [];
      const billing = createBillingService(
        runtime,
        createStripeProvider(stripeConfig, async (url, init) => {
          if (url.endsWith('/cs_lost/expire'))
            return Response.json({ id: 'cs_lost', status: 'expired' });
          keys.push(new Headers(init.headers).get('idempotency-key')!);
          if (keys.length === 1) throw new Error('lost response');
          return Response.json({ id: 'cs_lost', url: 'https://checkout.example.test/lost' });
        }),
      );
      await expect(billing.startCheckout(admin.userId, 'monthly')).rejects.toMatchObject({
        code: 502,
      });
      expect(await billing.cancelCheckout(admin.userId)).toEqual({ canceled: true });
      expect(keys).toEqual([keys[0], keys[0]]);
      expect(
        (
          await db.pool.query(
            `SELECT provider_session_id,status FROM billing_checkout_sessions WHERE owner_id=$1`,
            [admin.userId],
          )
        ).rows,
      ).toEqual([{ provider_session_id: 'cs_lost', status: 'canceled' }]);
    });

    test('same-second stale incomplete snapshot reconciles against Stripe without losing Pro', async () => {
      const user = tiedOwner;
      const current = subscription(user.userId, 'sub_tied');
      const now = Math.floor(Date.now() / 1000);
      const gets: string[] = [];
      const billing = createBillingService(
        runtime,
        createStripeProvider(stripeConfig, async (url) => {
          gets.push(url);
          return Response.json(current);
        }),
      );
      const updated = signedEvent('evt_tied_update', 'customer.subscription.updated', now, current);
      await billing.processWebhook(Buffer.from(updated.payload), updated.header);
      const stale = signedEvent('evt_tied_create', 'customer.subscription.created', now, {
        ...current,
        status: 'incomplete',
      });
      await billing.processWebhook(Buffer.from(stale.payload), stale.header);
      expect(gets).toEqual(['https://api.stripe.com/v1/subscriptions/sub_tied']);
      expect(await view(user)).toMatchObject({ planCode: 'pro', billingStatus: 'active' });
    });

    test('six simultaneous Free creations admit three and reject three without leaked rows', async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 6 }, (_, i) => request(racer, botsPath, { ...bot, name: `Bot ${i}` })),
      );
      expect(outcomes.filter((r) => r.status === 200)).toHaveLength(3);
      const denied = outcomes.filter((r) => r.status === 429);
      expect(denied).toHaveLength(3);
      for (const result of denied)
        expect(result.error).toMatchObject({
          code: 'BUDGET_EXCEEDED',
          details: {
            reason: 'QUOTA_EXCEEDED',
            quota_key: 'maxPersonalBots',
            current: 3,
            limit: 3,
            upgrade_required: true,
          },
        });
      expect((await view(racer)).usage.personalBots).toBe(3);
    });

    test('signed checkout, concurrent replay, stale deletion, payment grace, downgrade and restoration preserve data', async () => {
      const sub = subscription(owner.userId);
      const now = Math.floor(Date.now() / 1000);
      const settings = {
        destination: binding,
        policy: {
          enabled: true,
          document: true,
          calendar: false,
          memory: false,
          draft: true,
          channel: 'along',
          ordinary: 'timely',
        },
      };
      const settingsPath = '/api/v1/proactive-service/settings';
      expect(await view(owner)).toMatchObject({
        planCode: 'free',
        limits: { proactiveServiceEnabled: true },
        usage: { personalBots: 0 },
      });
      // Free includes proactive service by default; an explicit override still blocks it with 403.
      const disabledOverride = await request(admin, '/api/v1/admin/entitlement-overrides', {
        ownerId: owner.userId,
        overrides: { proactiveServiceEnabled: false },
        reason: 'verify feature gate enforcement',
      });
      expect(disabledOverride.status).toBe(200);
      const disabledOverrideId = z
        .object({ id: z.string().uuid() })
        .parse(disabledOverride.data).id;
      expect(await request(owner, settingsPath, settings)).toMatchObject({
        status: 403,
        error: { details: { reason: 'PLAN_UPGRADE_REQUIRED' } },
      });
      expect(
        (
          await request(
            admin,
            `/api/v1/admin/entitlement-overrides/${disabledOverrideId}/revoke`,
            {},
          )
        ).status,
      ).toBe(200);
      expect((await request(owner, settingsPath, settings)).status).toBe(200);
      const checkout = { mode: 'subscription', subscription: sub };
      expect(
        (await webhook(app, 'evt_bad', 'checkout.session.completed', now - 70, checkout, true))
          .status,
      ).toBe(400);
      expect(
        (
          await db.pool.query(
            "SELECT FROM billing_webhook_events WHERE provider_event_id='evt_bad'",
          )
        ).rowCount,
      ).toBe(0);
      const replay = await Promise.all(
        Array.from({ length: 3 }, async () => {
          const result = await webhook(
            app,
            'evt_checkout',
            'checkout.session.completed',
            now - 60,
            checkout,
          );
          expect(result.status).toBe(200);
          return z
            .object({ status: z.string() })
            .parse(EnvelopeSchema.parse(await result.json()).data).status;
        }),
      );
      expect(replay.sort()).toEqual(['duplicate', 'duplicate', 'processed']);
      for (const table of ['billing_subscription_events', 'security_audit_events']) {
        expect(
          (
            await db.pool.query(
              table === 'security_audit_events'
                ? "SELECT FROM security_audit_events WHERE owner_id=$1 AND event_type='billing.subscription_change'"
                : `SELECT FROM ${table} WHERE owner_id=$1`,
              [owner.userId],
            )
          ).rowCount,
        ).toBe(1);
      }
      async function deliver(
        id: string,
        type: string,
        created: number,
        object: object,
        status = 'processed',
      ) {
        const response = await webhook(app, id, type, created, object);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ data: { status } });
      }
      await deliver('evt_update', 'customer.subscription.updated', now - 50, sub);
      const canceled = subscription(owner.userId, sub.id, 'canceled');
      await deliver('evt_stale', 'customer.subscription.deleted', now - 55, canceled, 'ignored');
      expect(await view(owner)).toMatchObject({ planCode: 'pro', billingStatus: 'active' });
      expect(await request(owner, '/api/v1/billing/subscription')).toMatchObject({
        status: 200,
        data: { plan_code: 'pro', portal_available: true },
      });
      for (let i = 0; i < 5; i++)
        expect((await request(owner, botsPath, { ...bot, name: `Personal ${i}` })).status).toBe(
          200,
        );
      expect((await request(owner, settingsPath, settings)).status).toBe(200);
      await deliver('evt_failed', 'invoice.payment_failed', now - 40, { subscription: sub });
      expect(await view(owner)).toMatchObject({
        planCode: 'pro',
        billingStatus: 'past_due',
        inGracePeriod: true,
      });
      expect((await request(owner, settingsPath, settings)).status).toBe(200);
      await db.pool.query(
        "UPDATE account_subscriptions SET grace_until=now()-interval '1 minute' WHERE owner_id=$1",
        [owner.userId],
      );
      expect(await view(owner)).toMatchObject({
        planCode: 'free',
        billingStatus: 'past_due',
        inGracePeriod: false,
      });
      await deliver('evt_deleted', 'customer.subscription.deleted', now - 20, canceled);
      expect(await view(owner)).toMatchObject({
        planCode: 'free',
        billingStatus: 'canceled',
        usage: { personalBots: 5 },
      });
      const list = await request(owner, botsPath);
      expect(list.status).toBe(200);
      expect(LegacyPersonalBotListSchema.parse(list.data).items).toHaveLength(5);
      expect(await request(owner, botsPath, bot)).toMatchObject({
        status: 429,
        error: { code: 'BUDGET_EXCEEDED', details: { current: 5 } },
      });
      const pausedOverride = await request(admin, '/api/v1/admin/entitlement-overrides', {
        ownerId: owner.userId,
        overrides: { proactiveServiceEnabled: false },
        reason: 'pause proactive during downgrade gate test',
      });
      expect(pausedOverride.status).toBe(200);
      const pausedOverrideId = z.object({ id: z.string().uuid() }).parse(pausedOverride.data).id;
      await proactive.tick();
      expect(reads).toBe(0);
      expect(
        (
          await db.pool.query('SELECT enabled FROM proactive_service_settings WHERE owner_id=$1', [
            owner.userId,
          ])
        ).rows,
      ).toEqual([{ enabled: true }]);
      expect(
        (await request(admin, `/api/v1/admin/entitlement-overrides/${pausedOverrideId}/revoke`, {}))
          .status,
      ).toBe(200);
      await deliver(
        'evt_restore',
        'customer.subscription.created',
        now - 10,
        subscription(owner.userId, 'sub_restored'),
      );
      expect((await view(owner)).planCode).toBe('pro');
      expect((await request(owner, botsPath, bot)).status).toBe(200);
      await proactive.tick();
      expect(reads).toBeGreaterThan(0);
      for (const sql of [
        "UPDATE billing_subscription_events SET reason='changed'",
        'DELETE FROM billing_subscription_events',
      ]) {
        await expect(
          db.pool.query(`${sql} WHERE owner_id=$1`, [owner.userId]),
        ).rejects.toMatchObject({ code: 'P0001' });
      }
    });

    test('admin-only overrides, signed write gates, quota races, period resets and self-hosted bypass', async () => {
      const target = member.userId;
      const input = {
        ownerId: target,
        overrides: {
          maxPersonalBots: 0,
          dailyWebSearchLimit: 2,
          maxBrowserSessionsPerMonth: 0,
          accountMemoryLearningEnabled: false,
        },
        reason: 'Support request',
      };
      expect((await request(member, overridesPath, input)).status).toBe(403);
      for (const path of [overridesPath, '/api/v1/billing/checkout', '/api/v1/billing/portal']) {
        expect(
          (await request(admin, path, input, { origin: 'https://other.invalid' })).status,
        ).toBe(403);
        expect((await request(admin, path, input, { 'x-csrf-token': 'wrong' })).status).toBe(403);
      }
      const created = await request(admin, overridesPath, input);
      expect(created.status).toBe(200);
      const { id } = z.object({ id: z.string().uuid() }).parse(created.data);
      const revokePath = `${overridesPath}/${id}/revoke`;
      expect((await app.handle(new Request(origin + revokePath, { method: 'POST' }))).status).toBe(
        401,
      );
      expect((await request(member, revokePath, {})).status).toBe(403);
      expect(
        (await request(admin, revokePath, {}, { origin: 'https://other.invalid' })).status,
      ).toBe(403);
      expect((await request(admin, revokePath, {}, { 'x-csrf-token': 'wrong' })).status).toBe(403);
      expect((await request(admin, `${overridesPath}/${randomUUID()}/revoke`, {})).status).toBe(
        404,
      );
      expect(
        (
          await db.pool.query(
            "SELECT actor_id FROM security_audit_events WHERE owner_id=$1 AND event_type='entitlement.override_change'",
            [target],
          )
        ).rows,
      ).toEqual([{ actor_id: admin.userId }]);
      expect((await request(member, botsPath, bot)).status).toBe(429);
      await expect(
        saveSettings(runtime, target, {
          expectedRevision: 0,
          chat: true,
          office: false,
          model: binding,
        }),
      ).rejects.toMatchObject({
        code: 403,
        details: { feature_key: 'accountMemoryLearningEnabled' },
      });
      await db.pool.query(
        `INSERT INTO account_quota_usage(owner_id,quota_key,period_key,used_count)
         VALUES ($1,'web_search_daily','2000-01-01',2)`,
        [target],
      );
      const attempts = await Promise.allSettled(
        Array.from({ length: 6 }, () =>
          withOwnerTransaction(runtime, target, (client) =>
            consumePlanQuota(client, target, 'web_search_daily'),
          ),
        ),
      );
      expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(2);
      for (const result of attempts)
        if (result.status === 'rejected')
          expect(result.reason).toMatchObject({ code: 429, details: { current: 2, limit: 2 } });
      await expect(
        withOwnerTransaction(runtime, target, (client) =>
          consumePlanQuota(client, target, 'browser_sessions_monthly'),
        ),
      ).rejects.toMatchObject({ code: 429, details: { limit: 0, current: 0 } });
      expect((await view(member)).usage).toMatchObject({
        webSearchesToday: 2,
        browserSessionsThisMonth: 0,
      });
      expect((await view(admin)).usage.webSearchesToday).toBe(0);
      process.env.BILLING_ENABLED = 'false';
      try {
        expect((await view(member)).planCode).toBe('self_hosted_unlimited');
        expect((await request(member, botsPath, bot)).status).toBe(200);
      } finally {
        process.env.BILLING_ENABLED = 'true';
      }
      const revokes = await Promise.all([
        request(admin, revokePath, {}),
        request(admin, revokePath, {}),
      ]);
      for (const response of revokes) {
        expect(response.status).toBe(200);
        expect(response.data).toEqual({ id });
      }
      expect((await view(member)).limits.maxPersonalBots).toBe(3);
      expect(
        (
          await db.pool.query(
            `SELECT actor_id,resource_id FROM security_audit_events
             WHERE owner_id=$1 AND event_type='entitlement.override_change'
               AND metadata->>'action'='revoke'`,
            [target],
          )
        ).rows,
      ).toEqual([{ actor_id: admin.userId, resource_id: id }]);
    });

    test('skill replay uses the original slot, and token revocation frees a slot', async () => {
      const skillPath = '/api/v1/skills';
      const tokenPath = '/api/v1/auth/extension-tokens';
      const fields = { name: 'agenda', description: 'Plan', body: 'Summarize the agenda.' };
      const firstKey = { 'idempotency-key': randomUUID() };
      expect(
        (
          await request(admin, overridesPath, {
            ownerId: admin.userId,
            overrides: { maxPersonalSkills: 1, maxExtensionTokens: 1 },
            reason: 'Single slot',
          })
        ).status,
      ).toBe(200);
      const first = await request(admin, skillPath, fields, firstKey);
      expect(first.status).toBe(200);
      expect((await request(admin, skillPath, fields, firstKey)).data).toEqual(first.data);
      expect(
        await request(admin, skillPath, fields, { 'idempotency-key': randomUUID() }),
      ).toMatchObject({ status: 429, error: { details: { quota_key: 'maxPersonalSkills' } } });
      const issued = await request(admin, tokenPath, { name: 'First' });
      expect(issued.status).toBe(201);
      const { item } = z.object({ item: z.object({ id: z.string().uuid() }) }).parse(issued.data);
      expect(await request(admin, tokenPath, { name: 'Next' })).toMatchObject({
        status: 429,
        error: { details: { quota_key: 'maxExtensionTokens' } },
      });
      expect((await request(admin, `${tokenPath}/${item.id}/revoke`, {})).status).toBe(200);
      expect((await request(admin, tokenPath, { name: 'Replacement' })).status).toBe(201);
      expect((await view(admin)).usage).toMatchObject({ personalSkills: 1, extensionTokens: 1 });
    });

    test('Free concurrent run admission and browser start replay use independent limits', async () => {
      const ownerId = admin.userId;
      const runId = randomUUID();
      const conversationId = await createFixtureConversation(db.pool, ownerId);
      const binding = { ownerId, conversationId, runId, invocationId: randomUUID() };
      await withOwnerTransaction(runtime, ownerId, async (client) => {
        await requireOwnerRunCapacity(client, ownerId);
        await client.query(
          `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens)
        VALUES ($1,$2,$3,'billing','chat',1,100)`,
          [runId, ownerId, conversationId],
        );
        await client.query(
          `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,
          call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
        VALUES ($1,$2,$3,$4,'browser',gen_random_uuid(),'billing','browser_use',repeat('0',64),2,'non_transactional','{}')`,
          [binding.invocationId, ownerId, conversationId, runId],
        );
        expect(await claimBrowserAction(client, binding, true)).toBe('claimed');
        expect(await claimBrowserAction(client, binding, true)).toBe('unknown');
      });
      await expect(
        withOwnerTransaction(runtime, ownerId, (client) =>
          requireOwnerRunCapacity(client, ownerId),
        ),
      ).rejects.toMatchObject({ errorCode: 'BUDGET_EXCEEDED' });
      expect((await view(admin)).usage).toMatchObject({
        browserSessionsThisMonth: 1,
        concurrentRuns: 1,
      });
    });

    test('Free storage and workspace races respect live usage; Pro and self-hosted admit larger writes', async () => {
      const user = storageOwner;
      const { maxStorageBytes, maxAttachmentBytes } = PLAN_CATALOG.free;
      const reserve = (byte_size: number, category = 'workspace_file') =>
        request(user, '/api/v1/storage/uploads', {
          category,
          byte_size,
          filename: 'report.txt',
          content_type: 'text/plain',
          sha256: 'a'.repeat(64),
        });
      const create = (label: string) => request(user, '/api/v1/workspaces', { label });
      const exhausted = (quota_key: string) => ({
        status: 429,
        error: { code: 'BUDGET_EXCEEDED', details: { reason: 'QUOTA_EXCEEDED', quota_key } },
      });
      expect((await view(user)).usage).toMatchObject({
        storageBytesUsed: 0,
        cloudWorkspacesCount: 0,
      });
      await withOwnerTransaction(runtime, user.userId, async (client) => {
        await client.query(
          'INSERT INTO owner_storage_usage(owner_id,committed_bytes,object_count) VALUES($1,1,1)',
          [user.userId],
        );
        await client.query(
          "INSERT INTO cloud_workspaces(id,owner_id,label,status) VALUES(gen_random_uuid(),$1,'Old','archived')",
          [user.userId],
        );
      });
      expect(await reserve(maxAttachmentBytes + 1, 'attachment')).toMatchObject(
        exhausted('maxAttachmentBytes'),
      );
      expect((await reserve(maxAttachmentBytes, 'attachment')).status).toBe(200);
      expect((await reserve(maxStorageBytes - maxAttachmentBytes - 2)).status).toBe(200);
      const uploads = await Promise.all([reserve(1), reserve(1)]);
      expect(uploads.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(uploads.find((r) => r.status === 429)).toMatchObject(exhausted('maxStorageBytes'));
      const workspaces = await Promise.all([create('Alpha'), create('Beta')]);
      expect(workspaces.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(workspaces.find((r) => r.status === 429)).toMatchObject(
        exhausted('maxCloudWorkspaces'),
      );
      expect((await view(user)).usage).toMatchObject({
        storageBytesUsed: maxStorageBytes,
        cloudWorkspacesCount: 1,
      });
      expect((await view(member)).usage).toMatchObject({
        storageBytesUsed: 0,
        cloudWorkspacesCount: 0,
      });

      expect(
        (
          await webhook(
            app,
            'evt_storage',
            'customer.subscription.created',
            Math.floor(Date.now() / 1000),
            subscription(user.userId, 'sub_storage'),
          )
        ).status,
      ).toBe(200);
      expect((await reserve(maxAttachmentBytes + 1, 'attachment')).status).toBe(200);
      expect((await create('Pro')).status).toBe(200);
      expect(await view(user)).toMatchObject({
        planCode: 'pro',
        usage: {
          storageBytesUsed: maxStorageBytes + maxAttachmentBytes + 1,
          cloudWorkspacesCount: 2,
        },
      });

      expect(
        (
          await request(admin, overridesPath, {
            ownerId: user.userId,
            overrides: { maxCloudWorkspaces: 2 },
            reason: 'Workspace cap',
          })
        ).status,
      ).toBe(200);
      expect(await create('Local')).toMatchObject(exhausted('maxCloudWorkspaces'));
      process.env.BILLING_ENABLED = 'false';
      try {
        expect((await view(user)).planCode).toBe('self_hosted_unlimited');
        expect((await create('Local')).status).toBe(200);
        // Local storage still honors the operator cap, independent of the subscription.
        expect(await reserve(1)).toMatchObject({ status: 429, error: { code: 'BUDGET' } });
        delete process.env.MAX_STORAGE_BYTES_PER_OWNER;
        expect((await reserve(PLAN_CATALOG.pro.maxAttachmentBytes + 1, 'attachment')).status).toBe(
          200,
        );
      } finally {
        process.env.MAX_STORAGE_BYTES_PER_OWNER = config.MAX_STORAGE_BYTES_PER_OWNER;
        process.env.BILLING_ENABLED = config.BILLING_ENABLED;
      }
    });

    test('BYOK usage keeps reserves separate from reported counts and filters by owner', async () => {
      await db.pool.query(
        `INSERT INTO account_inference_calls
      (id,owner_id,provider_version_id,purpose,feature_source,model_id,charged_tokens,actual_tokens,prompt_tokens,completion_tokens,dispatched)
      VALUES (gen_random_uuid(),$1,gen_random_uuid(),'service','standing_task','byok',19,19,15,4,true),
             (gen_random_uuid(),$1,gen_random_uuid(),'service','standing_task','byok',4096,NULL,NULL,NULL,true),
             (gen_random_uuid(),$2,gen_random_uuid(),'service','proactive_service','private',5,5,3,2,true)`,
        [member.userId, admin.userId],
      );
      const response = await request(member, '/api/v1/me/usage-summary');
      expect(response).toMatchObject({
        status: 200,
        data: {
          isBillingLedger: false,
          groups: [
            {
              featureSource: 'standing_task',
              modelId: 'byok',
              dispatchedCalls: 2,
              reported: { totalTokens: 19, promptTokens: 15, completionTokens: 4 },
              estimatedReserveTokens: 4096,
              estimatedCalls: 1,
            },
          ],
        },
      });
    });

    test('NOBYPASSRLS: tenant read scope, missing context and forbidden ordinary billing writes', async () => {
      const isolated = await createRlsTestDatabase(databaseUrl!);
      const { appPool, pool, appRole } = isolated;
      try {
        expect(
          (
            await appPool.query(
              'SELECT current_user AS role,rolbypassrls,rolsuper FROM pg_roles WHERE rolname=current_user',
            )
          ).rows,
        ).toEqual([{ role: appRole, rolbypassrls: false, rolsuper: false }]);
        const accountA = await seedAdmittedSession(pool);
        const accountB = await seedAdmittedSession(pool);
        const a = accountA.userId;
        const b = accountB.userId;
        const scoped = createApp({ pool: appPool });
        expect(
          (
            await webhook(
              scoped,
              'evt_rls',
              'customer.subscription.created',
              Math.floor(Date.now() / 1000),
              subscription(a),
            )
          ).status,
        ).toBe(200);
        const overrideId = randomUUID();
        await pool.query(
          `INSERT INTO account_entitlement_overrides(id,owner_id,overrides,reason)
           VALUES($1,$2,$3,'fixture')`,
          [overrideId, a, { maxPersonalBots: 1, historyRetentionDays: 30 }],
        );
        await withOwnerTransaction(appPool, a, (client) =>
          consumePlanQuota(client, a, 'browser_sessions_monthly'),
        );
        for (const table of [
          'account_subscriptions',
          'account_entitlement_overrides',
          'account_quota_usage',
          'billing_subscription_events',
        ]) {
          const sql = `SELECT owner_id FROM ${table}`;
          expect((await appPool.query(sql)).rows).toEqual([]);
          expect(
            await withOwnerRead(appPool, a, async (client) => (await client.query(sql)).rows),
          ).toEqual([{ owner_id: a }]);
          expect(
            await withOwnerRead(appPool, b, async (client) => (await client.query(sql)).rows),
          ).toEqual([]);
        }
        expect(
          (await withOwnerRead(appPool, a, (client) => resolveEffectiveEntitlements(client, a)))
            .planCode,
        ).toBe('pro');
        await expect(
          withOwnerTransaction(appPool, b, (client) =>
            client.query(
              "INSERT INTO account_subscriptions(owner_id,plan_code,billing_status) VALUES ($1,'pro','active')",
              [b],
            ),
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await expect(
          withOwnerTransaction(appPool, b, (client) =>
            consumePlanQuota(client, a, 'web_search_daily'),
          ),
        ).rejects.toMatchObject({ code: '42501' });
        const revokePath = `${overridesPath}/${overrideId}/revoke`;
        expect((await request(accountA, revokePath, {}, {}, scoped)).status).toBe(403);
        expect((await request(accountB, revokePath, {}, {}, scoped)).status).toBe(403);
        expect(
          await withOwnerRead(
            appPool,
            b,
            async (client) =>
              (
                await client.query('SELECT resolve_entitlement_override_owner($1) AS owner_id', [
                  overrideId,
                ])
              ).rows,
          ),
        ).toEqual([{ owner_id: null }]);
        const readTargetLimit = async () =>
          (await withOwnerRead(appPool, a, (client) => resolveEffectiveEntitlements(client, a)))
            .limits.maxPersonalBots;
        expect(await readTargetLimit()).toBe(1);
        await pool.query('INSERT INTO installation_admin(user_id) VALUES($1)', [b]);
        // An unavailable audit sink must not let the revoke commit on its own.
        await pool.query(`
          CREATE FUNCTION fail_override_audit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'fixture audit failure'; END; $$;
          CREATE TRIGGER fail_override_audit BEFORE INSERT ON security_audit_events
            FOR EACH ROW WHEN (NEW.event_type='entitlement.override_change')
            EXECUTE FUNCTION fail_override_audit();
        `);
        try {
          expect((await request(accountB, revokePath, {}, {}, scoped)).status).toBe(500);
          expect(await readTargetLimit()).toBe(1);
        } finally {
          await pool.query('DROP TRIGGER fail_override_audit ON security_audit_events');
        }
        expect(await request(accountB, revokePath, {}, {}, scoped)).toMatchObject({
          status: 200,
          data: { id: overrideId },
        });
        expect(await readTargetLimit()).toBe(PLAN_CATALOG.pro.maxPersonalBots);
        expect(
          (
            await pool.query(
              `SELECT owner_id,actor_id,resource_id FROM security_audit_events
             WHERE event_type='entitlement.override_change'`,
            )
          ).rows,
        ).toEqual([{ owner_id: a, actor_id: b, resource_id: overrideId }]);
      } finally {
        await isolated.close();
      }
    });
  },
);
