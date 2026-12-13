import { expect, test } from 'bun:test';
import { mock } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { OfficeStatus } from '../src/features/office-learning/model/office-learning';
import { OfficeLearningPanel } from '../src/features/office-learning/view/office-learning-panel';

const endpoint = '/api/v1/office/learning';
const owner = '11111111-1111-4111-8111-111111111111';
const rootId = '22222222-2222-4222-8222-222222222222';
const ok = (data: unknown) =>
  Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'office-learning-test' });

async function withPanel(
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  run: (view: {
    page: Window;
    container: HTMLDivElement;
    click: (label: string) => Promise<void>;
  }) => Promise<void>,
  query = '?app=feishu',
) {
  const page = new Window({ url: `http://office.test/connectors${query}` });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const globals = {
    window: page,
    document: page.document,
    navigator: page.navigator,
    Node: page.Node,
    Element: page.Element,
    HTMLElement: page.HTMLElement,
    HTMLButtonElement: page.HTMLButtonElement,
    requestAnimationFrame: page.requestAnimationFrame.bind(page),
    cancelAnimationFrame: page.cancelAnimationFrame.bind(page),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: globalThis.fetch,
  };
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = document.createElement('div');
  document.body.append(container);
  const react = createRoot(container);
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), page.location.href);
    if (url.pathname === '/api/v1/me')
      return ok({
        user: { id: owner, display_name: '本人' },
        csrf_token: 'csrf',
        confirmed_timezone: null,
      });
    if (init?.method === 'POST') {
      expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf');
    }
    return respond(url, init);
  }) as typeof fetch;

  async function click(name: string) {
    const button = [...container.querySelectorAll('button')].find(
      (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name,
    );
    if (!button) throw new Error(`missing button: ${name}`);
    await act(async () => button.click());
  }

  try {
    await act(async () => react.render(createElement(OfficeLearningPanel)));
    await run({ page, container, click });
  } finally {
    await act(async () => react.unmount());
    await page.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

test('selection UI shows coverage and explicit removal, and does not hide an unconfirmed Feishu revoke', async () => {
  let selected = false;
  let disconnected = false;
  async function respond(url: URL, init?: RequestInit) {
    const path = url.pathname;
    if (path === endpoint)
      return ok({
        configured: true,
        connections: {
          documents: disconnected
            ? { state: 'disconnected', name: null }
            : { state: 'connected', name: '本人' },
          calendar: { state: 'disconnected', name: null },
        },
        roots: selected
          ? [
              {
                id: rootId,
                kind: 'wiki',
                title: '交付范围',
                status: 'partial',
                checkedAt: null,
                coverage: [
                  { format: 'docx', state: 'read', count: 3 },
                  { format: 'bitable', state: 'unsupported', count: 1 },
                  { format: 'docx', state: 'permission_denied', count: 1 },
                ],
              },
            ]
          : [],
        formats: {
          supported: ['docx_plain_text', 'calendar_primary_14_days'],
          unsupported: ['bitable', 'shortcut'],
        },
      });
    if (path === `${endpoint}/roots`) {
      expect(url.searchParams.get('kind')).toBe('wiki');
      if (url.searchParams.has('page')) {
        expect(url.searchParams.get('page')).toBe('opaque+cursor');
        return ok({
          items: [{ id: 'choose', title: '交付范围', selection: 'signed-choice' }],
          next: null,
        });
      }
      return ok({ items: [], next: 'opaque+cursor' });
    }
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body));
    if (path === `${endpoint}/add-root`) {
      expect(body).toEqual({ selection: 'signed-choice' });
      selected = true;
      return ok({ added: true });
    }
    if (path === `${endpoint}/remove-root`) {
      expect(body).toEqual({ id: rootId });
      selected = false;
      return ok({ removed: true });
    }
    if (path === `${endpoint}/disconnect`) {
      expect(body).toEqual({ purpose: 'documents' });
      disconnected = true;
      return ok({ upstreamRevoked: false });
    }
    throw new Error(`unexpected request: ${path}`);
  }

  await withPanel(
    respond,
    async ({ page, container, click }) => {
      expect(container.textContent).toContain('本人授权已完成');
      expect(page.location.search).toBe('?app=feishu');
      await click('选择知识空间');
      await click('加载更多');
      await click('添加 交付范围');
      expect(
        container.querySelector('button[aria-label="添加 交付范围"]')?.hasAttribute('disabled'),
      ).toBe(false);
      expect(container.textContent).toContain('部分资料未能读取');
      expect(container.textContent).toContain('多维表格：不支持读取 1');
      expect(container.textContent).toContain('新版飞书文档：权限不足或已不存在 1');
      await click('移出 交付范围');
      expect(selected).toBe(true);
      await click('确认移出');
      expect(container.textContent).not.toContain('部分资料未能读取');
      await click('断开办公资料');
      const documents = container.querySelector('section[aria-label="办公资料"]');
      const calendar = container.querySelector('section[aria-label="飞书主日历"]');
      expect(documents?.textContent).toContain('确认断开');
      expect(calendar?.textContent).not.toContain('确认断开');
      await click('确认断开');
      expect(container.textContent).toContain('未能确认飞书端撤销');
      expect(container.textContent).toContain('网页授权办公资料');
      expect(container.textContent).toContain('网页授权飞书主日历');
    },
    '?app=feishu&office_oauth=connected',
  );
});

const verifyUrl = 'https://accounts.feishu.cn/oauth/v1/device/verify';
type Grant = OfficeStatus['connections']['documents'];
const disconnectedGrant: Grant = { state: 'disconnected', name: null };
const reconnectGrant: Grant = { state: 'reconnect', name: '本人' };
const connectedGrant: Grant = { state: 'connected', name: '本人' };
const advance = (ms: number) => act(async () => mock.timers.tick(ms));

function officeStatus(
  documents = disconnectedGrant,
  calendar = reconnectGrant,
  roots: OfficeStatus['roots'] = [],
) {
  return ok({
    configured: true,
    connections: { documents, calendar },
    roots,
    formats: { supported: [], unsupported: [] },
  });
}

test('background status failure keeps the grant and picker, and polling stops after scan recovery', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const root: OfficeStatus['roots'][number] = {
    id: rootId,
    kind: 'drive',
    title: '测试范围',
    status: 'scanning',
    checkedAt: null,
    coverage: [],
  };
  let reads = 0;
  try {
    await withPanel(
      (url) => {
        if (url.pathname === `${endpoint}/roots`)
          return ok({
            items: [{ id: 'candidate', title: '可选范围', selection: 'signed' }],
            next: null,
          });
        expect(url.pathname).toBe(endpoint);
        reads++;
        if (reads === 2) return new Response(null, { status: 503 });
        return officeStatus(connectedGrant, disconnectedGrant, [
          { ...root, status: reads === 1 ? 'scanning' : 'ready' },
        ]);
      },
      async ({ container, click }) => {
        await click('选择云盘文件夹');
        await advance(12_000);
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        expect(container.textContent).toContain('正在发现和读取资料');
        expect(container.querySelector('button[aria-label="添加 可选范围"]')).not.toBeNull();
        await advance(12_000);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.textContent).toContain('最近一次检查已完成');
        expect(container.querySelector('button[aria-label="添加 可选范围"]')).not.toBeNull();
        await advance(24_000);
        expect(reads).toBe(3);
      },
    );
  } finally {
    mock.timers.reset();
  }
});

test('folder breadcrumb shows the destination during navigation, and successive adds keep the picker open', async () => {
  const firstFolder = Promise.withResolvers<Response>();
  const selections: string[] = [];
  const entry = (id: string, title: string) => ({ id, title, selection: `signed-${id}` });
  await withPanel(
    (url, init) => {
      if (url.pathname === endpoint) return officeStatus(connectedGrant);
      if (url.pathname === `${endpoint}/roots`) {
        if (url.searchParams.get('parent') === 'parent') return firstFolder.promise;
        expect(url.searchParams.has('parent')).toBe(false);
        return ok({ items: [entry('parent', '项目文件夹')], next: null });
      }
      expect(url.pathname).toBe(`${endpoint}/add-root`);
      selections.push(JSON.parse(String(init?.body)).selection);
      return ok({ added: true });
    },
    async ({ container, click }) => {
      await click('选择云盘文件夹');
      await click('浏览 项目文件夹');
      expect(container.querySelector('nav')?.textContent).toContain('项目文件夹');
      expect(container.textContent).toContain('正在加载「项目文件夹」');
      expect(container.querySelector('button[aria-label="添加 项目文件夹"]')).toBeNull();
      await act(async () =>
        firstFolder.resolve(
          ok({
            items: [entry('one', '交付资料'), entry('two', '支持资料')],
            next: null,
          }),
        ),
      );
      await click('添加 交付资料');
      await click('添加 支持资料');
      expect(selections).toEqual(['signed-one', 'signed-two']);
      await click('云盘文件夹');
      expect(container.querySelector('button[aria-label="添加 项目文件夹"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="添加 支持资料"]')).toBeNull();
    },
  );
});

test('device authorization displays the Feishu instructions, honors polling delays and refreshes the grant', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const expiresAt = '2030-01-01T00:00:30.000Z';
  let checks = 0;
  let connected = false;
  try {
    await withPanel(
      (url, init) => {
        if (url.pathname === endpoint)
          return officeStatus(connected ? connectedGrant : disconnectedGrant);
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body));
        if (url.pathname === `${endpoint}/device/start`) {
          expect(body).toEqual({ purpose: 'documents' });
          return ok({
            attemptId: owner,
            verificationUrl: verifyUrl,
            userCode: 'TEST-123',
            expiresAt,
            remainingMs: 30_000,
            intervalSeconds: 2,
          });
        }
        expect(url.pathname).toBe(`${endpoint}/device/check`);
        expect(body).toEqual({ attemptId: owner });
        checks += 1;
        if (checks === 1) return ok({ status: 'pending', retryAfterSeconds: 3 });
        if (checks === 2) return ok({ status: 'temporary_failure', retryAfterSeconds: 4 });
        connected = true;
        return ok({ status: 'connected' });
      },
      async ({ page, container, click }) => {
        const opened = mock.method(page, 'open', () => null);
        await click('使用验证码授权办公资料');
        const link = container.querySelector('a');
        expect(link?.textContent).toBe('打开飞书验证页（新标签页）');
        expect(link?.getAttribute('href')).toBe(verifyUrl);
        expect(link?.getAttribute('target')).toBe('_blank');
        expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
        expect(container.querySelector('code')?.textContent).toBe('TEST-123');
        expect(container.querySelector('time')?.textContent).toBe('1 分钟');
        const copied: string[] = [];
        mock.method(page.navigator.clipboard, 'writeText', async (value: string) => {
          copied.push(value);
        });
        await click('复制验证码');
        expect(copied).toEqual(['TEST-123']);
        expect(container.textContent).toContain('已复制验证码');
        expect(container.textContent).toContain('网页授权办公资料');
        expect(page.location.pathname).toBe('/connectors');
        expect(opened.mock.callCount()).toBe(0);
        await advance(1999);
        expect(checks).toBe(0);
        await advance(1);
        expect(checks).toBe(1);
        await advance(2999);
        expect(checks).toBe(1);
        await advance(1);
        expect(checks).toBe(2);
        await advance(3999);
        expect(checks).toBe(2);
        await advance(1);
        expect(checks).toBe(3);
        expect(container.textContent).toContain('本人授权已完成');
        expect(container.textContent).toContain('选择知识空间');
        expect(container.querySelector('code')).toBeNull();
        await advance(2000);
        expect(checks).toBe(3);
        expect(opened.mock.callCount()).toBe(0);
      },
    );
  } finally {
    mock.timers.reset();
  }
});

test('device authorization stops obsolete checks after replacement, expiry and panel unmount', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const checks: {
    signal: AbortSignal;
    reply: ReturnType<typeof Promise.withResolvers<Response>>;
  }[] = [];
  let starts = 0;
  try {
    await withPanel(
      (url, init) => {
        if (url.pathname === endpoint) return officeStatus();
        expect(init?.method).toBe('POST');
        if (url.pathname === `${endpoint}/device/start`) {
          starts += 1;
          expect(JSON.parse(String(init?.body))).toEqual({
            purpose: starts === 1 ? 'documents' : 'calendar',
          });
          return ok({
            attemptId: starts === 1 ? owner : rootId,
            verificationUrl: verifyUrl,
            userCode: `TEST-${starts}`,
            expiresAt: '2030-01-01T00:00:03.000Z',
            remainingMs: 3000,
            intervalSeconds: 1,
          });
        }
        expect(url.pathname).toBe(`${endpoint}/device/check`);
        const reply = Promise.withResolvers<Response>();
        checks.push({ signal: init!.signal!, reply });
        return reply.promise;
      },
      async ({ container, click }) => {
        await click('使用验证码授权办公资料');
        await advance(1000);
        expect(checks).toHaveLength(1);
        await click('使用验证码重新授权飞书主日历');
        expect(checks[0]!.signal.aborted).toBe(true);
        await act(async () => checks[0]!.reply.resolve(ok({ status: 'denied' })));
        expect(container.textContent).not.toContain('已取消飞书授权');
        expect(container.querySelector('code')?.textContent).toBe('TEST-2');
        expect(container.textContent).toContain('网页重新授权飞书主日历');
        await advance(1000);
        expect(checks).toHaveLength(2);
        await advance(2000);
        expect(checks[1]!.signal.aborted).toBe(true);
        await act(async () =>
          checks[1]!.reply.resolve(ok({ status: 'pending', retryAfterSeconds: 1 })),
        );
        expect(container.querySelector('code')).toBeNull();
        expect(container.textContent).toContain('授权请求已过期');
        await advance(1000);
        expect(checks).toHaveLength(2);
        await click('使用验证码重新授权飞书主日历');
        await advance(1000);
        expect(checks).toHaveLength(3);
        await click('取消验证码授权');
        expect(checks[2]!.signal.aborted).toBe(true);
        expect(container.querySelector('code')).toBeNull();
        expect(container.textContent).toContain('已取消等待验证码授权');
        await click('使用验证码重新授权飞书主日历');
        await advance(1000);
        expect(checks).toHaveLength(4);
      },
    );
    expect(checks[3]!.signal.aborted).toBe(true);
    await act(async () => {
      checks[2]!.reply.resolve(ok({ status: 'connected' }));
      checks[3]!.reply.resolve(ok({ status: 'pending', retryAfterSeconds: 1 }));
    });
    await advance(1000);
    expect(checks).toHaveLength(4);
  } finally {
    mock.timers.reset();
  }
});
