import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  setTransactionOwner,
  withOwnerRead,
  withOwnerTransaction,
  withSystemTransaction,
} from '../../db/transaction.js';
import { isBillingEnabled } from '../entitlements/public.js';
import { ApplicationError, notFound } from '../../platform/errors.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import type { BillingStatus } from '@along/contracts';
import type { BillingInterval, BillingProvider } from './provider.js';

const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

interface SubscriptionRow {
  plan_code: 'free' | 'pro';
  billing_status: BillingStatus;
  provider: string | null;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  current_period_start: Date | null;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
  grace_until: Date | null;
  last_provider_event_at: Date | null;
}
interface PendingCheckout {
  id: string;
  provider: string;
  interval: BillingInterval;
  idempotency_key: string;
  provider_session_id: string | null;
  checkout_url: string | null;
  expires_at: string;
}

function parsePendingCheckout(raw: unknown, providerId: string): PendingCheckout | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as PendingCheckout;
  if (obj.provider !== providerId || !obj.id || !obj.idempotency_key || !obj.expires_at)
    return null;
  return obj;
}

async function savePendingCheckout(
  client: PoolClient,
  ownerId: string,
  pending: PendingCheckout | null,
) {
  await client.query(
    `INSERT INTO account_subscriptions (owner_id, plan_code, billing_status, pending_checkout)
     VALUES ($1, 'free', 'active', $2)
     ON CONFLICT (owner_id) DO UPDATE SET pending_checkout = EXCLUDED.pending_checkout, updated_at = now()`,
    [ownerId, pending ? JSON.stringify(pending) : null],
  );
}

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
  const { rows } = await client.query<SubscriptionRow>(
    `SELECT plan_code, billing_status, provider, provider_customer_id, provider_subscription_id,
            current_period_start, current_period_end, cancel_at_period_end, grace_until, last_provider_event_at
       FROM account_subscriptions WHERE owner_id = $1`,
    [ownerId],
  );
  return rows[0];
}

export async function getBillingSubscription(pool: Pool, ownerId: string) {
  const enabled = isBillingEnabled();
  const row = enabled
    ? await withOwnerRead(pool, ownerId, (client) => readSubscription(client, ownerId))
    : undefined;
  return {
    billing_enabled: enabled,
    plan_code: enabled ? (row?.plan_code ?? 'free') : 'self_hosted_unlimited',
    billing_status: row?.billing_status ?? 'active',
    provider: row?.provider ?? null,
    current_period_start: row?.current_period_start?.toISOString() ?? null,
    current_period_end: row?.current_period_end?.toISOString() ?? null,
    cancel_at_period_end: row?.cancel_at_period_end ?? false,
    grace_until: row?.grace_until?.toISOString() ?? null,
    portal_available: !!row?.provider_customer_id,
  } as const;
}

export function createBillingService(pool: Pool, provider: BillingProvider) {
  function requireEnabled() {
    if (!isBillingEnabled()) throw notFound('billing disabled');
  }
  function createSession(ownerId: string, customerId: string | null, reservation: PendingCheckout) {
    return provider.createCheckoutSession({
      ownerId,
      customerId,
      interval: reservation.interval,
      idempotencyKey: reservation.idempotency_key,
      expiresAt: new Date(reservation.expires_at),
    });
  }
  async function checkoutCustomer(client: PoolClient, ownerId: string) {
    await lockBilling(client, ownerId);
    const row = await readSubscription(client, ownerId);
    if (
      row?.provider_subscription_id &&
      ['active', 'trialing', 'past_due'].includes(row.billing_status)
    )
      throw new ApplicationError(
        409,
        'STATE_CONFLICT',
        'manage the existing subscription in the billing portal',
      );
    return row?.provider === provider.id ? row.provider_customer_id : null;
  }

  return {
    async startCheckout(ownerId: string, interval: BillingInterval) {
      requireEnabled();
      // Commit the key *before* contacting Stripe. A lost response or a failed
      // second COMMIT must retry the same request, including its expiry.
      const reservation = await withOwnerTransaction(pool, ownerId, async (client) => {
        await checkoutCustomer(client, ownerId);
        const {
          rows: [sub],
        } = await client.query<{ pending_checkout: unknown; now: Date }>(
          `SELECT pending_checkout, clock_timestamp() AS now FROM account_subscriptions WHERE owner_id=$1`,
          [ownerId],
        );
        const now =
          sub?.now ??
          (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
        const existing = parsePendingCheckout(sub?.pending_checkout, provider.id);
        if (existing && new Date(existing.expires_at).getTime() > now.getTime()) {
          if (existing.interval !== interval)
            throw new ApplicationError(
              409,
              'STATE_CONFLICT',
              'another checkout interval is pending',
            );
          return existing;
        }
        const expiresAt = new Date(Math.floor(now.getTime() / 1000) * 1000 + 3_600_000);
        const created: PendingCheckout = {
          id: randomUUID(),
          provider: provider.id,
          interval,
          idempotency_key: randomUUID(),
          provider_session_id: null,
          checkout_url: null,
          expires_at: expiresAt.toISOString(),
        };
        await savePendingCheckout(client, ownerId, created);
        return created;
      });
      if (reservation.checkout_url) return { url: reservation.checkout_url };
      return withOwnerTransaction(pool, ownerId, async (client) => {
        // Another request may have filled the reservation, or a webhook may
        // have activated a subscription, between the two transactions.
        const customerId = await checkoutCustomer(client, ownerId);
        const {
          rows: [sub],
        } = await client.query<{ pending_checkout: unknown; now: Date }>(
          `SELECT pending_checkout, clock_timestamp() AS now FROM account_subscriptions WHERE owner_id=$1`,
          [ownerId],
        );
        const current = parsePendingCheckout(sub?.pending_checkout, provider.id);
        if (
          !current ||
          current.id !== reservation.id ||
          new Date(current.expires_at).getTime() <= (sub?.now?.getTime() ?? Date.now())
        )
          throw new ApplicationError(409, 'STATE_CONFLICT', 'checkout no longer pending');
        if (current.checkout_url) return { url: current.checkout_url };
        const session = await createSession(ownerId, customerId, reservation);
        await savePendingCheckout(client, ownerId, {
          ...current,
          provider_session_id: session.id,
          checkout_url: session.url,
        });
        return { url: session.url };
      });
    },
    async cancelCheckout(ownerId: string) {
      requireEnabled();
      return withOwnerTransaction(pool, ownerId, async (client) => {
        await lockBilling(client, ownerId);
        const {
          rows: [sub],
        } = await client.query<{ pending_checkout: unknown; now: Date }>(
          `SELECT pending_checkout, clock_timestamp() AS now FROM account_subscriptions WHERE owner_id=$1 FOR UPDATE`,
          [ownerId],
        );
        const pending = parsePendingCheckout(sub?.pending_checkout, provider.id);
        if (!pending) return { canceled: false };
        const live = new Date(pending.expires_at).getTime() > sub!.now.getTime();
        let sessionId = pending.provider_session_id;
        if (!sessionId && live) {
          // A lost create response can leave a payable session without a saved ID.
          // Replay the durable key under the same lock before expiring it.
          const row = await readSubscription(client, ownerId);
          const customerId = row?.provider === provider.id ? row.provider_customer_id : null;
          sessionId = (await createSession(ownerId, customerId, pending)).id;
        }
        if (sessionId) await provider.expireCheckoutSession(sessionId);
        await savePendingCheckout(client, ownerId, null);
        return { canceled: true };
      });
    },
    async openBillingPortal(ownerId: string) {
      requireEnabled();
      const row = await withOwnerRead(pool, ownerId, (client) => readSubscription(client, ownerId));
      if (row?.provider !== provider.id || !row.provider_customer_id)
        throw notFound('billing customer not found');
      return provider.createPortalSession(row.provider_customer_id);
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
        const inserted = await client.query(
          `INSERT INTO billing_webhook_events
           (provider, provider_event_id, event_type, provider_created_at, payload_sha256, status)
           VALUES ($1, $2, $3, $4, $5, 'processing') ON CONFLICT DO NOTHING`,
          [provider.id, event.id, event.type, event.providerCreatedAt, payloadHash],
        );
        if (!inserted.rowCount) return { status: 'duplicate' as const };
        async function finish(
          status: 'processed' | 'ignored' | 'failed',
          reason: string | null = null,
        ) {
          await client.query(
            `UPDATE billing_webhook_events SET status = $3, processed_at = now(), error_code = $4
              WHERE provider = $1 AND provider_event_id = $2`,
            [provider.id, event.id, status, reason],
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
        const owner = await client.query('SELECT id FROM users WHERE id = $1', [ownerId]);
        if (!owner.rowCount) return finish('ignored', 'UNKNOWN_OWNER');
        const previous = await readSubscription(client, ownerId);
        const previousTime = previous?.last_provider_event_at?.getTime();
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
          previous?.provider === provider.id && previous.provider_subscription_id === state.id;
        if (sameSubscription && previous.provider_customer_id !== state.customerId)
          return finish('ignored', 'CUSTOMER_MISMATCH');
        if (
          !sameSubscription &&
          previous?.provider_subscription_id &&
          ['active', 'trialing'].includes(previous.billing_status)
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
              existing_subscription_id: previous.provider_subscription_id,
            },
          });
          return finish('failed', reason);
        }
        if (
          !sameSubscription &&
          (!state.hasProPrice ||
            (previous?.provider_subscription_id && !['active', 'trialing'].includes(state.status)))
        )
          return finish('ignored', 'UNRELATED_SUBSCRIPTION');
        // A canceled Stripe subscription cannot become active again. A fresh
        // checkout must use a different subscription ID.
        if (
          sameSubscription &&
          previous.billing_status === 'canceled' &&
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
                previous.billing_status === 'past_due' &&
                previous.grace_until) ||
              new Date(event.providerCreatedAt.getTime() + GRACE_MS)
            : null;
        await client.query(
          `INSERT INTO account_subscriptions
           (owner_id, plan_code, billing_status, current_period_start, current_period_end, cancel_at_period_end,
            grace_until, provider, provider_customer_id, provider_subscription_id, last_provider_event_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (owner_id) DO UPDATE SET
             plan_code = EXCLUDED.plan_code, billing_status = EXCLUDED.billing_status,
             current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end,
             cancel_at_period_end = EXCLUDED.cancel_at_period_end, grace_until = EXCLUDED.grace_until,
             provider = EXCLUDED.provider, provider_customer_id = EXCLUDED.provider_customer_id,
             provider_subscription_id = EXCLUDED.provider_subscription_id, last_provider_event_at = EXCLUDED.last_provider_event_at,
             updated_at = now()`,
          [
            ownerId,
            plan,
            status,
            state.currentPeriodStart,
            state.currentPeriodEnd,
            state.cancelAtPeriodEnd,
            graceUntil,
            provider.id,
            state.customerId,
            state.id,
            event.providerCreatedAt,
          ],
        );
        if (status === 'active' || status === 'trialing') {
          await client.query(
            `UPDATE account_subscriptions SET pending_checkout = NULL, updated_at = now()
             WHERE owner_id = $1 AND pending_checkout IS NOT NULL`,
            [ownerId],
          );
        }
        const reason = state.hasProPrice ? event.type : 'unsupported_price';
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
            previous_plan_code: previous?.plan_code ?? null,
            new_plan_code: plan,
            previous_status: previous?.billing_status ?? null,
            new_status: status,
            reason,
          },
        });
        return finish('processed');
      });
    },
  };
}
