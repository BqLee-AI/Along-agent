import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError, isUuid, notReady, validationError } from '../../platform/errors.js';
import type { BillingProvider, ProviderSubscriptionState } from './provider.js';

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  monthlyPriceId: string;
  yearlyPriceId: string;
  appOrigin: string;
}

const stripeId = z.string().min(1).max(256);
const epochSeconds = z.number().int().nonnegative().max(253402300799);
const customerId = z.union([stripeId, z.object({ id: stripeId })]);
const period = {
  current_period_start: epochSeconds.nullish(),
  current_period_end: epochSeconds.nullish(),
};
const subscriptionSchema = z.object({
  id: stripeId,
  customer: customerId,
  metadata: z.object({ owner_id: z.string().optional() }).nullish(),
  status: z.enum([
    'active',
    'trialing',
    'past_due',
    'canceled',
    'incomplete',
    'incomplete_expired',
    'unpaid',
    'paused',
  ]),
  items: z.object({
    data: z.array(
      z.object({
        price: z.object({ id: stripeId }),
        quantity: z.number().int().nullish(),
        ...period,
      }),
    ),
    has_more: z.boolean().optional(),
  }),
  cancel_at_period_end: z.boolean().default(false),
  ...period,
});
const subscriptionRef = z.union([stripeId, subscriptionSchema]);
const eventSchema = z.object({
  id: stripeId,
  type: stripeId,
  created: epochSeconds,
  data: z.object({ object: z.unknown() }),
});
const checkoutSchema = z.object({
  mode: z.string(),
  subscription: subscriptionRef.nullish(),
});
const invoiceSchema = z.object({
  subscription: subscriptionRef.nullish(),
  parent: z
    .object({
      subscription_details: z.object({ subscription: subscriptionRef.nullish() }).nullish(),
    })
    .nullish(),
});
function date(value: number | null | undefined): Date | null {
  return value == null ? null : new Date(value * 1000);
}

/** Stripe may include multiple v1 values during secret rotation. Sign the exact bytes received. */
export function verifyStripeSignature(
  rawBody: Uint8Array,
  signatureHeader: string | null,
  secret: string,
  now = Date.now(),
): void {
  const fields = (signatureHeader ?? '').split(',').map((part) => part.trim());
  const timestamps = fields.filter((field) => field.startsWith('t='));
  const timestamp = timestamps[0]?.slice(2);
  if (
    timestamps.length !== 1 ||
    !timestamp ||
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    throw validationError('invalid Stripe webhook signature');
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  if (
    !fields.some(
      (field) =>
        /^v1=[0-9a-f]{64}$/i.test(field) &&
        timingSafeEqual(expected, Buffer.from(field.slice(3), 'hex')),
    )
  )
    throw validationError('invalid Stripe webhook signature');
}

export function configuredStripeProvider(): BillingProvider {
  const {
    STRIPE_SECRET_KEY,
    STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_ID_PRO_MONTHLY,
    STRIPE_PRICE_ID_PRO_YEARLY,
    APP_ORIGIN,
  } = process.env;
  if (
    !STRIPE_SECRET_KEY ||
    !STRIPE_WEBHOOK_SECRET ||
    !STRIPE_PRICE_ID_PRO_MONTHLY ||
    !STRIPE_PRICE_ID_PRO_YEARLY ||
    !APP_ORIGIN
  )
    throw notReady('Stripe billing is not configured');
  return createStripeProvider({
    secretKey: STRIPE_SECRET_KEY,
    webhookSecret: STRIPE_WEBHOOK_SECRET,
    monthlyPriceId: STRIPE_PRICE_ID_PRO_MONTHLY,
    yearlyPriceId: STRIPE_PRICE_ID_PRO_YEARLY,
    appOrigin: APP_ORIGIN,
  });
}

export function createStripeProvider(
  config: StripeConfig,
  transport: (url: string, init: RequestInit) => Promise<Response> = fetch,
): BillingProvider {
  const origin = URL.parse(config.appOrigin);
  if (
    !origin ||
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password
  )
    throw notReady('invalid billing app origin');
  function normalizeSubscription(
    value: z.infer<typeof subscriptionSchema>,
  ): ProviderSubscriptionState {
    const item = value.items.data[0];
    const status = value.status;
    const owner = value.metadata?.owner_id;
    return {
      id: value.id,
      customerId: typeof value.customer === 'string' ? value.customer : value.customer.id,
      ownerId: owner && isUuid(owner) ? owner.toLowerCase() : null,
      status:
        status === 'active' ||
        status === 'trialing' ||
        status === 'past_due' ||
        status === 'canceled'
          ? status
          : 'expired',
      hasProPrice:
        value.items.data.length === 1 &&
        !value.items.has_more &&
        !!item &&
        (item.quantity ?? 1) === 1 &&
        (item.price.id === config.monthlyPriceId || item.price.id === config.yearlyPriceId),
      currentPeriodStart: date(value.current_period_start ?? item?.current_period_start),
      currentPeriodEnd: date(value.current_period_end ?? item?.current_period_end),
      cancelAtPeriodEnd: value.cancel_at_period_end,
    };
  }
  function normalizeRef(value: z.infer<typeof subscriptionRef> | null | undefined) {
    return typeof value === 'string' ? value : value ? normalizeSubscription(value) : null;
  }
  async function request<T extends z.ZodTypeAny>(
    path: string,
    schema: T,
    fields?: URLSearchParams,
    idempotencyKey?: string,
  ): Promise<z.output<T>> {
    try {
      const response = await transport(`https://api.stripe.com/v1/${path}`, {
        method: fields ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${config.secretKey}`,
          'stripe-version': '2024-06-20',
          ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
          ...(fields && { 'content-type': 'application/x-www-form-urlencoded' }),
        },
        ...(fields && { body: fields }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) return schema.parse(await response.json());
    } catch {
      // Never expose provider response bodies, credentials or response URLs in errors.
    }
    throw new ApplicationError(502, 'UPSTREAM_ERROR', 'Stripe request failed');
  }
  const session = z.object({ url: z.string().url().startsWith('https://') });
  return {
    id: 'stripe',
    createCheckoutSession({ ownerId, customerId, interval, idempotencyKey, expiresAt }) {
      const fields = new URLSearchParams({
        mode: 'subscription',
        expires_at: String(Math.floor(expiresAt.getTime() / 1000)),
        'line_items[0][price]':
          interval === 'monthly' ? config.monthlyPriceId : config.yearlyPriceId,
        'line_items[0][quantity]': '1',
        'metadata[owner_id]': ownerId,
        'subscription_data[metadata][owner_id]': ownerId,
        client_reference_id: ownerId,
        success_url: new URL('/?billing=success', origin).href,
        cancel_url: new URL('/?billing=canceled', origin).href,
      });
      if (customerId) fields.set('customer', customerId);
      return request('checkout/sessions', session.extend({ id: stripeId }), fields, idempotencyKey);
    },
    async expireCheckoutSession(sessionId) {
      const path = `checkout/sessions/${encodeURIComponent(sessionId)}`;
      const state = z.object({
        id: z.literal(sessionId),
        status: z.enum(['expired', 'complete', 'open']),
      });
      // Expiring an already closed session fails, as can a lost response. Only
      // an authoritative expired state permits releasing the local checkout slot.
      let checkout;
      try {
        checkout = await request(`${path}/expire`, state, new URLSearchParams());
      } catch (error) {
        if (!(error instanceof ApplicationError) || error.code !== 502) throw error;
        checkout = await request(path, state);
      }
      if (checkout.status === 'complete')
        throw new ApplicationError(409, 'STATE_CONFLICT', 'checkout already completed');
      if (checkout.status !== 'expired')
        throw new ApplicationError(502, 'UPSTREAM_ERROR', 'checkout is still open');
    },
    createPortalSession(customerId) {
      return request(
        'billing_portal/sessions',
        session,
        new URLSearchParams({ customer: customerId, return_url: new URL('/', origin).href }),
      );
    },
    verifyAndParseWebhook(rawBody, signatureHeader) {
      verifyStripeSignature(rawBody, signatureHeader, config.webhookSecret);
      try {
        const event = eventSchema.parse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)),
        );
        let subscription: ProviderSubscriptionState | string | null = null;
        switch (event.type) {
          case 'customer.subscription.created':
          case 'customer.subscription.updated':
          case 'customer.subscription.deleted':
            subscription = normalizeSubscription(subscriptionSchema.parse(event.data.object));
            break;
          case 'checkout.session.completed':
          case 'checkout.session.async_payment_succeeded': {
            const checkout = checkoutSchema.parse(event.data.object);
            if (checkout.mode === 'subscription')
              subscription = normalizeRef(checkout.subscription);
            break;
          }
          case 'invoice.payment_failed':
          case 'invoice.payment_succeeded':
          case 'invoice.paid': {
            const invoice = invoiceSchema.parse(event.data.object);
            subscription = normalizeRef(
              invoice.subscription ?? invoice.parent?.subscription_details?.subscription,
            );
            break;
          }
        }
        return {
          id: event.id,
          type: event.type,
          providerCreatedAt: new Date(event.created * 1000),
          subscription,
          paymentFailed: event.type === 'invoice.payment_failed',
        };
      } catch {
        throw validationError('invalid Stripe webhook payload');
      }
    },
    async fetchSubscriptionState(id) {
      const state = normalizeSubscription(
        await request(`subscriptions/${encodeURIComponent(id)}`, subscriptionSchema),
      );
      if (state.id !== id)
        throw new ApplicationError(502, 'UPSTREAM_ERROR', 'Stripe subscription mismatch');
      return state;
    },
  };
}
