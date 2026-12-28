import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { createStripeProvider, verifyStripeSignature } from '../src/features/billing/stripe.js';
import { createBillingService } from '../src/features/billing/service.js';
import { createApp } from '../src/http/app.js';

const ownerId = '11111111-1111-4111-8111-111111111111';
const secret = 'whsec_fixture';
const stripeConfig = {
  secretKey: 'sk_test_fixture',
  webhookSecret: secret,
  monthlyPriceId: 'price_monthly',
  yearlyPriceId: 'price_yearly',
  appOrigin: 'http://localhost:3000',
};
const provider = createStripeProvider(stripeConfig);
function sign(body: Uint8Array, timestamp = Math.floor(Date.now() / 1000)) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
}

function subscription(
  created: number,
  status = 'active',
  id = 'sub_fixture',
  price = 'price_monthly',
) {
  return {
    id,
    customer: 'cus_fixture',
    status,
    metadata: { owner_id: ownerId },
    items: { data: [{ price: { id: price }, quantity: 1 }] },
    current_period_start: created - 100,
    current_period_end: created + 86400,
    cancel_at_period_end: false,
  };
}
function event(id: string, type: string, created: number, object: unknown) {
  return Buffer.from(JSON.stringify({ id, type, created, data: { object } }));
}

interface StoredSubscription {
  plan_code: unknown;
  billing_status: unknown;
  provider: unknown;
  provider_customer_id: unknown;
  provider_subscription_id: unknown;
  current_period_start: unknown;
  current_period_end: unknown;
  cancel_at_period_end: unknown;
  grace_until: unknown;
  last_provider_event_at: unknown;
}
function fixture(stripe = provider) {
  let row: StoredSubscription | undefined;
  let pending: Record<string, unknown> | undefined;
  const webhookEvents = new Map<unknown, unknown>();
  const history: unknown[][] = [];
  const audits: unknown[][] = [];
  let connections = 0;
  let scope: unknown;
  let billingWrite = false;
  const toDate = (v: unknown) => (typeof v === 'string' ? new Date(v) : v);
  const client = {
    release() {},
    async query(
      input: string | { text: string; values?: unknown[]; rowMode?: string },
      rawParams: unknown[] = [],
    ) {
      const rawSql = typeof input === 'string' ? input : input.text;
      const params = typeof input === 'string' ? rawParams : (input.values ?? rawParams);
      const arrayMode = typeof input !== 'string' && input.rowMode === 'array';
      const sql = rawSql.replaceAll('"', '');
      const upper = sql.toUpperCase();
      const rowsResult = (rows: Record<string, unknown>[], cols: string[]) => ({
        rows: arrayMode
          ? rows.map((r) => cols.map((c) => (r[c] instanceof Date ? r[c].toISOString() : r[c])))
          : rows,
        rowCount: rows.length,
      });
      if (sql === 'BEGIN') {
        scope = undefined;
        billingWrite = false;
        return { command: sql };
      }
      if (sql === 'COMMIT' || sql === 'ROLLBACK') return { command: sql };
      if (sql.includes("set_config('app.current_owner_id'")) {
        scope = params[0];
        return {};
      }
      if (sql.includes("set_config('app.billing_write'")) {
        billingWrite = true;
        return {};
      }
      if (sql.includes("current_setting('app.current_owner_id'"))
        return { rows: [{ previous: scope }] };
      if (sql.includes('pg_advisory_xact_lock')) return {};
      if (upper.startsWith('SELECT ID FROM USERS'))
        return rowsResult(params[0] === ownerId ? [{ id: ownerId }] : [], ['id']);
      if (upper.includes('INSERT INTO BILLING_WEBHOOK_EVENTS')) {
        if (webhookEvents.has(params[1])) return rowsResult([], ['provider_event_id']);
        webhookEvents.set(params[1], 'processing');
        return rowsResult([{ provider_event_id: params[1] }], ['provider_event_id']);
      }
      if (upper.includes('UPDATE BILLING_WEBHOOK_EVENTS')) {
        const providerEventId = params[3] ?? params[1];
        const status = params[0];
        webhookEvents.set(providerEventId, status);
        return {};
      }
      if (upper.includes('INSERT INTO BILLING_CHECKOUT_SESSIONS')) {
        pending = {
          id: params[0],
          interval: params[3],
          idempotency_key: params[4],
          checkout_url: null,
          expires_at: new Date(Date.now() + 3600000),
        };
        return rowsResult(
          [pending],
          ['id', 'interval', 'idempotency_key', 'checkout_url', 'expires_at'],
        );
      }
      if (upper.includes('FROM BILLING_CHECKOUT_SESSIONS')) {
        const cols = upper.startsWith('SELECT CHECKOUT_URL ')
          ? ['checkout_url']
          : ['id', 'interval', 'idempotency_key', 'checkout_url', 'expires_at'];
        return rowsResult(pending ? [pending] : [], cols);
      }
      if (upper.includes('UPDATE BILLING_CHECKOUT_SESSIONS')) {
        if (pending && sql.includes('provider_session_id =')) pending.checkout_url = params[1];
        if (params[0] === 'completed') pending = undefined;
        return {};
      }
      if (upper.includes('FROM ACCOUNT_SUBSCRIPTIONS')) {
        if (scope !== params[0]) throw new Error('owner scope not bound');
        return rowsResult(row ? [row as unknown as Record<string, unknown>] : [], [
          'plan_code',
          'billing_status',
          'provider',
          'provider_customer_id',
          'provider_subscription_id',
          'current_period_start',
          'current_period_end',
          'cancel_at_period_end',
          'grace_until',
          'last_provider_event_at',
        ]);
      }
      if (upper.includes('INSERT INTO ACCOUNT_SUBSCRIPTIONS')) {
        if (!billingWrite || scope !== params[0]) throw new Error('billing writer scope not bound');
        row = {
          plan_code: params[1],
          billing_status: params[2],
          current_period_start: toDate(params[3]),
          current_period_end: toDate(params[4]),
          cancel_at_period_end: params[5],
          grace_until: toDate(params[6]),
          provider: params[7],
          provider_customer_id: params[8],
          provider_subscription_id: params[9],
          last_provider_event_at: toDate(params[10]),
        };
        return {};
      }
      if (upper.includes('INSERT INTO BILLING_SUBSCRIPTION_EVENTS')) {
        history.push(params);
        return {};
      }
      if (upper.includes('INSERT INTO SECURITY_AUDIT_EVENTS')) {
        audits.push(params);
        return {};
      }
      throw new Error(`unexpected fixture query: ${rawSql}`);
    },
  };
  const pool = {
    async connect() {
      connections++;
      return client;
    },
  } as unknown as Pool;
  const billing = createBillingService(pool, stripe);
  return {
    pool,
    billing,
    get row() {
      return row;
    },
    get connections() {
      return connections;
    },
    webhookEvents,
    history,
    audits,
    deliver: (body: Uint8Array, signature = sign(body)) => billing.processWebhook(body, signature),
  };
}

const originalBillingEnabled = process.env.BILLING_ENABLED;
beforeEach(() => {
  process.env.BILLING_ENABLED = 'true';
});
afterEach(() => {
  if (originalBillingEnabled === undefined) delete process.env.BILLING_ENABLED;
  else process.env.BILLING_ENABLED = originalBillingEnabled;
});

describe('Stripe raw-body signature verification', () => {
  const timestamp = 1770000000;
  const body = Buffer.from('{"data":"你好"}\n');
  const signature = sign(body, timestamp);
  test('valid signature, including multiple v1 values during rotation', () => {
    verifyStripeSignature(body, signature, secret, timestamp * 1000);
    verifyStripeSignature(body, `v1=${'0'.repeat(64)},${signature}`, secret, timestamp * 1000);
  });
  test('tampered body is rejected', () => {
    expect(() =>
      verifyStripeSignature(
        Buffer.concat([body, Buffer.from(' ')]),
        signature,
        secret,
        timestamp * 1000,
      ),
    ).toThrow('signature');
  });
  test('old and future signatures outside five-minute tolerance are rejected', () => {
    expect(() => verifyStripeSignature(body, signature, secret, (timestamp + 301) * 1000)).toThrow(
      'signature',
    );
    expect(() => verifyStripeSignature(body, signature, secret, (timestamp - 301) * 1000)).toThrow(
      'signature',
    );
  });
  test('missing signature is rejected before DB checkout', async () => {
    expect(() => verifyStripeSignature(body, null, secret, timestamp * 1000)).toThrow('signature');
    const f = fixture();
    await expect(f.deliver(body, '')).rejects.toThrow('signature');
    expect(f.connections).toBe(0);
    expect(f.webhookEvents.size).toBe(0);
  });
});

test('checkout retries use the original key and expiry, then reuse the saved URL', async () => {
  const attempts: Parameters<typeof provider.createCheckoutSession>[0][] = [];
  const { billing } = fixture({
    ...provider,
    async createCheckoutSession(input) {
      attempts.push(input);
      if (attempts.length === 1) throw new Error('response lost');
      return { id: 'cs_retry', url: 'https://checkout.example.test/retry' };
    },
  });
  await expect(billing.startCheckout(ownerId, 'monthly')).rejects.toThrow('response lost');
  const session = await billing.startCheckout(ownerId, 'monthly');
  expect(await billing.startCheckout(ownerId, 'monthly')).toEqual(session);
  expect(session).toEqual({ url: 'https://checkout.example.test/retry' });
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.idempotencyKey).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
});

test('Stripe expiry requires the matching session to be expired, including ambiguous responses', async () => {
  const calls: string[] = [];
  let result = 'expired';
  const stripe = createStripeProvider(stripeConfig, async (url, init) => {
    calls.push(`${init.method} ${url}`);
    if (init.method === 'POST' && calls.length !== 1) return new Response(null, { status: 400 });
    return Response.json({ id: 'cs_test', status: result });
  });
  await stripe.expireCheckoutSession('cs_test');
  const path = 'https://api.stripe.com/v1/checkout/sessions/cs_test';
  expect(calls).toEqual([`POST ${path}/expire`]);
  await stripe.expireCheckoutSession('cs_test');
  expect(calls.slice(1)).toEqual([`POST ${path}/expire`, `GET ${path}`]);
  result = 'complete';
  await expect(stripe.expireCheckoutSession('cs_test')).rejects.toMatchObject({ code: 409 });
  result = 'open';
  await expect(stripe.expireCheckoutSession('cs_test')).rejects.toMatchObject({ code: 502 });
  await expect(stripe.expireCheckoutSession('cs_other')).rejects.toMatchObject({ code: 502 });
});

describe('verified subscription events', () => {
  test('replay is applied once and stale events cannot regress the subscription', async () => {
    const f = fixture();
    const now = Math.floor(Date.now() / 1000);
    const newest = event('evt_newest', 'customer.subscription.updated', now, subscription(now));
    expect(await f.deliver(newest)).toEqual({ status: 'processed' });
    expect(await f.deliver(newest)).toEqual({ status: 'duplicate' });
    expect(await f.deliver(newest)).toEqual({ status: 'duplicate' });
    const stale = event(
      'evt_stale',
      'customer.subscription.deleted',
      now - 100,
      subscription(now - 100, 'canceled'),
    );
    expect(await f.deliver(stale)).toEqual({ status: 'ignored' });
    expect(f.row).toMatchObject({ billing_status: 'active', plan_code: 'pro' });
    expect(f.webhookEvents.get('evt_stale')).toBe('ignored');
    expect(f.history).toHaveLength(1);
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]?.[3]).toBe('billing.subscription_change');
  });
  test('same-second created and failed invoice cannot override the live subscription', async () => {
    const now = Math.floor(Date.now() / 1000);
    const live = subscription(now);
    const lookups: string[] = [];
    const f = fixture({
      ...provider,
      async fetchSubscriptionState(id) {
        lookups.push(id);
        const raw = event('live', 'customer.subscription.updated', now, live);
        const current = provider.verifyAndParseWebhook(raw, sign(raw)).subscription;
        if (!current || typeof current === 'string') throw new Error('missing subscription');
        return current;
      },
    });
    await f.deliver(event('update', 'customer.subscription.updated', now, live));
    await f.deliver(
      event('create', 'customer.subscription.created', now, subscription(now, 'incomplete')),
    );
    expect(f.row).toMatchObject({ billing_status: 'active', plan_code: 'pro' });
    await f.deliver(event('failure', 'invoice.payment_failed', now, { subscription: live }));
    expect(f.row).toMatchObject({ billing_status: 'active', grace_until: null });
    live.status = 'canceled';
    await f.deliver(event('cancel', 'customer.subscription.deleted', now, live));
    expect(f.row?.billing_status).toBe('canceled');
    expect(lookups).toEqual([live.id, live.id, live.id]);
  });
  test('deletion arriving before creation establishes a terminal state', async () => {
    const f = fixture();
    const now = Math.floor(Date.now() / 1000);
    expect(
      await f.deliver(
        event('evt_deleted', 'customer.subscription.deleted', now, subscription(now, 'canceled')),
      ),
    ).toEqual({ status: 'processed' });
    expect(
      await f.deliver(
        event('evt_created', 'customer.subscription.created', now - 30, subscription(now - 30)),
      ),
    ).toEqual({ status: 'ignored' });
    expect(f.row?.billing_status).toBe('canceled');
  });
  test('invoice failure starts a finite grace period, retries cannot extend it, cancellation and resubscription are recorded', async () => {
    const f = fixture();
    const now = Math.floor(Date.now() / 1000);
    const active = subscription(now - 100);
    const checkout = event('evt_checkout', 'checkout.session.completed', now - 100, {
      mode: 'subscription',
      subscription: active,
    });
    expect(await f.deliver(checkout)).toEqual({ status: 'processed' });
    const invoice = event('evt_failed', 'invoice.payment_failed', now - 20, {
      subscription: active,
    });
    expect(await f.deliver(invoice)).toEqual({ status: 'processed' });
    const grace = new Date((now - 20 + 7 * 86400) * 1000);
    expect(f.row).toMatchObject({ billing_status: 'past_due', grace_until: grace });
    expect(
      await f.deliver(
        event('evt_retry', 'invoice.payment_failed', now - 10, {
          parent: { subscription_details: { subscription: active } },
        }),
      ),
    ).toEqual({ status: 'processed' });
    expect(f.row?.grace_until).toEqual(grace);
    expect(
      await f.deliver(
        event(
          'evt_cancel',
          'customer.subscription.deleted',
          now - 2,
          subscription(now - 2, 'canceled'),
        ),
      ),
    ).toEqual({ status: 'processed' });
    expect(f.row).toMatchObject({ billing_status: 'canceled', grace_until: null });
    expect(
      await f.deliver(
        event(
          'evt_subscribe',
          'customer.subscription.created',
          now,
          subscription(now, 'active', 'sub_new', 'price_yearly'),
        ),
      ),
    ).toEqual({ status: 'processed' });
    expect(f.row).toMatchObject({ billing_status: 'active', provider_subscription_id: 'sub_new' });
  });
  test('unconfigured prices cannot unlock Pro, and changing away from a configured price removes entitlement', async () => {
    const f = fixture();
    const now = Math.floor(Date.now() / 1000);
    expect(
      await f.deliver(
        event(
          'evt_unknown',
          'customer.subscription.created',
          now - 2,
          subscription(now - 2, 'active', 'sub_fixture', 'price_other'),
        ),
      ),
    ).toEqual({ status: 'ignored' });
    expect(f.row).toBeUndefined();
    await f.deliver(
      event('evt_known', 'customer.subscription.updated', now - 1, subscription(now - 1)),
    );
    expect(
      await f.deliver(
        event(
          'evt_bad_price',
          'customer.subscription.updated',
          now,
          subscription(now, 'active', 'sub_fixture', 'price_other'),
        ),
      ),
    ).toEqual({ status: 'processed' });
    expect(f.row).toMatchObject({ plan_code: 'free', billing_status: 'expired' });
  });
});

test('checkout stamps the owner on the subscription, portal reuses the customer, and lookup normalizes periods', async () => {
  const calls: Request[] = [];
  const stripe = createStripeProvider(
    {
      secretKey: 'test-only',
      webhookSecret: secret,
      monthlyPriceId: 'price_monthly',
      yearlyPriceId: 'price_yearly',
      appOrigin: 'https://app.example.test',
    },
    async (url, init) => {
      const req = new Request(url, init);
      calls.push(req);
      return Response.json(
        req.method === 'GET'
          ? subscription(123456)
          : { id: 'cs_fixture', url: 'https://billing.example.test/session' },
      );
    },
  );
  for (const interval of ['monthly', 'yearly'] as const) {
    const result = await stripe.createCheckoutSession({
      ownerId,
      interval,
      customerId: null,
      idempotencyKey: `key-${interval}`,
      expiresAt: new Date(1800000000000),
    });
    expect(result.id).toBe('cs_fixture');
    expect(result.url).toBe('https://billing.example.test/session');
    const checkout = calls.at(-1)!;
    expect(checkout.url).toBe('https://api.stripe.com/v1/checkout/sessions');
    const form = await checkout.formData();
    expect(checkout.headers.get('idempotency-key')).toBe(`key-${interval}`);
    expect(form.get('expires_at')).toBe('1800000000');
    expect(form.get('subscription_data[metadata][owner_id]')).toBe(ownerId);
    expect(form.get('line_items[0][price]')).toBe(`price_${interval}`);
    expect(form.get('success_url')).toBe('https://app.example.test/?billing=success');
    expect(form.has('customer')).toBe(false);
  }
  await stripe.createPortalSession('cus_fixture');
  const portal = calls.at(-1)!;
  expect(portal.headers.has('idempotency-key')).toBe(false);
  expect(portal.url).toBe('https://api.stripe.com/v1/billing_portal/sessions');
  expect((await portal.formData()).get('customer')).toBe('cus_fixture');
  expect(await stripe.fetchSubscriptionState('sub_fixture')).toMatchObject({
    ownerId,
    hasProPrice: true,
    currentPeriodEnd: new Date((123456 + 86400) * 1000),
  });
  expect(calls.at(-1)!.url).toBe('https://api.stripe.com/v1/subscriptions/sub_fixture');
});

test('anonymous HTTP webhook authenticates the raw body without resolving an actor', async () => {
  const values = {
    STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: secret,
    STRIPE_PRICE_ID_PRO_MONTHLY: 'price_monthly',
    STRIPE_PRICE_ID_PRO_YEARLY: 'price_yearly',
    APP_ORIGIN: 'http://localhost:3000',
  };
  const original = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    const f = fixture();
    let actorCalls = 0;
    const app = createApp({
      pool: f.pool,
      resolveActor: async () => {
        actorCalls++;
        return null;
      },
    });
    const now = Math.floor(Date.now() / 1000);
    const raw = event('evt_http', 'customer.subscription.updated', now, subscription(now));
    const send = (signature: string) =>
      app.handle(
        new Request('http://localhost/api/v1/webhooks/billing/stripe', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'stripe-signature': signature,
            authorization: 'Bearer irrelevant',
          },
          body: raw,
        }),
      );
    expect((await send('invalid')).status).toBe(400);
    expect(f.connections).toBe(0);
    const accepted = await send(sign(raw));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ data: { status: 'processed' } });
    expect(actorCalls).toBe(0);
  } finally {
    original.forEach(([name, value]) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
});
