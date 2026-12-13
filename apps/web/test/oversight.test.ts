import { expect, test } from 'bun:test';
import type { ActivityEntry, BackgroundPauseState, Oversight } from '@along/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { OversightScreen } from '../src/features/oversight/view/oversight-screen';

const running: BackgroundPauseState = { paused: false, until: null, updatedAt: null };
const empty: Oversight = {
  pause: running,
  timeline: { entries: [], unavailable: [] },
  boundaries: { items: [], unavailable: [], usage: null },
};
const envelope = (data: unknown) =>
  Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'test' });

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
  const page = new Window({ url: 'http://web.test/activity' });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const requests: Parameters<typeof run>[0]['requests'] = [];
  const globals = {
    window: page,
    document: page.document,
    HTMLElement: page.HTMLElement,
    HTMLButtonElement: page.HTMLButtonElement,
    MutationObserver: page.MutationObserver,
    requestAnimationFrame: page.requestAnimationFrame.bind(page),
    cancelAnimationFrame: page.cancelAnimationFrame.bind(page),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      requests.push({ path: String(input), init, resolve, reject });
      return promise;
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(OversightScreen, { initial: { ok: true, data } })),
    );
    await run({
      container,
      page,
      requests,
      async click(label, scope = container) {
        const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
          (item) => item.textContent?.trim() === label,
        );
        if (!button) throw new Error(`Missing button: ${label}`);
        await act(async () => button.click());
      },
    });
  } finally {
    await act(async () => root.unmount());
    await page.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const timestamp = '2026-12-13T08:00:00.000Z';
const me = envelope({
  user: { id: '11111111-1111-4111-8111-111111111111', display_name: 'Tester' },
  csrf_token: 'csrf-test',
  confirmed_timezone: null,
});

const errorEnvelope = (status: number, code: string, message: string, reason?: string) =>
  Response.json(
    {
      code: status,
      msg: 'not the public message',
      data: null,
      error: { code, message, request_id: 'test-error', details: reason ? { reason } : undefined },
      request_id: 'test-error',
    },
    { status },
  );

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
    expect(container.textContent).toContain('后台未暂停');
    expect(container.textContent).not.toContain('后台已暂停');
    await act(async () => post.reject(new DOMException('Interrupted', 'AbortError')));
    expect(container.textContent).toContain('最新状态未确认');
    expect(container.textContent).not.toContain('恢复后台');
    expect(requests).toHaveLength(2);
    expect(
      container.querySelector('section[aria-labelledby="background-pause-title"] button')
        ?.textContent,
    ).toBe('重新读取状态');
    await click('重新读取状态', container.querySelector('[role="alert"]')!);
    expect(container.textContent).toContain('最新状态未确认');
    expect(requests[2]!.path).toBe('/api/v1/oversight');
    expect(requests[2]!.init?.method).toBeUndefined();
    await act(async () =>
      requests[2]!.resolve(
        envelope({ ...empty, pause: { paused: true, until: null, updatedAt: timestamp } }),
      ),
    );
    expect(container.textContent).toContain('后台已暂停');
    expect(container.textContent).toContain('没有截止时间');

    await click('恢复后台');
    await act(async () => requests[3]!.resolve(me.clone()));
    expect(JSON.parse(String(requests[4]!.init?.body))).toEqual({ action: 'resume' });
    expect(container.textContent).toContain('后台已暂停');
    await act(async () => requests[4]!.resolve(envelope({ ...running, updatedAt: timestamp })));
    expect(container.textContent).toContain('后台未暂停');
  });
});

test.each(['ACCOUNT_TIMEZONE_REQUIRED', undefined])(
  'a rejected tomorrow pause preserves confirmed state and links to account only for a missing timezone (%s)',
  async (reason) => {
    const message = reason
      ? '请先在账户设置中保存时区，再使用「暂停到明天」。'
      : '无法计算「暂停到明天」的结束时间。';
    await withScreen(empty, async ({ container, requests, click }) => {
      await click('暂停到明天');
      await act(async () => requests[0]!.resolve(me.clone()));
      await act(async () =>
        requests[1]!.resolve(errorEnvelope(422, 'UNKNOWN_TIMEZONE', message, reason)),
      );
      const pause = container.querySelector('section[aria-labelledby="background-pause-title"]')!;
      const notice = pause.querySelector('[role="alert"]')!;
      expect(notice.textContent).toContain(message);
      expect(notice.querySelector('a')?.getAttribute('href')).toBe(reason ? '/account' : undefined);
      expect(notice.textContent).not.toContain('重新读取状态');
      expect(pause.querySelector('[role="status"]')?.textContent).toBe('后台未暂停');
      await click('暂停 2 小时', pause);
      await act(async () => requests[2]!.resolve(me.clone()));
      expect(JSON.parse(String(requests[3]!.init?.body))).toEqual({ action: 'two-hours' });
      await act(async () =>
        requests[3]!.resolve(envelope({ paused: true, until: timestamp, updatedAt: timestamp })),
      );
      expect(pause.textContent).toContain('后台已暂停');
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
    const pause = container.querySelector('section[aria-labelledby="background-pause-title"]')!;
    expect(pause.querySelector('[role="status"]')?.textContent).toBe('最新状态未确认');
    const notice = pause.querySelector('[role="alert"]')!;
    expect(notice.textContent).toContain('暂时无法处理暂停请求。');
    expect(notice.querySelector('button')?.textContent).toBe('重新读取状态');
    expect(pause.textContent).not.toContain('暂停 2 小时');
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
      expect(container.querySelector('time')?.dateTime).toBe(until);
      expect(scheduledRefresh).toBeDefined();
      await act(async () => scheduledRefresh!());
      expect(requests[2]!.path).toBe('/api/v1/oversight');
      expect(requests[2]!.init?.cache).toBe('no-store');
      expect(container.textContent).toContain('后台已暂停');
      await act(async () => requests[2]!.resolve(envelope(empty)));
      expect(container.textContent).toContain('后台未暂停');
      expect(container.querySelector('time')).toBeNull();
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
    async ({ container, requests, click }) => {
      expect(container.textContent).toContain('旧私人草稿');
      await click('刷新行迹与边界');
      await act(async () => requests[0]!.resolve(envelope({ ...empty, timeline: null })));
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('暂时无法确认最新');
      expect(container.textContent).not.toContain('旧私人草稿');
      expect(container.textContent).not.toContain('暂无活动记录');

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
      expect(container.textContent).toContain('暂无活动记录');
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

test('unavailable usage is announced once without hiding other unavailable boundaries', async () => {
  await withScreen(
    { ...empty, boundaries: { ...empty.boundaries, unavailable: ['后台用量', '工作区登记'] } },
    async ({ container }) => {
      const messages = [...container.querySelectorAll('[role="alert"]')].map(
        (alert) => alert.textContent,
      );
      expect(messages.filter((message) => message?.includes('后台用量'))).toHaveLength(1);
      expect(messages.some((message) => message?.includes('工作区登记'))).toBe(true);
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
            href: '/memories?section=proactive',
          },
        ],
        unavailable: [],
        usage: {
          timezone: 'UTC',
          calls: 2,
          callsComplete: false,
          callLimit: 10,
          tokenLimit: 20_000,
          estimatedTokens: 70,
          measurement: 'partial',
        },
      },
    },
    async ({ container, click }) => {
      expect(container.textContent).toContain('通道已受理');
      expect(container.textContent).toContain('站内已记录');
      expect(container.textContent).toContain('结果未知');
      expect(container.textContent).not.toContain('masked detail');
      expect(container.querySelector('a[href="/forbidden"]')).toBeNull();
      expect(container.querySelector('a[aria-label="管理主动服务"]')?.getAttribute('href')).toBe(
        '/memories?section=proactive',
      );
      expect(container.textContent).toContain('已确认 2 次');
      expect(container.textContent).toContain('次数统计不完整');
      expect(container.textContent).toContain('已计量部分约 70 tokens');
      await click('静默巡检');
      expect(container.querySelector('summary')?.textContent).toContain('连续 2 次核对');
      expect(container.querySelectorAll('summary')).toHaveLength(1);
      expect(container.textContent).toContain('已核对 6');
      expect(container.textContent).not.toContain('提醒审批待确认');
      await click('审批');
      expect(container.textContent).toContain('提醒审批待确认');
      expect(container.textContent).not.toContain('已核对 6');
      await click('提醒');
      expect(container.textContent).toContain('以下行迹暂不可读取：提醒事件');
      expect(container.textContent).toContain('目前没有可显示的已核验记录');
      expect(container.textContent).not.toContain('暂无活动记录');
    },
  );
});
