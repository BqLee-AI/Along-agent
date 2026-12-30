import { Elysia } from 'elysia';
import { z } from 'zod';
import { isIP } from 'node:net';
import type { Pool } from 'pg';
import {
  configuredAppOrigin,
  matchesConfiguredOrigin,
  requireSignedSession,
  type HttpAccess,
} from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { checkDeclaredBodySize, readRawBody } from '../../http/request/body.js';
import { PlanCodeSchema, BillingStatusSchema } from '@along/contracts';
import { connectionOf } from '../../http/transport/metadata.js';
import { ApplicationError, notFound, notReady, validationError } from '../../platform/errors.js';
import { isBillingEnabled } from '../entitlements/public.js';
import { createBillingService, getBillingSubscription } from './service.js';
import { configuredStripeProvider } from './stripe.js';

const checkoutBody = z.object({ interval: z.enum(['monthly', 'yearly']) }).strict();
const sessionResponse = responses(z.object({ url: z.string().url() }));
const webhookResponse = responses(
  z.object({ status: z.enum(['processed', 'ignored', 'duplicate', 'failed']) }),
);
const subscriptionResponse = responses(
  z.object({
    billing_enabled: z.boolean(),
    plan_code: PlanCodeSchema,
    billing_status: BillingStatusSchema,
    provider: z.string().nullable(),
    current_period_start: z.string().datetime().nullable(),
    current_period_end: z.string().datetime().nullable(),
    cancel_at_period_end: z.boolean(),
    grace_until: z.string().datetime().nullable(),
    portal_available: z.boolean(),
  }),
);

export function createBillingController(pool: Pool | null, access: HttpAccess) {
  const origin = configuredAppOrigin();
  // Anonymous traffic is bounded before reading a body or touching PostgreSQL.
  // One fixed window and a capped number of peer keys keeps spoof-resistant
  // transport metadata from becoming an unbounded memory allocation.
  const peers = new Map<string, number>();
  let window = -1;
  function limitWebhook(peer: string) {
    const currentWindow = Math.floor(Date.now() / 60000);
    if (window !== currentWindow) {
      window = currentWindow;
      peers.clear();
    }
    const count = peers.get(peer) ?? 0;
    if (count >= 120 || (!peers.has(peer) && peers.size >= 4096))
      throw new ApplicationError(429, 'RATE_LIMITED', 'billing webhook rate limit exceeded');
    peers.set(peer, count + 1);
  }
  function requirePool() {
    if (!pool) throw notReady();
    return pool;
  }
  function service() {
    if (!isBillingEnabled()) throw notFound('billing disabled');
    return createBillingService(requirePool(), configuredStripeProvider());
  }
  const loginRequired = () =>
    new ApplicationError(403, 'FORBIDDEN', 'signed session required', {
      reason: 'SIGNED_SESSION_REQUIRED',
    });
  async function signedWrite(request: Request) {
    const actor = requireSignedSession(await access.requireActor(request), loginRequired);
    if (!matchesConfiguredOrigin(request, origin))
      throw new ApplicationError(403, 'FORBIDDEN', 'origin mismatch', {
        reason: 'ORIGIN_MISMATCH',
      });
    await access.csrf(request, actor);
    return actor;
  }
  return new Elysia({ name: 'billing', strictPath: true })
    .get(
      '/api/v1/billing/subscription',
      async ({ request }) => {
        const { ownerId } = await access.requireActor(request);
        return okEnvelope(
          await getBillingSubscription(requirePool(), ownerId),
          access.requestId(request),
        );
      },
      { response: subscriptionResponse },
    )
    .post(
      '/api/v1/billing/checkout',
      async ({ request }) => {
        const { ownerId } = await signedWrite(request);
        const billing = service();
        const body = checkoutBody.safeParse(await access.json(request));
        if (!body.success) throw validationError('invalid billing interval');
        return okEnvelope(
          await billing.startCheckout(ownerId, body.data.interval),
          access.requestId(request),
        );
      },
      { parse: 'none', response: sessionResponse },
    )
    .post(
      '/api/v1/billing/checkout/cancel',
      async ({ request }) => {
        const { ownerId } = await signedWrite(request);
        return okEnvelope(await service().cancelCheckout(ownerId), access.requestId(request));
      },
      { parse: 'none', response: responses(z.object({ canceled: z.boolean() })) },
    )
    .post(
      '/api/v1/billing/portal',
      async ({ request }) => {
        const { ownerId } = await signedWrite(request);
        return okEnvelope(await service().openBillingPortal(ownerId), access.requestId(request));
      },
      { parse: 'none', response: sessionResponse },
    )
    .post(
      '/api/v1/webhooks/billing/:provider',
      async ({ request, params }) => {
        const ip = connectionOf(request).remoteAddress;
        limitWebhook(ip ?? 'unknown-peer');
        if (params.provider !== 'stripe') throw notFound('billing provider not found');
        const billing = service();
        const requestId = access.requestId(request);
        checkDeclaredBodySize(request.headers.get('content-length') ?? undefined);
        const body = await readRawBody(request);
        if (!body) throw validationError('missing webhook body');
        const result = await billing.processWebhook(body, request.headers.get('stripe-signature'), {
          requestId,
          ipAddress: ip && isIP(ip) ? ip : null,
        });
        return okEnvelope(result, requestId);
      },
      { parse: 'none', response: webhookResponse },
    );
}
