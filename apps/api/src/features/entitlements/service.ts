import {
  EntitlementLimitsSchema,
  PLAN_CATALOG,
  type BillingStatus,
  type EffectiveEntitlements,
} from '@along/contracts';
import { and, eq, or } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { drizzleClient } from '../../db/drizzle.js';
import { accountQuotaUsage } from '../../platform/db/schema/platform.js';
import { ApplicationError } from '../../platform/errors.js';

export function isBillingEnabled(): boolean {
  return process.env.BILLING_ENABLED === 'true';
}

type Subscription = {
  plan_code: 'free' | 'pro' | null;
  billing_status: BillingStatus | null;
  current_period_end: Date | null;
  grace_until: Date | null;
};
type Override = { overrides: unknown; expires_at: Date | null };
const patchSchema = EntitlementLimitsSchema.partial();

export function applyEntitlementPolicy(
  subscription: Subscription,
  patches: Override[],
  now: Date,
): EffectiveEntitlements {
  const billingStatus = subscription.billing_status ?? 'active';
  const inGracePeriod =
    billingStatus === 'past_due' && !!subscription.grace_until && subscription.grace_until > now;
  const eligible =
    billingStatus === 'active' ||
    billingStatus === 'trialing' ||
    inGracePeriod ||
    (billingStatus === 'canceled' &&
      subscription.current_period_end &&
      subscription.current_period_end > now);
  const planCode = eligible && subscription.plan_code ? subscription.plan_code : 'free';
  const limits = { ...PLAN_CATALOG[planCode] };
  // Later grants replace individual keys, not the whole patch. Expiry uncovers earlier grants.
  for (const patch of patches) {
    if (patch.overrides && (!patch.expires_at || patch.expires_at > now)) {
      Object.assign(limits, patchSchema.parse(patch.overrides));
    }
  }
  return { planCode, billingStatus, inGracePeriod, limits };
}

export async function resolveEffectiveEntitlements(
  client: PoolClient,
  ownerId: string,
  now = new Date(),
): Promise<EffectiveEntitlements> {
  if (!isBillingEnabled())
    return {
      planCode: 'self_hosted_unlimited',
      billingStatus: 'active',
      inGracePeriod: false,
      limits: PLAN_CATALOG.self_hosted_unlimited,
    };
  // The owner seed also yields one row for accounts with overrides but no subscription.
  const { rows } = await client.query<Subscription & Override>(
    `SELECT s.plan_code,s.billing_status,s.current_period_end,s.grace_until,o.overrides,o.expires_at
       FROM (SELECT $1::uuid AS owner_id) a
       LEFT JOIN account_subscriptions s USING (owner_id)
       LEFT JOIN account_entitlement_overrides o ON o.owner_id=a.owner_id AND o.revoked_at IS NULL
         AND (o.expires_at IS NULL OR o.expires_at > $2)
       ORDER BY o.created_at,o.id`,
    [ownerId, now],
  );
  return applyEntitlementPolicy(rows[0]!, rows, now);
}

type ResourceKey =
  | 'maxPersonalBots'
  | 'maxPersonalSkills'
  | 'maxStandingTasks'
  | 'maxFeishuLearningRoots'
  | 'maxEmailConnections'
  | 'maxMcpServers'
  | 'maxCloudWorkspaces';

type FeatureKey =
  | 'standingTasksEnabled'
  | 'proactiveServiceEnabled'
  | 'accountMemoryLearningEnabled';
type Meter = 'browser_sessions_monthly' | 'web_search_daily';

function exceeded(quota_key: string, limit: number, current: number) {
  return new ApplicationError(429, 'BUDGET_EXCEEDED', '套餐额度已用完。', {
    reason: 'QUOTA_EXCEEDED',
    quota_key,
    limit,
    current,
    upgrade_required: true,
  });
}

// Each owner supplies its live projection; importing its public barrel here
// would make every feature depend on all other quota consumers.
type CountResource = (client: PoolClient, ownerId: string) => Promise<number>;

/** Keep the same transaction through creation. Under READ COMMITTED the count
 * must be a separate statement after the previous creator has committed. */
async function assertResourceQuota(
  client: PoolClient,
  ownerId: string,
  resourceKey: ResourceKey,
  count: CountResource,
  featureKey?: FeatureKey,
) {
  if (!isBillingEnabled()) return;
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('along:entitlement:' || $1::uuid::text || ':' || $2, 0))`,
    [ownerId, resourceKey],
  );
  const { limits } = await resolveEffectiveEntitlements(client, ownerId);
  if (featureKey) assertFeature(limits, featureKey);
  const limit = limits[resourceKey];
  if (limit === null) return;
  const current = await count(client, ownerId);
  if (current >= limit) throw exceeded(resourceKey, limit, current);
}

export function assertWithinResourceQuota(
  client: PoolClient,
  ownerId: string,
  resourceKey: ResourceKey,
  count: CountResource,
) {
  return assertResourceQuota(client, ownerId, resourceKey, count);
}

export function assertFeatureAndResourceQuota(
  client: PoolClient,
  ownerId: string,
  featureKey: FeatureKey,
  resourceKey: ResourceKey,
  count: CountResource,
) {
  return assertResourceQuota(client, ownerId, resourceKey, count, featureKey);
}

function assertFeature(limits: EffectiveEntitlements['limits'], featureKey: FeatureKey) {
  if (!limits[featureKey]) {
    throw new ApplicationError(403, 'FORBIDDEN', '当前套餐不支持此功能。', {
      reason: 'PLAN_UPGRADE_REQUIRED',
      feature_key: featureKey,
      upgrade_required: true,
    });
  }
}

export async function assertFeatureEnabled(
  client: PoolClient,
  ownerId: string,
  featureKey: FeatureKey,
) {
  if (!isBillingEnabled()) return;
  assertFeature((await resolveEffectiveEntitlements(client, ownerId)).limits, featureKey);
}

async function consumeMeteredQuota(
  client: PoolClient,
  ownerId: string,
  quotaKey: Meter,
  periodKey: string,
  limit: number | null,
) {
  // The conflict predicate serializes concurrent consumers, but cannot block the
  // first insert when an administrator explicitly sets the limit to zero.
  if (limit !== 0) {
    const result = await client.query(
      `INSERT INTO account_quota_usage (owner_id,quota_key,period_key,used_count)
      VALUES ($1,$2,$3,1) ON CONFLICT (owner_id,quota_key,period_key) DO UPDATE
      SET used_count=account_quota_usage.used_count+1,updated_at=now()
      WHERE $4::integer IS NULL OR account_quota_usage.used_count < $4`,
      [ownerId, quotaKey, periodKey, limit],
    );
    if (result.rowCount) return;
  }
  const [row] = await drizzleClient(client)
    .select({ usedCount: accountQuotaUsage.usedCount })
    .from(accountQuotaUsage)
    .where(
      and(
        eq(accountQuotaUsage.ownerId, ownerId),
        eq(accountQuotaUsage.quotaKey, quotaKey),
        eq(accountQuotaUsage.periodKey, periodKey),
      ),
    );
  throw exceeded(quotaKey, limit!, row?.usedCount ?? 0);
}

function periodKey(meter: Meter, now: Date) {
  return now.toISOString().slice(0, meter === 'web_search_daily' ? 10 : 7);
}

export async function consumePlanQuota(client: PoolClient, ownerId: string, quotaKey: Meter) {
  if (!isBillingEnabled()) return;
  const now = new Date();
  const { limits } = await resolveEffectiveEntitlements(client, ownerId, now);
  const limit =
    quotaKey === 'web_search_daily'
      ? limits.dailyWebSearchLimit
      : limits.maxBrowserSessionsPerMonth;
  await consumeMeteredQuota(client, ownerId, quotaKey, periodKey(quotaKey, now), limit);
}

/** Storage owns the transaction and must lock its aggregate before reading the total. */
export async function assertStorageBytesAllowed(
  client: PoolClient,
  ownerId: string,
  currentTotalBytes: number,
  additionalBytes: number,
  attachmentBytes = 0,
) {
  if (!isBillingEnabled() || (additionalBytes <= 0 && attachmentBytes === 0)) return;
  const { maxStorageBytes, maxAttachmentBytes } = (
    await resolveEffectiveEntitlements(client, ownerId)
  ).limits;
  // Replacement credit applies to storage growth, never to a single attachment's size.
  if (maxAttachmentBytes !== null && attachmentBytes > maxAttachmentBytes)
    throw exceeded('maxAttachmentBytes', maxAttachmentBytes, attachmentBytes);
  if (
    additionalBytes > 0 &&
    maxStorageBytes !== null &&
    additionalBytes > maxStorageBytes - currentTotalBytes
  ) {
    throw exceeded('maxStorageBytes', maxStorageBytes, currentTotalBytes);
  }
}

export async function resolveOwnerMaxConcurrentRuns(client: PoolClient, ownerId: string) {
  return (await resolveEffectiveEntitlements(client, ownerId)).limits.maxConcurrentRuns;
}

// Worker discovery must filter saturated owners before LIMIT or a full batch
// of Free accounts can starve other tenants. Admission rechecks under lock.
// Keep JSON null (explicitly unlimited) distinct from a missing override.
export function ownerRunLimitSql(owner: string) {
  return `NULLIF(COALESCE(
    (SELECT overrides->'maxConcurrentRuns' FROM account_entitlement_overrides
     WHERE owner_id=${owner} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>statement_timestamp())
       AND overrides ? 'maxConcurrentRuns' ORDER BY created_at DESC,id DESC LIMIT 1),
    CASE WHEN EXISTS (SELECT FROM account_subscriptions WHERE owner_id=${owner} AND plan_code='pro'
      AND (billing_status IN ('active','trialing')
        OR (billing_status='past_due' AND grace_until>statement_timestamp())
        OR (billing_status='canceled' AND current_period_end>statement_timestamp())))
      THEN '${PLAN_CATALOG.pro.maxConcurrentRuns}'::jsonb ELSE '${PLAN_CATALOG.free.maxConcurrentRuns}'::jsonb END
  ), 'null'::jsonb)::integer`;
}

export async function readMeteredUsage(client: PoolClient, ownerId: string, now: Date) {
  const rows = await drizzleClient(client)
    .select({
      quotaKey: accountQuotaUsage.quotaKey,
      usedCount: accountQuotaUsage.usedCount,
    })
    .from(accountQuotaUsage)
    .where(
      and(
        eq(accountQuotaUsage.ownerId, ownerId),
        or(
          and(
            eq(accountQuotaUsage.quotaKey, 'web_search_daily'),
            eq(accountQuotaUsage.periodKey, periodKey('web_search_daily', now)),
          ),
          and(
            eq(accountQuotaUsage.quotaKey, 'browser_sessions_monthly'),
            eq(accountQuotaUsage.periodKey, periodKey('browser_sessions_monthly', now)),
          ),
        ),
      ),
    );
  return {
    browserSessionsThisMonth:
      rows.find((row) => row.quotaKey === 'browser_sessions_monthly')?.usedCount ?? 0,
    webSearchesToday: rows.find((row) => row.quotaKey === 'web_search_daily')?.usedCount ?? 0,
  };
}
