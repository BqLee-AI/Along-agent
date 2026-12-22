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
  extensionTokens: 0,
  concurrentRuns: 0,
  storageBytesUsed: 1536,
  cloudWorkspacesCount: 1,
  browserSessionsThisMonth: 2,
  webSearchesToday: 4,
};
const subscription = {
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

it('keeps billing inside settings with the current conversation but signup outside the workspace', () => {
  const { selection } = shellLocation('/', `conversation_id=${workspaceId}`);
  expect(isSettingsPath('/billing')).toBe(true);
  expect(isWorkspacePath('/billing')).toBe(true);
  expect(workspaceHref('/billing', selection)).toBe(`/billing?conversation_id=${workspaceId}`);
  expect(shellLocation('/sign-up', '').authPage).toBe(true);
  expect(workspaceHref('/sign-up', selection)).toBe('/sign-up');
});

function quotas(planCode: 'pro' | 'free', billingStatus = 'active') {
  return okEnvelope({
    planCode,
    billingStatus,
    inGracePeriod: false,
    limits: PLAN_CATALOG[planCode],
    usage,
  });
}

describe('subscription actions', () => {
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
    'lets %s / %s with effective %s open %s while usage is still pending',
    async (plan_code, billing_status, effective, action) => {
      const writes: string[] = [];
      const destinations: string[] = [];
      let readingUsage = false;
      await withTestDom(
        {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const path = String(input);
            if (init?.method === 'POST') {
              writes.push(path);
              return okEnvelope({ url: 'https://billing.example.test/session' });
            }
            if (path.endsWith('/me')) return meEnvelope();
            if (path.endsWith('/entitlements'))
              return quotas(effective, billing_status === 'none' ? 'active' : billing_status);
            if (path.endsWith('/subscription'))
              return okEnvelope({
                ...subscription,
                plan_code,
                billing_status,
                portal_available: true,
              });
            if (path.endsWith('/usage-summary')) {
              readingUsage = true;
              return new Promise<Response>(() => {});
            }
            throw new Error(`Unexpected request: ${path}`);
          },
        },
        async ({ dom }) => {
          Object.defineProperty(window, 'location', {
            configurable: true,
            value: { ...window.location, assign: (url: string) => destinations.push(url) },
          });
          const { container } = await dom.mount(createElement(BillingScreen));
          expect(readingUsage).toBe(true);
          expect(container.textContent).toContain('管理订阅与发票');
          expect(container.textContent?.includes('升级到 Pro')).toBe(action === 'checkout');
          await clickButtonByText(
            container,
            action === 'checkout' ? '升级到 Pro' : '管理订阅与发票',
          );
          expect(writes).toEqual([`/api/v1/billing/${action}`]);
          expect(destinations).toEqual(['https://billing.example.test/session']);
        },
      );
    },
  );

  it.each(['network', 'server', 'anonymous'])(
    'distinguishes %s identity state without hiding quotas',
    async (problem) => {
      await withTestDom(
        {
          fetch: async (input: RequestInfo | URL) => {
            const path = String(input);
            if (path.endsWith('/me')) {
              if (problem === 'network') throw new TypeError('offline');
              return problem === 'server'
                ? errorEnvelope(503, 'NOT_READY')
                : meEnvelope({ csrfToken: null });
            }
            if (path.endsWith('/subscription')) return okEnvelope(subscription);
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

  it('keeps an existing portal usable without guessing whether canceled Pro has expired when quotas fail', async () => {
    await withTestDom(
      {
        fetch: async (input: RequestInfo | URL) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...subscription,
              plan_code: 'pro',
              billing_status: 'canceled',
              portal_available: true,
            });
          return errorEnvelope(503, 'NOT_READY');
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(createElement(BillingScreen));
        expect(container.textContent).toContain('无法读取资源额度');
        expect(container.textContent).toContain('管理订阅与发票');
        expect(container.textContent).not.toContain('升级到 Pro');
      },
    );
  });

  it('refreshes both subscription and effective plan on the visible 30-second tick without waiting for usage', async () => {
    let ended = false;
    let usageReads = 0;
    const ticks: Array<() => void> = [];
    await withTestDom(
      {
        fetch: async (input: RequestInfo | URL) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...subscription,
              plan_code: 'pro',
              billing_status: ended ? 'canceled' : 'active',
              portal_available: true,
            });
          if (path.endsWith('/entitlements'))
            return ended ? quotas('free', 'canceled') : quotas('pro');
          usageReads++;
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
          value: (handler: () => void, delay: number) => {
            if (delay === 30_000) ticks.push(handler);
            return interval(handler, delay);
          },
        });
        const { container } = await dom.mount(createElement(BillingScreen));
        expect(container.textContent).not.toContain('升级到 Pro');
        ended = true;
        await act(async () => {
          for (const tick of ticks) tick();
        });
        expect(container.textContent).toContain('已取消');
        expect(container.textContent).toContain('升级到 Pro');
        expect(usageReads).toBe(1);
      },
    );
  });
});

describe('plan and model usage', () => {
  it('distinguishes unlimited, zero, and over-quota values without overflowing a meter', () => {
    expect(formatBytes(null)).toBe('不限');
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(quotaPercent(100, null)).toBe(0);
    expect(quotaPercent(0, 0)).toBe(0);
    expect(quotaPercent(1, 0)).toBe(100);
    expect(quotaPercent(3, 2)).toBe(100);
    expect(quotaPercent(1, 4)).toBe(25);
  });

  it('merges distinct purposes without folding unknown dispatches or reserve estimates into reported totals', () => {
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
    expect(rows[1].estimatedReserveTokens).toBeNull();
    expect(group.reported.promptReportedCalls).toBe(1);
    const [mixed] = groupUsage([
      group,
      {
        ...group,
        purpose: 'service',
        estimatedReserveTokens: null,
        estimatedCalls: 0,
        reported: { ...group.reported, totalTokens: 42, totalReportedCalls: 1 },
      },
    ]).values();
    expect(mixed).toMatchObject({
      reported: { totalTokens: 42, totalReportedCalls: 1 },
      estimatedReserveTokens: 170,
      estimatedCalls: 1,
    });
  });

  it('sends the selected interval and CSRF, resolves pending checkout and keeps estimates separate', async () => {
    const writes: Array<[string, string | null, unknown]> = [];
    await withTestDom(
      {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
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
          if (path.endsWith('/entitlements'))
            return okEnvelope({
              planCode: 'free',
              billingStatus: 'active',
              inGracePeriod: false,
              limits: PLAN_CATALOG.free,
              usage,
            });
          if (path.endsWith('/subscription')) return okEnvelope(subscription);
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
        expect(container.textContent).toContain('1.5 KiB');
        expect(container.textContent).toContain('不作为计费账单依据');
        expect(container.textContent).toContain('发送状态未知 1 次');
        expect(container.textContent).toContain('估算预留 170 Token');
        expect(container.textContent).toContain('未回报');
        await clickButtonByText(container, '年付');
        await clickButtonByText(container, '升级到 Pro');
        await clickButtonByText(container, '取消待支付结账');
        expect(writes).toEqual([
          ['/api/v1/billing/checkout', 'csrf-test', { interval: 'yearly' }],
          ['/api/v1/billing/checkout/cancel', 'csrf-test', null],
        ]);
        expect(container.textContent).toContain('已取消待支付结账');
        expect(container.textContent).not.toContain('管理订阅与发票');
      },
    );
  });

  it('keeps portal access during grace even if telemetry is unavailable', async () => {
    const deadline = '2027-01-02T12:00:00.000Z';
    await withTestDom(
      {
        fetch: async (input: RequestInfo | URL) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/entitlements'))
            return okEnvelope({
              planCode: 'pro',
              billingStatus: 'past_due',
              inGracePeriod: true,
              limits: PLAN_CATALOG.pro,
              usage,
            });
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...subscription,
              plan_code: 'pro',
              billing_status: 'past_due',
              grace_until: deadline,
              current_period_end: deadline,
              cancel_at_period_end: true,
              portal_available: true,
            });
          return errorEnvelope(503, 'NOT_READY');
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(createElement(BillingScreen));
        expect(container.textContent).toContain('管理订阅与发票');
        expect(container.textContent).not.toContain('升级到 Pro');
        expect(container.textContent).toContain('本期结束后取消订阅');
        expect(container.textContent).toContain('宽限期');
        expect(container.textContent).toContain('2027');
        expect(container.textContent).toContain('暂时无法读取自带模型用量');
      },
    );
  });

  it('shows unlimited hosting without an upgrade or portal when billing is disabled', async () => {
    await withTestDom(
      {
        fetch: async (input: RequestInfo | URL) => {
          const path = String(input);
          if (path.endsWith('/me')) return meEnvelope();
          if (path.endsWith('/entitlements'))
            return okEnvelope({
              planCode: 'self_hosted_unlimited',
              billingStatus: 'active',
              inGracePeriod: false,
              limits: PLAN_CATALOG.self_hosted_unlimited,
              usage,
            });
          if (path.endsWith('/subscription'))
            return okEnvelope({
              ...subscription,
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
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(createElement(BillingScreen));
        expect(container.textContent).toContain('自托管无限模式');
        expect(container.textContent).toContain('1.5 KiB / 不限');
        expect(container.textContent).not.toContain('升级到 Pro');
        expect(container.textContent).not.toContain('管理订阅与发票');
      },
    );
  });

  it('only returns HTTPS payment destinations, not untrusted schemes', async () => {
    await withTestDom(
      {
        fetch: async (input: RequestInfo | URL) =>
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
