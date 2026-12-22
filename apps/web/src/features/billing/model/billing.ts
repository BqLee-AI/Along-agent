import {
  BillingStatusSchema,
  EntitlementsViewSchema,
  PlanCodeSchema,
  UsageSummarySchema,
  type PlanCode,
  type UsageSummary,
} from '@along/contracts';
import { z } from 'zod';
import { readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { safeHttpsUrl } from '@/shared/http/safe-url';
import { MeSchema } from '@/shared/session/identity';

export const planNames: Record<PlanCode, string> = {
  free: 'Free',
  pro: 'Pro',
  self_hosted_unlimited: '自托管无限模式',
};

export type Entitlements = z.infer<typeof EntitlementsViewSchema>;
const subscriptionSchema = z.object({
  billing_enabled: z.boolean(),
  plan_code: PlanCodeSchema,
  // Some deployments report no subscription explicitly, others return Free + active.
  billing_status: BillingStatusSchema.or(z.literal('none')),
  current_period_end: z.string().datetime().nullable(),
  cancel_at_period_end: z.boolean(),
  grace_until: z.string().datetime().nullable(),
  portal_available: z.boolean(),
});
export type Subscription = z.infer<typeof subscriptionSchema>;

export function resolveSubscriptionActions(
  subscription: Subscription,
  entitlements: Entitlements | null,
) {
  const { billing_enabled, billing_status, plan_code, portal_available } = subscription;
  const effectivePlan = entitlements?.planCode;
  if (
    !billing_enabled ||
    plan_code === 'self_hosted_unlimited' ||
    effectivePlan === 'self_hosted_unlimited'
  ) {
    return { checkout: false, portal: false };
  }

  // A canceled Pro may still be paid through period end. Only the server's
  // effective plan confirms downgrade; past_due still owns the subscription.
  const ended =
    billing_status === 'canceled' || billing_status === 'expired' || billing_status === 'none';
  const checkout =
    billing_status !== 'past_due' &&
    effectivePlan !== 'pro' &&
    (plan_code === 'free' || (ended && effectivePlan === 'free'));
  return { checkout, portal: portal_available };
}

export async function readEntitlements(signal: AbortSignal) {
  const response = await api.api.v1.me.entitlements.get({ fetch: { signal } });
  return EntitlementsViewSchema.parse(await readEnvelope(response));
}

export async function readSubscription(signal: AbortSignal) {
  const response = await api.api.v1.billing.subscription.get({ fetch: { signal } });
  return subscriptionSchema.parse(await readEnvelope(response));
}

export async function readUsage(signal: AbortSignal) {
  const response = await api.api.v1.me['usage-summary'].get({ fetch: { signal } });
  return UsageSummarySchema.parse(await readEnvelope(response));
}

export async function readBillingIdentity(signal: AbortSignal) {
  const response = await api.api.v1.me.get({ fetch: { signal } });
  return MeSchema.parse(await readEnvelope(response));
}

export type BillingAction = 'monthly' | 'yearly' | 'portal' | 'cancel';
export async function writeBilling(action: BillingAction, csrf: string, signal: AbortSignal) {
  const billing = api.api.v1.billing;
  const options = writeOptions(csrf, signal);
  if (action === 'cancel') {
    const response = await billing.checkout.cancel.post(undefined, options);
    return z.object({ canceled: z.boolean() }).parse(await readEnvelope(response));
  }
  const response =
    action === 'portal'
      ? await billing.portal.post(undefined, options)
      : await billing.checkout.post({ interval: action }, options);
  const result = await readEnvelope(response);
  const url = safeHttpsUrl(z.object({ url: z.string() }).parse(result).url);
  if (!url) throw new Error('无法打开支付服务。');
  return { url: url.href };
}

type UsageRow = Omit<UsageSummary['groups'][number], 'purpose'>;
function sumReported(a: number | null, b: number | null) {
  return a === null ? b : b === null ? a : a + b;
}

// The API also groups by purpose. Merge only within the same source and model;
// missing provider totals must stay unknown, never zero or a reserve estimate.
export function groupUsage(groups: UsageSummary['groups']) {
  const rows = new Map<string, UsageRow>();
  for (const group of groups) {
    const key = JSON.stringify([group.featureSource, group.modelId]);
    const row = rows.get(key);
    if (!row) {
      rows.set(key, { ...group, reported: { ...group.reported } });
      continue;
    }
    row.dispatchedCalls += group.dispatchedCalls;
    row.unknownDispatchCalls += group.unknownDispatchCalls;
    row.estimatedCalls += group.estimatedCalls;
    row.estimatedReserveTokens = sumReported(
      row.estimatedReserveTokens,
      group.estimatedReserveTokens,
    );
    for (const field of ['promptTokens', 'completionTokens', 'totalTokens'] as const) {
      row.reported[field] = sumReported(row.reported[field], group.reported[field]);
    }
    row.reported.promptReportedCalls += group.reported.promptReportedCalls;
    row.reported.completionReportedCalls += group.reported.completionReportedCalls;
    row.reported.totalReportedCalls += group.reported.totalReportedCalls;
  }
  return rows;
}
