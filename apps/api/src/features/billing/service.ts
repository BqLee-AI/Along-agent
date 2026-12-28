import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Pool, PoolClient } from 'pg';
import type { BillingStatus } from '@along/contracts';
import { drizzleClient, toPgDate, toPgIso } from '../../db/drizzle.js';
import {
  setTransactionOwner,
  withOwnerRead,
  withOwnerTransaction,
  withSystemTransaction,
} from '../../db/transaction.js';
import { users } from '../../platform/db/schema/identity.js';
import {
  accountSubscriptions,
  billingCheckoutSessions,
  billingSubscriptionEvents,
  billingWebhookEvents,
} from '../../platform/db/schema/platform.js';
import { isBillingEnabled } from '../entitlements/public.js';
import { ApplicationError, notFound } from '../../platform/errors.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import type { BillingInterval, BillingProvider } from './provider.js';

const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

interface RequestMeta {
  requestId?: string;
  ipAddress?: string | null;
}

// Checkout and webhook writes must serialize even before a subscription exists.
async function lockBilling(client: PoolClient, ownerId: string) {
  await client.query("SELECT set_config('app.billing_write', 'on', true)");
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('along:billing:' || $1::text, 0))",
    [ownerId],
  );
}

async function readSubscription(client: PoolClient, ownerId: string) {
  const [row] = await drizzleClient(client)
    .select({
      planCode: accountSubscriptions.planCode,
      billingStatus: accountSubscriptions.billingStatus,
      provider: accountSubscriptions.provider,
      providerCustomerId: accountSubscriptions.providerCustomerId,
      providerSubscriptionId: accountSubscriptions.providerSubscriptionId,
      currentPeriodStart: accountSubscriptions.currentPeriodStart,
      currentPeriodEnd: accountSubscriptions.currentPeriodEnd,
      cancelAtPeriodEnd: accountSubscriptions.cancelAtPeriodEnd,
      graceUntil: accountSubscriptions.graceUntil,
      lastProviderEventAt: accountSubscriptions.lastProviderEventAt,
    })
    .from(accountSubscriptions)
    .where(eq(accountSubscriptions.ownerId, ownerId));
  return row;
}

export async function getBillingSubscription(pool: Pool, ownerId: string) {
  const enabled = isBillingEnabled();
  const row = enabled
    ? await withOwnerRead(pool, ownerId, (client) => readSubscription(client, ownerId))
    : undefined;
  return {
    billing_enabled: enabled,
    plan_code: enabled
      ? ((row?.planCode as 'free' | 'pro' | undefined) ?? 'free')
      : 'self_hosted_unlimited',
    billing_status: (row?.billingStatus as BillingStatus | undefined) ?? 'active',
    provider: row?.provider ?? null,
    current_period_start: toPgIso(row?.currentPeriodStart),
    current_period_end: toPgIso(row?.currentPeriodEnd),
    cancel_at_period_end: row?.cancelAtPeriodEnd ?? false,
    grace_until: toPgIso(row?.graceUntil),
    portal_available: !!row?.providerCustomerId,
  } as const;
}

export function createBillingService(pool: Pool, provider: BillingProvider) {
  function requireEnabled() {
    if (!isBillingEnabled()) throw notFound('billing disabled');
  }
  function createSession(
    ownerId: string,
    customerId: string | null,
    reservation: { interval: string; idempotencyKey: string; expiresAt: string },
  ) {
    return provider.createCheckoutSession({
      ownerId,
      customerId,
      interval: reservation.interval as BillingInterval,
      idempotencyKey: reservation.idempotencyKey,
      expiresAt: toPgDate(reservation.expiresAt)!,
    });
  }
  async function checkoutCustomer(client: PoolClient, ownerId: string) {
    await lockBilling(client, ownerId);
    const row = await readSubscription(client, ownerId);
    if (
      row?.providerSubscriptionId &&
      ['active', 'trialing', 'past_due'].includes(row.billingStatus)
    )
      throw new ApplicationError(
        409,
        'STATE_CONFLICT',
        'manage the existing subscription in the billing portal',
      );
    return row?.provider === provider.id ? row.providerCustomerId : null;
  }

  return {
    async startCheckout(ownerId: string, interval: BillingInterval) {
      requireEnabled();
      // Commit the key *before* contacting Stripe. A lost response or a failed
      // second COMMIT must retry the same request, including its expiry.
      const reservation = await withOwnerTransaction(pool, ownerId, async (client) => {
        const db = drizzleClient(client);
        await checkoutCustomer(client, ownerId);
        await db
          .update(billingCheckoutSessions)
          .set({ status: 'expired', updatedAt: sql`now()` })
          .where(
            and(
              eq(billingCheckoutSessions.ownerId, ownerId),
              eq(billingCheckoutSessions.provider, provider.id),
              eq(billingCheckoutSessions.status, 'pending'),
              sql`${billingCheckoutSessions.expiresAt} <= clock_timestamp()`,
            ),
          );
        const [pending] = await db
          .select({
            id: billingCheckoutSessions.id,
            interval: billingCheckoutSessions.interval,
            idempotencyKey: billingCheckoutSessions.idempotencyKey,
            checkoutUrl: billingCheckoutSessions.checkoutUrl,
            expiresAt: billingCheckoutSessions.expiresAt,
          })
          .from(billingCheckoutSessions)
          .where(
            and(
              eq(billingCheckoutSessions.ownerId, ownerId),
              eq(billingCheckoutSessions.provider, provider.id),
              eq(billingCheckoutSessions.status, 'pending'),
            ),
          );
        if (pending) {
          if (pending.interval !== interval)
            throw new ApplicationError(
              409,
              'STATE_CONFLICT',
              'another checkout interval is pending',
            );
          return pending;
        }
        const [created] = await db
          .insert(billingCheckoutSessions)
          .values({
            id: randomUUID(),
            ownerId,
            provider: provider.id,
            interval,
            idempotencyKey: randomUUID(),
            status: 'pending',
            expiresAt: sql`date_trunc('second', clock_timestamp()) + interval '1 hour'`,
          })
          .returning({
            id: billingCheckoutSessions.id,
            interval: billingCheckoutSessions.interval,
            idempotencyKey: billingCheckoutSessions.idempotencyKey,
            checkoutUrl: billingCheckoutSessions.checkoutUrl,
            expiresAt: billingCheckoutSessions.expiresAt,
          });
        return created!;
      });
      if (reservation.checkoutUrl) return { url: reservation.checkoutUrl };
      return withOwnerTransaction(pool, ownerId, async (client) => {
        const db = drizzleClient(client);
        // Another request may have filled the reservation, or a webhook may
        // have activated a subscription, between the two transactions.
        const customerId = await checkoutCustomer(client, ownerId);
        const [current] = await db
          .select({ checkoutUrl: billingCheckoutSessions.checkoutUrl })
          .from(billingCheckoutSessions)
          .where(
            and(
              eq(billingCheckoutSessions.id, reservation.id),
              eq(billingCheckoutSessions.status, 'pending'),
              sql`${billingCheckoutSessions.expiresAt} > clock_timestamp()`,
            ),
          );
        if (!current)
          throw new ApplicationError(409, 'STATE_CONFLICT', 'checkout no longer pending');
        if (current.checkoutUrl) return { url: current.checkoutUrl };
        const session = await createSession(ownerId, customerId, reservation);
        await db
          .update(billingCheckoutSessions)
          .set({
            providerSessionId: session.id,
            checkoutUrl: session.url,
            updatedAt: sql`now()`,
          })
          .where(eq(billingCheckoutSessions.id, reservation.id));
        return { url: session.url };
      });
    },
    async cancelCheckout(ownerId: string) {
      requireEnabled();
      return withOwnerTransaction(pool, ownerId, async (client) => {
        const db = drizzleClient(client);
        await lockBilling(client, ownerId);
        const [pending] = await db
          .select({
            id: billingCheckoutSessions.id,
            interval: billingCheckoutSessions.interval,
            idempotencyKey: billingCheckoutSessions.idempotencyKey,
            providerSessionId: billingCheckoutSessions.providerSessionId,
            expiresAt: billingCheckoutSessions.expiresAt,
            live: sql<boolean>`${billingCheckoutSessions.expiresAt} > clock_timestamp()`,
          })
          .from(billingCheckoutSessions)
          .where(
            and(
              eq(billingCheckoutSessions.ownerId, ownerId),
              eq(billingCheckoutSessions.provider, provider.id),
              eq(billingCheckoutSessions.status, 'pending'),
            ),
          )
          .for('update');
        if (!pending) return { canceled: false };
        let sessionId = pending.providerSessionId;
        if (!sessionId && pending.live) {
          // A lost create response can leave a payable session without a saved ID.
          // Replay the durable key under the same lock before expiring it.
          const row = await readSubscription(client, ownerId);
          const customerId = row?.provider === provider.id ? row.providerCustomerId : null;
          sessionId = (await createSession(ownerId, customerId, pending)).id;
        }
        if (sessionId) await provider.expireCheckoutSession(sessionId);
        await db
          .update(billingCheckoutSessions)
          .set({ status: 'canceled', providerSessionId: sessionId, updatedAt: sql`now()` })
          .where(eq(billingCheckoutSessions.id, pending.id));
        return { canceled: true };
      });
    },
    async openBillingPortal(ownerId: string) {
      requireEnabled();
      const row = await withOwnerRead(pool, ownerId, (client) => readSubscription(client, ownerId));
      if (row?.provider !== provider.id || !row.providerCustomerId)
        throw notFound('billing customer not found');
      return provider.createPortalSession(row.providerCustomerId);
    },
    async processWebhook(
      rawBody: Uint8Array,
      signatureHeader: string | null,
      requestMeta: RequestMeta = {},
    ) {
      requireEnabled();
      const event = provider.verifyAndParseWebhook(rawBody, signatureHeader);
      const payloadHash = createHash('sha256').update(rawBody).digest('hex');
      // The event reservation and all effects are in the same transaction. Transient
      // failures roll the reservation back so Stripe may safely retry delivery.
      return withSystemTransaction(pool, async (client) => {
        const db = drizzleClient(client);
        const inserted = await db
          .insert(billingWebhookEvents)
          .values({
            provider: provider.id,
            providerEventId: event.id,
            eventType: event.type,
            providerCreatedAt: event.providerCreatedAt.toISOString(),
            payloadSha256: payloadHash,
            status: 'processing',
          })
          .onConflictDoNothing()
          .returning({ providerEventId: billingWebhookEvents.providerEventId });
        if (!inserted.length) return { status: 'duplicate' as const };
        async function finish(
          status: 'processed' | 'ignored' | 'failed',
          reason: string | null = null,
        ) {
          await db
            .update(billingWebhookEvents)
            .set({ status, processedAt: sql`now()`, errorCode: reason })
            .where(
              and(
                eq(billingWebhookEvents.provider, provider.id),
                eq(billingWebhookEvents.providerEventId, event.id),
              ),
            );
          return { status };
        }
        if (!event.subscription) return finish('ignored', 'UNHANDLED_EVENT');
        let state =
          typeof event.subscription === 'string'
            ? await provider.fetchSubscriptionState(event.subscription)
            : event.subscription;
        if (!state.ownerId) return finish('ignored', 'OWNER_METADATA_MISSING');
        const ownerId = state.ownerId;
        await setTransactionOwner(client, ownerId);
        await lockBilling(client, ownerId);
        const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.id, ownerId));
        if (!owner) return finish('ignored', 'UNKNOWN_OWNER');
        const previous = await readSubscription(client, ownerId);
        const previousTime = toPgDate(previous?.lastProviderEventAt)?.getTime();
        const eventTime = event.providerCreatedAt.getTime();
        if (previousTime !== undefined && previousTime > eventTime)
          return finish('ignored', 'STALE_EVENT');
        const tied = previousTime === eventTime;
        if (tied) {
          // Stripe timestamps have second precision. Only a fresh lookup under
          // the owner lock can order competing snapshots (including invoices).
          if (!state.id) return finish('ignored', 'AMBIGUOUS_EVENT');
          const current = await provider.fetchSubscriptionState(state.id);
          if (!current || current.ownerId !== ownerId || current.id !== state.id)
            return finish('ignored', 'AMBIGUOUS_EVENT');
          state = current;
        }
        const sameSubscription =
          previous?.provider === provider.id && previous.providerSubscriptionId === state.id;
        if (sameSubscription && previous.providerCustomerId !== state.customerId)
          return finish('ignored', 'CUSTOMER_MISMATCH');
        if (
          !sameSubscription &&
          previous?.providerSubscriptionId &&
          ['active', 'trialing'].includes(previous.billingStatus)
        ) {
          const reason = 'CONFLICTING_ACTIVE_SUBSCRIPTION';
          await recordSecurityAuditEvent(client, {
            ownerId,
            eventType: 'billing.subscription_change',
            outcome: 'denied',
            resourceType: 'subscription',
            resourceId: state.id,
            requestId: requestMeta.requestId,
            ipAddress: requestMeta.ipAddress,
            metadata: {
              provider: provider.id,
              event_id: event.id,
              reason,
              existing_subscription_id: previous.providerSubscriptionId,
            },
          });
          return finish('failed', reason);
        }
        if (
          !sameSubscription &&
          (!state.hasProPrice ||
            (previous?.providerSubscriptionId && !['active', 'trialing'].includes(state.status)))
        )
          return finish('ignored', 'UNRELATED_SUBSCRIPTION');
        // A canceled Stripe subscription cannot become active again. A fresh
        // checkout must use a different subscription ID.
        if (
          sameSubscription &&
          previous.billingStatus === 'canceled' &&
          state.status !== 'canceled'
        )
          return finish('ignored', 'CANCELED_SUBSCRIPTION');
        const plan = state.hasProPrice ? 'pro' : 'free';
        const status: BillingStatus = !state.hasProPrice
          ? 'expired'
          : !tied &&
              event.paymentFailed &&
              ['active', 'trialing', 'past_due'].includes(state.status)
            ? 'past_due'
            : state.status;
        const graceUntil =
          status === 'past_due'
            ? (sameSubscription &&
                previous.billingStatus === 'past_due' &&
                toPgDate(previous.graceUntil)) ||
              new Date(event.providerCreatedAt.getTime() + GRACE_MS)
            : null;
        const nextValues = {
          planCode: plan,
          billingStatus: status,
          currentPeriodStart: state.currentPeriodStart?.toISOString() ?? null,
          currentPeriodEnd: state.currentPeriodEnd?.toISOString() ?? null,
          cancelAtPeriodEnd: state.cancelAtPeriodEnd,
          graceUntil: graceUntil?.toISOString() ?? null,
          provider: provider.id,
          providerCustomerId: state.customerId,
          providerSubscriptionId: state.id,
          lastProviderEventAt: event.providerCreatedAt.toISOString(),
        };
        await db
          .insert(accountSubscriptions)
          .values({ ownerId, ...nextValues })
          .onConflictDoUpdate({
            target: accountSubscriptions.ownerId,
            set: { ...nextValues, updatedAt: sql`now()` },
          });
        if (status === 'active' || status === 'trialing') {
          await db
            .update(billingCheckoutSessions)
            .set({ status: 'completed', updatedAt: sql`now()` })
            .where(
              and(
                eq(billingCheckoutSessions.ownerId, ownerId),
                eq(billingCheckoutSessions.provider, provider.id),
                eq(billingCheckoutSessions.status, 'pending'),
              ),
            );
        }
        const reason = state.hasProPrice ? event.type : 'unsupported_price';
        await db.insert(billingSubscriptionEvents).values({
          id: randomUUID(),
          ownerId,
          provider: provider.id,
          providerEventId: event.id,
          previousPlanCode: previous?.planCode ?? null,
          newPlanCode: plan,
          previousStatus: previous?.billingStatus ?? null,
          newStatus: status,
          reason,
        });
        await recordSecurityAuditEvent(client, {
          ownerId,
          eventType: 'billing.subscription_change',
          outcome: 'succeeded',
          resourceType: 'subscription',
          resourceId: state.id,
          requestId: requestMeta.requestId,
          ipAddress: requestMeta.ipAddress,
          metadata: {
            provider: provider.id,
            event_id: event.id,
            previous_plan_code: previous?.planCode ?? null,
            new_plan_code: plan,
            previous_status: previous?.billingStatus ?? null,
            new_status: status,
            reason,
          },
        });
        return finish('processed');
      });
    },
  };
}
