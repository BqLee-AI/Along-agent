import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { PLAN_CATALOG, type UsageSummary } from '@along/contracts';
import { BillingScreen } from '../src/features/billing/view/billing-screen';
import { formatBytes, quotaPercent } from '../src/shared/format/bytes';
import { groupUsage, writeBilling } from '../src/features/billing/model/billing';
import { isSettingsPath } from '../src/features/capabilities/model/capabilities';
import { isWorkspacePath, shellLocation, workspaceHref } from '../src/shell/model/navigation';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const usage = {
  personalBots: 4,
  personalSkills: 2,
  standingTasks: 1,
  feishuLearningRoots: 0,
  emailConnections: 0,
  mcpServers: 0,
  concurrentRuns: 0,
  storageBytesUsed: 1536,
  cloudWorkspacesCount: 1,
  browserSessionsThisMonth: 2,
  webSearchesToday: 4,
};
const baseSub = {
  billing_enabled: true,
  plan_code: 'free',
  billing_status: 'active',
  provider: null,
  current_period_start: null,
  current_period_end: null,
  cancel_at_period_end: false,
  grace_until: null,
  portal_available: false,
};
const group: UsageSummary['groups'][number] = {
  modelId: 'model-A',
  featureSource: null,
  purpose: 'memory',
  dispatchedCalls: 1,
  unknownDispatchCalls: 1,
  estimatedReserveTokens: 170,
  estimatedCalls: 1,
  reported: {
    promptTokens: 0,
    completionTokens: null,
    totalTokens: null,
    promptReportedCalls: 1,
    completionReportedCalls: 0,
    totalReportedCalls: 0,
  },
};
const quotas = (
  planCode: 'pro' | 'free' | 'self_hosted_unlimited',
  billingStatus = 'active',
  inGracePeriod = false,
) => okEnvelope({ planCode, billingStatus, inGracePeriod, limits: PLAN_CATALOG[planCode], usage });

describe('billing helpers, routing and safeHttpsUrl', () => {
  it('routes billing inside settings with conversation_id, formats quotas, groups usage and enforces HTTPS URLs', async () => {
    const { selection } = shellLocation('/', `conversation_id=${workspaceId}`);
    expect([
      isSettingsPath('/billing'),
      isWorkspacePath('/billing'),
      workspaceHref('/billing', selection),
    ]).toEqual([true, true, `/billing?conversation_id=${workspaceId}`]);
    expect([shellLocation('/sign-up', '').authPage, workspaceHref('/sign-up', selection)]).toEqual([
      true,
      '/sign-up',
    ]);
    expect([formatBytes(null), formatBytes(0), formatBytes(1536)]).toEqual([
      '不限',
      '0 B',
      '1.5 KiB',
    ]);
    expect([
      quotaPercent(100, null),
      quotaPercent(0, 0),
      quotaPercent(1, 0),
      quotaPercent(3, 2),
      quotaPercent(1, 4),
    ]).toEqual([0, 0, 100, 100, 25]);

    const rows = [
      ...groupUsage([
        group,
        { ...group, purpose: 'service', unknownDispatchCalls: 0, estimatedReserveTokens: 10 },
        { ...group, featureSource: 'account_memory', estimatedReserveTokens: null },
        { ...group, modelId: null },
      ]).values(),
    ];
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      dispatchedCalls: 2,
      unknownDispatchCalls: 1,
      estimatedReserveTokens: 180,
      reported: { promptTokens: 0, promptReportedCalls: 2, totalTokens: null },
    });
    expect([rows[1]!.estimatedReserveTokens, group.reported.promptReportedCalls]).toEqual([
      null,
      1,
    ]);

    await withTestDom(
      {
        fetch: async (input) =>
          okEnvelope({
            url: String(input).endsWith('/portal')
              ? 'https://billing.example.test/manage'
              : 'javascript:void(0)',
          }),
      },
      async () => {
        const signal = new AbortController().signal;
        expect(await writeBilling('portal', 'csrf', signal)).toEqual({
          url: 'https://billing.example.test/manage',
        });
        await expect(writeBilling('monthly', 'csrf', signal)).rejects.toThrow();
      },
    );
  });
});

describe('BillingScreen subscription action resolution and resilience', () => {
  it.each([
    ['free', 'active', 'free', 'checkout'],
    ['pro', 'canceled', 'free', 'checkout'],
    ['pro', 'expired', 'free', 'checkout'],
    ['pro', 'none', 'free', 'checkout'],
    ['pro', 'canceled', 'pro', 'portal'],
    ['pro', 'active', 'free', 'portal'],
    ['pro', 'trialing', 'pro', 'portal'],
    ['pro', 'past_due', 'free', 'portal'],
  ] as const)(
    'resolves %s / %s (effective %s) to %s while usage is pending',
    async (plan_code, billing_status, effective, action) => {
      const writes: string[] = [];
      const destinations: string[] = [];
      await withTestDom(
        {
          fetch: async (input, init) => {
            const path = String(input);
            if (init?.method === 'POST') {
              writes.push(path);
              return okEnvelope({ url: 'https://billing.example.test/session' });
            }
            if (path.endsWith('/me')) return meEnvelope();
            if (path.endsWith('/entitlements'))
              return quotas(effective, billing_status === 'none' ? 'active' : billing_status);
            if (path.endsWith('/subscription'))
              return okEnvelope({ ...baseSub, plan_code, billing_status, portal_available: true });
            return new Promise<Response>(() => {});
          },
        },
        async ({ dom }) => {
          Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...window.location, assign: (u: string) => destinations.push(u) },
          });
          const { container } = await dom.mount(createElement(BillingScreen));
          expect(container.textContent?.includes('升级到 Pro')).toBe(action === 'checkout');
          await clickButtonByText(
            container,
            action === 'checkout' ? '升级到 Pro' : '管理订阅与发票',
          );
          expect([writes, destinations]).toEqual([
            [`/api/v1/billing/${action}`],
            ['https://billing.example.test/session'],
          ]);
        },
      );
    },
  );

  it.each(['network', 'server', 'anonymous'] as const)(
    'distinguishes %s identity failure without hiding quotas',
    async (problem) => {
      await withTestDom(
        {
          fetch: async (input) => {
            const path = String(input);
            if (path.endsWith('/me')) {
              if (problem === 'network') throw new TypeError('offline');
              return problem === 'server'
                ? errorEnvelope(503, 'NOT_READY')
                : meEnvelope({ csrfToken: null });
            }
            if (path.endsWith('/subscription')) return okEnvelope(baseSub);
            if (path.endsWith('/entitlements')) return quotas('free');
            return errorEnvelope(503, 'NOT_READY');
          },
        },
        async ({ dom }) => {
          const { container } = await dom.mount(createElement(BillingScreen));
          expect(container.textContent).toContain('1.5 KiB');
          expect(container.textContent?.includes('请重新登录')).toBe(problem === 'anonymous');
          expect(container.textContent?.includes('无法读取账户信息')).toBe(problem !== 'anonymous');
          expect(container.textContent).not.toContain('升级到 Pro');
        },
      );
    },
  );

  it('refreshes on 30s tick, handles yearly checkout/409 cancel, grace period and self-hosted unlimited', async () => {
    let ended = false;
    let failQuotas = false;
    const ticks: Array<() => void> = [];
    await withTestDom(
      {
        fetch: async (input) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...baseSub,
              plan_code: 'pro',
              billing_status: ended ? 'canceled' : 'active',
              portal_available: true,
            });
          if (path.endsWith('/entitlements'))
            return failQuotas
              ? errorEnvelope(503, 'NOT_READY')
              : ended
                ? quotas('free', 'canceled')
                : quotas('pro');
          return new Promise<Response>(() => {});
        },
      },
      async ({ dom }) => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          value: 'visible',
        });
        const interval = window.setInterval.bind(window);
        Object.defineProperty(window, 'setInterval', {
          configurable: true,
          value: (h: () => void, d: number) => {
            if (d === 30_000) ticks.push(h);
            return interval(h, d);
          },
        });
        const { container } = await dom.mount(createElement(BillingScreen));
        ended = true;
        await act(async () => ticks.forEach((t) => t()));
        expect(container.textContent).toContain('升级到 Pro');
        failQuotas = true;
        await act(async () => ticks.forEach((t) => t()));
        expect(container.textContent).toContain('管理订阅与发票');
        expect(container.textContent).not.toContain('升级到 Pro');
      },
    );

    const writes: Array<[string, string | null, unknown]> = [];
    await withTestDom(
      {
        fetch: async (input, init) => {
          const path = String(input);
          if (init?.method === 'POST') {
            writes.push([
              path,
              new Headers(init.headers).get('x-csrf-token'),
              init.body ? JSON.parse(String(init.body)) : null,
            ]);
            return path.endsWith('cancel')
              ? okEnvelope({ canceled: true })
              : errorEnvelope(409, 'STATE_CONFLICT');
          }
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/entitlements')) return quotas('free');
          if (path.endsWith('/subscription')) return okEnvelope(baseSub);
          return okEnvelope({
            scope: 'account_inference',
            period: 'all_time',
            isBillingLedger: false,
            groups: [group],
          });
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(createElement(BillingScreen));
        expect(container.textContent).toContain('不作为计费账单依据');
        await clickButtonByText(container, '年付');
        await clickButtonByText(container, '升级到 Pro');
        await clickButtonByText(container, '取消待支付结账');
        expect(writes).toEqual([
          ['/api/v1/billing/checkout', 'csrf-test', { interval: 'yearly' }],
          ['/api/v1/billing/checkout/cancel', 'csrf-test', null],
        ]);

        dom.setFetch(async (input) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/entitlements')) return quotas('pro', 'past_due', true);
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...baseSub,
              plan_code: 'pro',
              billing_status: 'past_due',
              grace_until: '2027-01-02T12:00:00.000Z',
              cancel_at_period_end: true,
              portal_available: true,
            });
          return errorEnvelope(503, 'NOT_READY');
        });
        const grace = await dom.mount(createElement(BillingScreen));
        expect(grace.container.textContent).toContain('宽限期');
        expect(grace.container.textContent).toContain('管理订阅与发票');

        dom.setFetch(async (input) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/entitlements')) return quotas('self_hosted_unlimited');
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...baseSub,
              billing_enabled: false,
              plan_code: 'self_hosted_unlimited',
              portal_available: true,
            });
          return okEnvelope({
            scope: 'account_inference',
            period: 'all_time',
            isBillingLedger: false,
            groups: [],
          });
        });
        const selfHosted = await dom.mount(createElement(BillingScreen));
        expect(selfHosted.container.textContent).toContain('自托管无限模式');
        expect(selfHosted.container.textContent).not.toContain('管理订阅与发票');
      },
    );
  });
});
