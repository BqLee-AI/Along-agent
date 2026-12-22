import { afterEach, expect, test } from 'bun:test';
import {
  PLAN_CATALOG,
  EntitlementLimitsSchema,
  EntitlementOverridesSchema,
} from '@along/contracts';
import type { PoolClient } from 'pg';
import { applyEntitlementPolicy } from '../src/features/entitlements/service.js';
import {
  assertFeatureEnabled,
  assertFeatureAndResourceQuota,
  assertStorageBytesAllowed,
  resolveEffectiveEntitlements,
} from '../src/features/entitlements/public.js';

const original = process.env.BILLING_ENABLED;
afterEach(() => {
  if (original === undefined) delete process.env.BILLING_ENABLED;
  else process.env.BILLING_ENABLED = original;
});
const now = new Date('2026-12-19T00:00:00Z');
const future = new Date(now.getTime() + 1);
const pro = {
  plan_code: 'pro',
  billing_status: 'active',
  current_period_end: null,
  grace_until: null,
} as const;
const free = { ...pro, plan_code: null, billing_status: null };

test('default self-hosted users have no plan caps, even without a billing schema', async () => {
  for (const value of [undefined, 'false']) {
    if (value === undefined) delete process.env.BILLING_ENABLED;
    else process.env.BILLING_ENABLED = value;
    const result = await resolveEffectiveEntitlements({} as PoolClient, 'owner', now);
    expect(result.planCode).toBe('self_hosted_unlimited');
    for (const [key, limit] of Object.entries(result.limits))
      expect(limit).toBe(key.endsWith('Enabled') ? true : null);
  }
});

test('free without a subscription; trial, cancellation and grace use exclusive end instants', () => {
  expect(applyEntitlementPolicy(free, [], now)).toMatchObject({
    planCode: 'free',
    limits: { maxPersonalBots: 3, proactiveServiceEnabled: true },
  });
  for (const billing_status of ['active', 'trialing'] as const) {
    expect(applyEntitlementPolicy({ ...pro, billing_status }, [], now)).toMatchObject({
      planCode: 'pro',
      limits: { maxPersonalBots: 25, proactiveServiceEnabled: true },
    });
  }
  for (const end of [null, now, future]) {
    const entitled = end === future;
    expect(
      applyEntitlementPolicy({ ...pro, billing_status: 'past_due', grace_until: end }, [], now),
    ).toMatchObject({
      planCode: entitled ? 'pro' : 'free',
      billingStatus: 'past_due',
      inGracePeriod: entitled,
    });
    expect(
      applyEntitlementPolicy(
        { ...pro, billing_status: 'canceled', current_period_end: end },
        [],
        now,
      ),
    ).toMatchObject({ planCode: entitled ? 'pro' : 'free', inGracePeriod: false });
  }
  expect(
    applyEntitlementPolicy(
      { ...pro, billing_status: 'expired', current_period_end: future },
      [],
      now,
    ).planCode,
  ).toBe('free');
});

test('patches compose by field, expire and never mutate the plan catalog', () => {
  const patches = [
    { overrides: { maxPersonalBots: 7, maxStandingTasks: 0 }, expires_at: null },
    { overrides: { maxPersonalBots: null }, expires_at: future },
    { overrides: { maxStandingTasks: 9 }, expires_at: now },
  ];
  expect(applyEntitlementPolicy(free, patches, now).limits).toMatchObject({
    maxPersonalBots: null,
    maxStandingTasks: 0,
  });
  expect(applyEntitlementPolicy(free, patches, future).limits.maxPersonalBots).toBe(7);
  expect(PLAN_CATALOG.free.maxPersonalBots).toBe(3);
  for (const patch of [
    {},
    { planCode: 'pro' },
    { maxPersonalBots: -1 },
    { standingTasksEnabled: null },
  ])
    expect(EntitlementOverridesSchema.safeParse(patch).success).toBe(false);
});

test('retired keys in stored override JSON cannot invalidate or expand entitlements', () => {
  const legacyPatch = { maxPersonalBots: 8, historyRetentionDays: 30, retiredKey: true };
  expect(EntitlementLimitsSchema.partial().parse(legacyPatch)).toEqual({ maxPersonalBots: 8 });
  expect(EntitlementOverridesSchema.parse(legacyPatch)).toEqual({ maxPersonalBots: 8 });
  expect(EntitlementOverridesSchema.safeParse({ historyRetentionDays: 30 }).success).toBe(false);
  expect(
    applyEntitlementPolicy(free, [{ overrides: legacyPatch, expires_at: null }], now).limits,
  ).toEqual({ ...PLAN_CATALOG.free, maxPersonalBots: 8 });
});

test('combined admission denies disabled features before checking resource capacity', async () => {
  process.env.BILLING_ENABLED = 'true';
  const disabledProactiveClient = {
    query: async (sql: string) =>
      sql.includes('account_entitlement_overrides')
        ? { rows: [{ overrides: { proactiveServiceEnabled: false }, expires_at: null }] }
        : { rows: [free] },
  } as unknown as PoolClient;
  const exhausted = () => Promise.resolve(2);
  await expect(
    assertFeatureAndResourceQuota(
      disabledProactiveClient,
      'owner',
      'proactiveServiceEnabled',
      'maxStandingTasks',
      exhausted,
    ),
  ).rejects.toMatchObject({ code: 403, details: { feature_key: 'proactiveServiceEnabled' } });
  await expect(
    assertFeatureAndResourceQuota(
      disabledProactiveClient,
      'owner',
      'standingTasksEnabled',
      'maxStandingTasks',
      exhausted,
    ),
  ).rejects.toMatchObject({
    code: 429,
    details: { quota_key: 'maxStandingTasks', limit: 2, current: 2 },
  });
  await assertFeatureAndResourceQuota(
    disabledProactiveClient,
    'owner',
    'standingTasksEnabled',
    'maxStandingTasks',
    async () => 1,
  );
});

test('disabled feature differs from exhausted storage, and the exact byte cap fits', async () => {
  process.env.BILLING_ENABLED = 'true';
  const client = {
    query: async (sql: string) =>
      sql.includes('account_entitlement_overrides')
        ? { rows: [{ overrides: { proactiveServiceEnabled: false }, expires_at: null }] }
        : { rows: [free] },
  } as unknown as PoolClient;
  await expect(
    assertFeatureEnabled(client, 'owner', 'proactiveServiceEnabled'),
  ).rejects.toMatchObject({
    code: 403,
    errorCode: 'FORBIDDEN',
    details: {
      reason: 'PLAN_UPGRADE_REQUIRED',
      feature_key: 'proactiveServiceEnabled',
      upgrade_required: true,
    },
  });
  const limit = 100 * 1024 ** 2;
  await assertStorageBytesAllowed(client, 'owner', limit - 1, 1);
  await expect(assertStorageBytesAllowed(client, 'owner', limit - 1, 2)).rejects.toMatchObject({
    code: 429,
    errorCode: 'BUDGET_EXCEEDED',
    details: {
      reason: 'QUOTA_EXCEEDED',
      quota_key: 'maxStorageBytes',
      limit,
      current: limit - 1,
      upgrade_required: true,
    },
  });
});
