import type { EntitlementsViewSchema, PlanCode, UsageSummary } from '@along/contracts';
import type { z } from 'zod';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api, writeOptions, type ApiClient, type EdenData } from '@/shared/http/eden';
import { safeHttpsUrl } from '@/shared/http/safe-url';
import { MeSchema } from '@/shared/session/identity';

export const planNames: Record<PlanCode, string> = {
  free: 'Free',
  pro: 'Pro',
  self_hosted_unlimited: '自托管无限模式',
};

export type Entitlements = z.infer<typeof EntitlementsViewSchema>;
export type Subscription = Omit<
  EdenData<ApiClient['api']['v1']['billing']['subscription']['get']>,
  'billing_status'
> & {
  billing_status:
    | EdenData<ApiClient['api']['v1']['billing']['subscription']['get']>['billing_status']
    | 'none';
};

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

export class EntitlementsSessionChanged extends Error {}

export async function readEntitlements(
  ownerId: string | null | undefined,
  signal: AbortSignal,
): Promise<Entitlements> {
  if (ownerId === null) throw new EntitlementsSessionChanged();
  try {
    const data = await readEnvelope(await api.api.v1.me.entitlements.get({ fetch: { signal } }));
    // Check the uncached identity after the read, before this response can reach the page's cache.
    // These are separate HTTP requests: /me is not an atomic assertion of the response's owner.
    if (ownerId && (await readBillingIdentity(signal)).user.id !== ownerId)
      throw new EntitlementsSessionChanged();
    return data;
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 401)
      throw new EntitlementsSessionChanged();
    throw error;
  }
}

export async function readSubscription(signal: AbortSignal): Promise<Subscription> {
  return readEnvelope(await api.api.v1.billing.subscription.get({ fetch: { signal } }));
}

export async function readUsage(signal: AbortSignal): Promise<UsageSummary> {
  return readEnvelope(await api.api.v1.me['usage-summary'].get({ fetch: { signal } }));
}

export async function readBillingIdentity(signal: AbortSignal) {
  return MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
}

export type BillingAction = 'monthly' | 'yearly' | 'portal' | 'cancel';
export async function writeBilling(action: BillingAction, csrf: string, signal: AbortSignal) {
  const billing = api.api.v1.billing;
  const options = writeOptions(csrf, signal);
  if (action === 'cancel') {
    return readEnvelope(await billing.checkout.cancel.post(undefined, options));
  }
  const response =
    action === 'portal'
      ? await billing.portal.post(undefined, options)
      : await billing.checkout.post({ interval: action }, options);
  const result = await readEnvelope(response);
  const url = safeHttpsUrl(typeof result?.url === 'string' ? result.url : '');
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
