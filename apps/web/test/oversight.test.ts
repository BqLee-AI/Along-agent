import { expect, test } from 'bun:test';
import type { ActivityEntry, BackgroundPauseState, Oversight } from '@along/contracts';
import type { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { OversightScreen } from '../src/features/oversight/view/oversight-screen';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const running: BackgroundPauseState = { paused: false, until: null, updatedAt: null };
const empty: Oversight = {
  pause: running,
  timeline: { entries: [], unavailable: [] },
  boundaries: { items: [], unavailable: [] },
};
const ts = '2026-12-13T08:00:00.000Z';
const me = meEnvelope({ displayName: 'Tester', csrfToken: 'csrf-test' });
const pauseEl = (c: Element) =>
  c.querySelector('section[aria-labelledby="background-pause-title"]')!;
const pauseBtns = (c: Element) =>
  [...pauseEl(c).querySelectorAll('button')].map((b) => b.textContent?.trim());
const fact = (
  id: number,
  category: ActivityEntry['category'],
  status: ActivityEntry['status'],
  label: string,
): ActivityEntry => ({
  id: `test-${id}`,
  recordedAt: `2026-12-13T08:${String(id).padStart(2, '0')}:00.000Z`,
  category,
  status,
  label,
});

async function withScreen(
  data: Oversight,
  run: (ctx: {
    container: HTMLDivElement;
    page: Window;
    requests: Array<{
      path: string;
      init?: RequestInit;
      resolve: (r: Response) => void;
      reject: (e: Error) => void;
    }>;
    click: (label: string, scope?: Element) => Promise<void>;
  }) => Promise<void>,
) {
  const requests: Parameters<typeof run>[0]['requests'] = [];
  await withTestDom(
    {
      url: 'http://web.test/activity',
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        const { promise, resolve, reject } = Promise.withResolvers<Response>();
        requests.push({ path: String(input), init, resolve, reject });
        return promise;
      }) as typeof fetch,
    },
    async ({ page, dom }) => {
      const { container } = await dom.mount(
        createElement(OversightScreen, { initial: { ok: true, data } }),
      );
      await run({
        container,
        page,
        requests,
        click: (label, scope = container) => clickButtonByText(scope, label),
      });
    },
  );
}

test('aborted or 5xx pause enters unknown state and requires explicit GET read before resuming', async () => {
  await withScreen(empty, async ({ container, requests, click }) => {
    await click('无限期暂停');
    await act(async () => requests[0]!.resolve(me.clone()));
    expect(new Headers(requests[1]!.init?.headers).get('x-csrf-token')).toBe('csrf-test');
    await act(async () => requests[1]!.reject(new DOMException('Interrupted', 'AbortError')));
    expect(pauseEl(container).querySelector('[role="status"]')?.textContent).toBe('最新状态未确认');
    expect(pauseBtns(container)).toEqual(['重新读取状态']);

    await click('重新读取状态', pauseEl(container).querySelector('[role="alert"]')!);
    expect([requests[2]!.path, requests[2]!.init?.method]).toEqual([
      '/api/v1/oversight',
      undefined,
    ]);
    await act(async () =>
      requests[2]!.resolve(
        okEnvelope({ ...empty, pause: { paused: true, until: null, updatedAt: ts } }),
      ),
    );
    expect(pauseEl(container).querySelector('[role="status"]')?.textContent).toBe('后台已暂停');

    await click('恢复后台');
    await act(async () => requests[3]!.resolve(me.clone()));
    await act(async () => requests[4]!.resolve(okEnvelope({ ...running, updatedAt: ts })));
    expect(pauseEl(container).querySelector('[role="status"]')?.textContent).toBe('后台未暂停');

    await click('暂停 2 小时');
    await act(async () => requests[5]!.resolve(me.clone()));
    await act(async () =>
      requests[6]!.resolve(errorEnvelope(500, 'INTERNAL_ERROR', '暂时无法处理暂停请求。')),
    );
    expect(pauseEl(container).querySelector('[role="status"]')?.textContent).toBe('最新状态未确认');
    expect(pauseBtns(container)).toEqual(['重新读取状态']);
  });
});

test.each([
  { reason: 'ACCOUNT_TIMEZONE_REQUIRED' as const, href: '/account' },
  { reason: undefined, href: undefined },
])(
  'rejected tomorrow pause links to account only for missing timezone ($reason)',
  async ({ reason, href }) => {
    await withScreen(empty, async ({ container, requests, click }) => {
      await click('暂停到明天');
      await act(async () => requests[0]!.resolve(me.clone()));
      await act(async () =>
        requests[1]!.resolve(errorEnvelope(422, 'UNKNOWN_TIMEZONE', '时区校验失败', { reason })),
      );
      expect(pauseEl(container).querySelector('[role="alert"] a')?.getAttribute('href')).toBe(href);
      await click('暂停 2 小时', pauseEl(container));
      await act(async () => requests[2]!.resolve(me.clone()));
      await act(async () =>
        requests[3]!.resolve(okEnvelope({ paused: true, until: ts, updatedAt: ts })),
      );
      expect(pauseEl(container).querySelector('[role="status"]')?.textContent).toBe('后台已暂停');
    });
  },
);

test('timed pause rechecks server with no-store and invalid refresh clears stale private drafts', async () => {
  const until = '2026-12-14T05:00:00.000Z';
  await withScreen(
    {
      ...empty,
      timeline: { entries: [fact(5, 'proactive', 'draft', '旧私人草稿')], unavailable: [] },
    },
    async ({ container, page, requests, click }) => {
      let tick: (() => void) | undefined;
      const origInterval = page.setInterval;
      page.setInterval = (cb) => {
        tick = () => cb();
        return origInterval.call(page, () => {}, 60_000);
      };
      try {
        await click('暂停到明天');
        await act(async () => requests[0]!.resolve(me.clone()));
        await act(async () =>
          requests[1]!.resolve(okEnvelope({ paused: true, until, updatedAt: ts })),
        );
        expect(pauseEl(container).querySelector('time')?.dateTime).toBe(until);
        await act(async () => tick!());
        expect([requests[2]!.path, requests[2]!.init?.cache]).toEqual([
          '/api/v1/oversight',
          'no-store',
        ]);
        await act(async () => requests[2]!.resolve(okEnvelope({ ...empty, timeline: null })));
        expect(container.textContent).not.toContain('旧私人草稿');

        await click('重新读取');
        await act(async () =>
          requests[3]!.resolve(errorEnvelope(503, 'SOURCE_UNAVAILABLE', '行迹来源暂不可读取。')),
        );
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(
          'SOURCE_UNAVAILABLE',
        );
        await click('重新读取');
        await act(async () => requests[4]!.resolve(okEnvelope(empty)));
        expect(container.querySelector('ol[aria-label="活动记录"]')).toBeNull();
      } finally {
        page.setInterval = origInterval;
      }
    },
  );
});

test('download link allowlist, quiet grouping, receipt wording, masking, and unavailable boundaries', async () => {
  const base = '/api/v1/proactive-service/matters/11111111-1111-4111-8111-111111111111/drafts';
  const download = `${base}/42`;
  await withScreen(
    {
      ...empty,
      timeline: {
        entries: [
          { ...fact(9, 'proactive', 'draft', '允许下载'), href: download },
          { ...fact(8, 'proactive', 'revoked', '授权已撤回'), href: download },
          { ...fact(7, 'proactive', 'draft', '越界版本'), href: `${base}/0` },
          { ...fact(6, 'proactive', 'draft', '外站地址'), href: `//other.test${download}` },
          { ...fact(5, 'reminder', 'recorded', '提醒事件'), href: '/activity?view=reminders#e' },
          fact(4, 'quiet', 'checked', '已核对 4'),
          fact(3, 'quiet', 'checked', '已核对 3'),
          fact(2, 'approval', 'pending', '提醒审批待确认'),
          {
            ...fact(1, 'quiet', 'unverifiable', '暂不可核验'),
            detail: 'masked detail',
            href: '/forbidden',
          },
          fact(0, 'delivery', 'accepted', '微信'),
        ],
        unavailable: ['提醒事件'],
      },
      boundaries: {
        items: [
          { id: 'proactive-model', label: '主动服务模型出站', state: '未授权', href: '/models' },
        ],
        unavailable: ['工作区登记'],
      },
    },
    async ({ container, click }) => {
      const links = [...container.querySelectorAll('ol[aria-label="活动记录"] a')].map((a) => [
        a.textContent,
        a.getAttribute('href'),
        a.hasAttribute('download'),
      ]);
      expect(links).toEqual([
        ['允许下载', download, true],
        ['提醒事件', '/activity?view=reminders#e', false],
      ]);
      expect(container.textContent).toContain('通道已受理');
      expect(container.textContent).not.toContain('masked detail');
      expect(container.querySelector('a[href="/forbidden"]')).toBeNull();
      expect(container.textContent).toContain('工作区登记');
      expect(
        container.querySelector('a[aria-label="管理主动服务模型出站"]')?.getAttribute('href'),
      ).toBe('/models');
      await click('静默巡检');
      expect(container.querySelector('details > summary')?.textContent).toContain('2');
      await click('审批');
      expect(container.querySelectorAll('ol[aria-label="活动记录"] > li')).toHaveLength(1);
    },
  );
});
