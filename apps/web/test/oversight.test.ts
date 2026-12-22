import { expect, test } from 'bun:test';
import type { ActivityEntry, BackgroundPauseState, Oversight } from '@along/contracts';
import type { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { OversightScreen } from '../src/features/oversight/view/oversight-screen';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope as sharedErrorEnvelope, okEnvelope } from './helpers/envelopes';

const running: BackgroundPauseState = { paused: false, until: null, updatedAt: null };
const empty: Oversight = {
  pause: running,
  timeline: { entries: [], unavailable: [] },
  boundaries: { items: [], unavailable: [] },
};
const envelope = (data: unknown) => okEnvelope(data);

async function withScreen(
  data: Oversight,
  run: (screen: {
    container: HTMLDivElement;
    page: Window;
    requests: {
      path: string;
      init?: RequestInit;
      resolve: (response: Response) => void;
      reject: (error: Error) => void;
    }[];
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

const timestamp = '2026-12-13T08:00:00.000Z';
const me = envelope({
  user: { id: '11111111-1111-4111-8111-111111111111', display_name: 'Tester' },
  csrf_token: 'csrf-test',
  confirmed_timezone: null,
});

const errorEnvelope = (status: number, code: string, message: string, reason?: string) =>
  sharedErrorEnvelope(status, code, message, { msg: 'not the public message', reason });

const pauseSection = (container: Element) =>
  container.querySelector('section[aria-labelledby="background-pause-title"]')!;
const pauseButtons = (container: Element) =>
  [...pauseSection(container).querySelectorAll('button')].map((b) => b.textContent?.trim());

test('an aborted pause leaves unknown state and requires an explicit read, not a replay', async () => {
  await withScreen(empty, async ({ container, requests, click }) => {
    await click('无限期暂停');
    expect(requests[0]!.path).toBe('/api/v1/me');
    await act(async () => requests[0]!.resolve(me.clone()));
    const post = requests[1]!;
    expect(post.path).toBe('/api/v1/oversight/background-pause');
    expect(post.init?.method).toBe('POST');
    expect(new Headers(post.init?.headers).get('x-csrf-token')).toBe('csrf-test');
    expect(JSON.parse(String(post.init?.body))).toEqual({ action: 'indefinite' });
    expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
      '后台未暂停',
    );
    await act(async () => post.reject(new DOMException('Interrupted', 'AbortError')));
    expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
      '最新状态未确认',
    );
    expect(pauseButtons(container)).toEqual(['重新读取状态']);
    expect(requests).toHaveLength(2);
    await click('重新读取状态', pauseSection(container).querySelector('[role="alert"]')!);
    expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
      '最新状态未确认',
    );
    expect(requests[2]!.path).toBe('/api/v1/oversight');
    expect(requests[2]!.init?.method).toBeUndefined();
    await act(async () =>
      requests[2]!.resolve(
        envelope({ ...empty, pause: { paused: true, until: null, updatedAt: timestamp } }),
      ),
    );
    expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
      '后台已暂停',
    );
    expect(pauseSection(container).querySelector('time')).toBeNull();
    expect(pauseButtons(container)).toContain('恢复后台');

    await click('恢复后台');
    await act(async () => requests[3]!.resolve(me.clone()));
    expect(JSON.parse(String(requests[4]!.init?.body))).toEqual({ action: 'resume' });
    expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
      '后台已暂停',
    );
    await act(async () => requests[4]!.resolve(envelope({ ...running, updatedAt: timestamp })));
    expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
      '后台未暂停',
    );
    expect(pauseButtons(container)).not.toContain('恢复后台');
  });
});

test.each([
  { label: 'missing account timezone reason', reason: 'ACCOUNT_TIMEZONE_REQUIRED' as const },
  { label: 'unspecified calculation failure', reason: undefined },
])(
  'a rejected tomorrow pause preserves confirmed state and links to account only for $label',
  async ({ reason }) => {
    const message = reason
      ? '请先在账户设置中保存时区，再使用「暂停到明天」。'
      : '无法计算「暂停到明天」的结束时间。';
    await withScreen(empty, async ({ container, requests, click }) => {
      await click('暂停到明天');
      await act(async () => requests[0]!.resolve(me.clone()));
      await act(async () =>
        requests[1]!.resolve(errorEnvelope(422, 'UNKNOWN_TIMEZONE', message, reason)),
      );
      const pause = pauseSection(container);
      const notice = pause.querySelector('[role="alert"]')!;
      expect(notice.textContent).toContain(message);
      expect(notice.querySelector('a')?.getAttribute('href')).toBe(reason ? '/account' : undefined);
      expect(notice.querySelector('button')).toBeNull();
      expect(pause.querySelector('[role="status"]')?.textContent).toBe('后台未暂停');
      await click('暂停 2 小时', pause);
      await act(async () => requests[2]!.resolve(me.clone()));
      expect(JSON.parse(String(requests[3]!.init?.body))).toEqual({ action: 'two-hours' });
      await act(async () =>
        requests[3]!.resolve(envelope({ paused: true, until: timestamp, updatedAt: timestamp })),
      );
      expect(pause.querySelector('[role="status"]')?.textContent).toBe('后台已暂停');
      expect(pause.querySelector('[role="alert"]')).toBeNull();
    });
  },
);

test('a pause 5xx cannot be treated as a confirmed rejection', async () => {
  await withScreen(empty, async ({ container, requests, click }) => {
    await click('暂停 2 小时');
    await act(async () => requests[0]!.resolve(me.clone()));
    await act(async () =>
      requests[1]!.resolve(errorEnvelope(500, 'INTERNAL_ERROR', '暂时无法处理暂停请求。')),
    );
    const pause = pauseSection(container);
    expect(pause.querySelector('[role="status"]')?.textContent).toBe('最新状态未确认');
    const notice = pause.querySelector('[role="alert"]')!;
    expect(notice.textContent).toContain('暂时无法处理暂停请求。');
    expect(pauseButtons(container)).toEqual(['重新读取状态']);
  });
});

test('a timed pause periodically rechecks server state with a no-store read', async () => {
  await withScreen(empty, async ({ container, page, requests, click }) => {
    let scheduledRefresh: (() => void) | undefined;
    const original = page.setInterval;
    page.setInterval = (callback) => {
      scheduledRefresh = () => callback();
      // Capture the refresh so this test controls when it fires; the component
      // still receives a real timer handle for its cleanup.
      return original.call(page, () => {}, 60_000);
    };
    try {
      await click('暂停到明天');
      await act(async () => requests[0]!.resolve(me.clone()));
      expect(JSON.parse(String(requests[1]!.init?.body))).toEqual({ action: 'until-tomorrow' });
      const until = '2026-12-14T05:00:00.000Z';
      await act(async () =>
        requests[1]!.resolve(envelope({ paused: true, until, updatedAt: timestamp })),
      );
      expect(pauseSection(container).querySelector('time')?.dateTime).toBe(until);
      expect(scheduledRefresh).toBeDefined();
      await act(async () => scheduledRefresh!());
      expect(requests[2]!.path).toBe('/api/v1/oversight');
      expect(requests[2]!.init?.cache).toBe('no-store');
      expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
        '后台已暂停',
      );
      await act(async () => requests[2]!.resolve(envelope(empty)));
      expect(pauseSection(container).querySelector('[role="status"]')?.textContent).toBe(
        '后台未暂停',
      );
      expect(pauseSection(container).querySelector('time')).toBeNull();
    } finally {
      page.setInterval = original;
    }
  });
});

test('failed or invalid refresh removes stale activity until a valid response confirms an empty timeline', async () => {
  await withScreen(
    {
      ...empty,
      timeline: { entries: [fact(5, 'proactive', 'draft', '旧私人草稿')], unavailable: [] },
    },
    async ({ container, page, requests, click }) => {
      const timeline = () =>
        container.querySelector('section[aria-labelledby="activity-timeline-title"]')!;
      expect(timeline().querySelectorAll('ol[aria-label="活动记录"] li')).toHaveLength(1);
      await act(async () => {
        page.document.dispatchEvent(new page.Event('visibilitychange'));
      });
      await act(async () => requests[0]!.resolve(envelope({ ...empty, timeline: null })));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.textContent).not.toContain('旧私人草稿');
      expect(timeline()).toBeNull();

      await click('重新读取');
      await act(async () =>
        requests[1]!.resolve(errorEnvelope(503, 'SOURCE_UNAVAILABLE', '行迹来源暂不可读取。')),
      );
      const notice = container.querySelector('[role="alert"]')!;
      expect(notice.textContent).toContain('行迹来源暂不可读取。');
      expect(notice.textContent).toContain('SOURCE_UNAVAILABLE');
      expect(notice.textContent).toContain('test-error');

      await click('重新读取');
      await act(async () => requests[2]!.resolve(envelope(empty)));
      expect(timeline().querySelector('[role="alert"]') === null).toBe(true);
      expect(timeline().querySelector('ol[aria-label="活动记录"]') === null).toBe(true);
      expect(timeline().querySelector('[role="status"]') !== null).toBe(true);
    },
  );
});

function fact(
  id: number,
  category: ActivityEntry['category'],
  status: ActivityEntry['status'],
  label: string,
): ActivityEntry {
  return {
    id: `test-${id}`,
    recordedAt: `2026-12-13T08:${id.toString().padStart(2, '0')}:00.000Z`,
    category,
    status,
    label,
  };
}

test('only canonical proactive draft paths become downloads, while other permitted links navigate', async () => {
  const base = '/api/v1/proactive-service/matters/11111111-1111-4111-8111-111111111111/drafts';
  const download = `${base}/42`;
  await withScreen(
    {
      ...empty,
      timeline: {
        entries: [
          { ...fact(9, 'proactive', 'draft', '允许下载'), href: download },
          { ...fact(8, 'proactive', 'revoked', '授权已撤回'), href: download },
          { ...fact(7, 'proactive', 'draft', '超出版本范围'), href: `${base}/2147483648` },
          { ...fact(6, 'proactive', 'draft', '不是有效版本'), href: `${base}/0` },
          { ...fact(5, 'proactive', 'draft', '额外查询'), href: `${download}?other=1` },
          { ...fact(4, 'proactive', 'draft', '额外片段'), href: `${download}#other` },
          { ...fact(3, 'proactive', 'draft', '外站地址'), href: `//other.test${download}` },
          { ...fact(2, 'proactive', 'draft', '无效事项'), href: download.replace(/11111111/, 'x') },
          {
            ...fact(1, 'reminder', 'recorded', '提醒事件'),
            href: '/activity?view=reminders#task-events',
          },
        ],
        unavailable: [],
      },
    },
    async ({ container }) => {
      const links = [...container.querySelectorAll('ol[aria-label="活动记录"] a')];
      expect(
        links.map((link) => [
          link.textContent,
          link.getAttribute('href'),
          link.hasAttribute('download'),
        ]),
      ).toEqual([
        ['允许下载', download, true],
        ['提醒事件', '/activity?view=reminders#task-events', false],
      ]);
    },
  );
});

test('unavailable boundaries are announced without hiding other boundary state', async () => {
  await withScreen(
    { ...empty, boundaries: { ...empty.boundaries, unavailable: ['工作区登记'] } },
    async ({ container }) => {
      const messages = [...container.querySelectorAll('[role="alert"]')].map(
        (alert) => alert.textContent,
      );
      expect(messages.some((message) => message?.includes('工作区登记'))).toBe(true);
      expect(
        container.querySelector('section[aria-labelledby="background-usage-title"]'),
      ).toBeNull();
    },
  );
});

test('timeline groups only consecutive completed quiet checks and distinguishes receipts, masked content, and partial data', async () => {
  await withScreen(
    {
      ...empty,
      timeline: {
        entries: [
          fact(9, 'quiet', 'checked', '已核对 9'),
          fact(8, 'quiet', 'checked', '已核对 8'),
          fact(7, 'approval', 'pending', '提醒审批待确认'),
          fact(6, 'quiet', 'checked', '已核对 6'),
          {
            ...fact(5, 'quiet', 'unverifiable', '状态暂不可核验'),
            detail: 'masked detail',
            href: '/forbidden',
          },
          fact(4, 'delivery', 'accepted', '微信'),
          fact(3, 'delivery', 'recorded', 'Along'),
          fact(2, 'delivery', 'unknown', '结果缺失'),
        ],
        unavailable: ['提醒事件'],
      },
      boundaries: {
        items: [
          {
            id: 'proactive',
            label: '主动服务',
            state: '未启用',
            href: '/',
          },
          {
            id: 'proactive-model',
            label: '主动服务模型出站',
            state: '未授权后台模型',
            href: '/models',
          },
        ],
        unavailable: [],
      },
    },
    async ({ container, click }) => {
      // Keep D10 receipt safety claims while checking semantic landmarks for filtering.
      const timeline = container.querySelector(
        'section[aria-labelledby="activity-timeline-title"]',
      )!;
      const list = () => timeline.querySelector('ol[aria-label="活动记录"]');
      const activeFilter = () =>
        timeline.querySelector(
          'div[role="group"][aria-label="行迹筛选"] button[aria-pressed="true"]',
        )?.textContent;

      expect(list()?.textContent).toContain('通道已受理');
      expect(list()?.textContent).toContain('站内已记录');
      expect(list()?.textContent).toContain('结果未知');
      expect(container.textContent).not.toContain('masked detail');
      expect(container.querySelector('a[href="/forbidden"]')).toBeNull();
      const proactive = [...container.querySelectorAll('h3')].find(
        (title) => title.textContent === '主动服务',
      );
      expect(proactive?.closest('li')?.textContent).toContain('未启用');
      expect(container.querySelector('a[aria-label="管理主动服务"]')).toBeNull();
      expect(
        container.querySelector('a[aria-label="管理主动服务模型出站"]')?.getAttribute('href'),
      ).toBe('/models');
      expect(
        container.querySelector('section[aria-labelledby="background-usage-title"]'),
      ).toBeNull();

      await click('静默巡检');
      expect(activeFilter()).toBe('静默巡检');
      expect(timeline.querySelectorAll('details > summary')).toHaveLength(1);
      expect(timeline.querySelector('details > summary')?.textContent).toContain('2');
      expect(list()?.querySelectorAll(':scope > li')).toHaveLength(3);
      expect(list()?.textContent).not.toContain('提醒审批待确认');

      await click('审批');
      expect(activeFilter()).toBe('审批');
      expect(list()?.querySelectorAll(':scope > li')).toHaveLength(1);
      expect(list()?.textContent).toContain('提醒审批待确认');

      await click('提醒');
      expect(activeFilter()).toBe('提醒');
      expect(list()).toBeNull();
      expect(timeline.querySelector('[role="alert"]')?.textContent).toContain('提醒事件');
      expect(timeline.querySelector('[role="status"]')?.textContent).toContain(
        '目前没有可显示的已核验记录',
      );
      expect(timeline.textContent).not.toContain('暂无活动记录');
    },
  );
});
