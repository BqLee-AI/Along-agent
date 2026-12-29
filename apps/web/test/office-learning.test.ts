import { expect, test } from 'bun:test';
import { mock } from 'node:test';
import type { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type { OfficeStatus } from '../src/features/office-learning/model/office-learning';
import { OfficeLearningPanel } from '../src/features/office-learning/view/office-learning-panel';
import { withTestDom } from './helpers/dom';
import { meEnvelope, okEnvelope } from './helpers/envelopes';

const endpoint = '/api/v1/office/learning';
const verifyUrl = 'https://accounts.feishu.cn/oauth/v1/device/verify';
const owner = '11111111-1111-4111-8111-111111111111';
const rootId = '22222222-2222-4222-8222-222222222222';
type Grant = OfficeStatus['connections']['documents'];
const disconnectedGrant: Grant = { state: 'disconnected', name: null };
const reconnectGrant: Grant = { state: 'reconnect', name: '本人' };
const connectedGrant: Grant = { state: 'connected', name: '本人' };

const ok = (data: unknown) => okEnvelope(data, { requestId: 'office-learning-test' });
const advance = (ms: number) => act(async () => mock.timers.tick(ms));
const officeStatus = (
  documents = disconnectedGrant,
  calendar = reconnectGrant,
  roots: OfficeStatus['roots'] = [],
) =>
  ok({
    configured: true,
    connections: { documents, calendar },
    roots,
    formats: { supported: ['docx_plain_text'], unsupported: ['bitable'] },
  });

async function withPanel(
  respond: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  run: (view: {
    page: Window;
    container: HTMLDivElement;
    click: (label: string) => Promise<void>;
  }) => Promise<void>,
  query = '?app=feishu',
) {
  await withTestDom(
    {
      url: `http://office.test/connectors${query}`,
      fetch: (async (input, init) => {
        const url = new URL(String(input), window.location.href);
        if (url.pathname === '/api/v1/me')
          return meEnvelope({
            id: owner,
            displayName: '本人',
            csrfToken: 'csrf',
            requestId: 'office-learning-test',
          });
        if (init?.method === 'POST')
          expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf');
        return respond(url, init);
      }) as typeof fetch,
    },
    async ({ page, dom }) => {
      const { container } = await dom.mount(createElement(OfficeLearningPanel));
      async function click(name: string) {
        const btn = [...container.querySelectorAll('button')].find(
          (item) => (item.getAttribute('aria-label') ?? item.textContent?.trim()) === name,
        );
        if (!btn) throw new Error(`missing button: ${name}`);
        await act(async () => btn.click());
      }
      await run({ page, container, click });
    },
  );
}

test('selection UI paginates roots, shows coverage, confirms removal, and surfaces unconfirmed Feishu revoke', async () => {
  let selected = false;
  let disconnected = false;
  await withPanel(
    (url, init) => {
      const path = url.pathname;
      if (path === endpoint) {
        return officeStatus(
          disconnected ? disconnectedGrant : connectedGrant,
          disconnectedGrant,
          selected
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
        );
      }
      if (path === `${endpoint}/roots`) {
        expect(url.searchParams.get('kind')).toBe('wiki');
        return url.searchParams.get('page') === 'opaque+cursor'
          ? ok({
              items: [{ id: 'choose', title: '交付范围', selection: 'signed-choice' }],
              next: null,
            })
          : ok({ items: [], next: 'opaque+cursor' });
      }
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
      throw new Error(`unexpected: ${path}`);
    },
    async ({ page, container, click }) => {
      const coverage = () =>
        container.querySelector('section[aria-labelledby="office-coverage-heading"]');
      expect(page.location.search).toBe('?app=feishu');
      await click('选择知识空间');
      await click('加载更多');
      await click('添加 交付范围');
      expect(coverage()?.textContent).toContain('多维表格：不支持读取 1');
      expect(coverage()?.textContent).toContain('新版飞书文档：权限不足或已不存在 1');
      await click('移出 交付范围');
      expect(selected).toBe(true);
      await click('确认移出');
      expect(selected).toBe(false);
      await click('断开办公资料');
      expect(
        container.querySelector('section[aria-label="飞书主日历"]')?.textContent,
      ).not.toContain('确认断开');
      await click('确认断开');
      expect(container.querySelector('[role="status"], [role="alert"]')?.textContent).toContain(
        '未能确认飞书端撤销',
      );
    },
    '?app=feishu&office_oauth=connected',
  );
});

test('background 503 keeps grant and picker, and polling stops once scan becomes ready', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  try {
    await withPanel(
      (url) => {
        if (url.pathname === `${endpoint}/roots`)
          return ok({ items: [{ id: 'c', title: '可选范围', selection: 'signed' }], next: null });
        if (++reads === 2) return new Response(null, { status: 503 });
        return officeStatus(connectedGrant, disconnectedGrant, [
          {
            id: rootId,
            kind: 'drive',
            title: '测试范围',
            status: reads === 1 ? 'scanning' : 'ready',
            checkedAt: null,
            coverage: [],
          },
        ]);
      },
      async ({ container, click }) => {
        await click('选择云盘文件夹');
        await advance(12_000);
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        expect(container.querySelector('button[aria-label="添加 可选范围"]')).not.toBeNull();
        await advance(12_000);
        expect(container.querySelector('[role="alert"]')).toBeNull();
        expect(container.textContent).toContain('最近一次检查已完成');
        await advance(24_000);
        expect(reads).toBe(3);
      },
    );
  } finally {
    mock.timers.reset();
  }
});

test('folder breadcrumb navigation keeps picker open across successive adds', async () => {
  const folder = Promise.withResolvers<Response>();
  const selections: string[] = [];
  const entry = (id: string, title: string) => ({ id, title, selection: `signed-${id}` });
  await withPanel(
    (url, init) => {
      if (url.pathname === endpoint) return officeStatus(connectedGrant);
      if (url.pathname === `${endpoint}/roots`)
        return url.searchParams.get('parent') === 'parent'
          ? folder.promise
          : ok({ items: [entry('parent', '项目文件夹')], next: null });
      selections.push(JSON.parse(String(init?.body)).selection);
      return ok({ added: true });
    },
    async ({ container, click }) => {
      await click('选择云盘文件夹');
      await click('浏览 项目文件夹');
      expect(container.querySelector('nav[aria-label="当前飞书资料位置"]')?.textContent).toContain(
        '项目文件夹',
      );
      await act(async () =>
        folder.resolve(
          ok({ items: [entry('one', '交付资料'), entry('two', '支持资料')], next: null }),
        ),
      );
      await click('添加 交付资料');
      await click('添加 支持资料');
      expect(selections).toEqual(['signed-one', 'signed-two']);
      await click('云盘文件夹');
      expect(container.querySelector('button[aria-label="添加 项目文件夹"]')).not.toBeNull();
    },
  );
});

test('device auth renders instructions, honors polling delays, and aborts obsolete/expired/cancelled checks', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let checks = 0;
  let connected = false;
  try {
    await withPanel(
      (url) => {
        if (url.pathname === endpoint)
          return officeStatus(connected ? connectedGrant : disconnectedGrant);
        if (url.pathname === `${endpoint}/device/start`)
          return ok({
            attemptId: owner,
            verificationUrl: verifyUrl,
            userCode: 'TEST-123',
            expiresAt: '2030-01-01T00:00:30.000Z',
            remainingMs: 30_000,
            intervalSeconds: 2,
          });
        checks++;
        if (checks === 1) return ok({ status: 'pending', retryAfterSeconds: 3 });
        if (checks === 2) return ok({ status: 'temporary_failure', retryAfterSeconds: 4 });
        connected = true;
        return ok({ status: 'connected' });
      },
      async ({ page, container, click }) => {
        const opened = mock.method(page, 'open', () => null);
        const copied: string[] = [];
        mock.method(
          page.navigator.clipboard,
          'writeText',
          async (v: string) => void copied.push(v),
        );
        await click('使用验证码授权办公资料');
        const link = container.querySelector('a')!;
        expect(link.getAttribute('href')).toBe(verifyUrl);
        expect(link.getAttribute('rel')).toBe('noopener noreferrer');
        await click('复制验证码');
        expect(copied).toEqual(['TEST-123']);
        await advance(1999);
        expect(checks).toBe(0);
        await advance(1);
        expect(checks).toBe(1);
        await advance(3000);
        expect(checks).toBe(2);
        await advance(4000);
        expect(checks).toBe(3);
        expect(container.querySelector('code')).toBeNull();
        expect(opened.mock.callCount()).toBe(0);
      },
    );

    const pending: {
      signal: AbortSignal;
      reply: ReturnType<typeof Promise.withResolvers<Response>>;
    }[] = [];
    let starts = 0;
    await withPanel(
      (url, init) => {
        if (url.pathname === endpoint) return officeStatus();
        if (url.pathname === `${endpoint}/device/start`)
          return ok({
            attemptId: ++starts === 1 ? owner : rootId,
            verificationUrl: verifyUrl,
            userCode: `TEST-${starts}`,
            expiresAt: '2030-01-01T00:00:03.000Z',
            remainingMs: 3000,
            intervalSeconds: 1,
          });
        const reply = Promise.withResolvers<Response>();
        pending.push({ signal: init!.signal!, reply });
        return reply.promise;
      },
      async ({ container, click }) => {
        await click('使用验证码授权办公资料');
        await advance(1000);
        await click('使用验证码重新授权飞书主日历');
        expect(pending[0]!.signal.aborted).toBe(true);
        await act(async () => pending[0]!.reply.resolve(ok({ status: 'denied' })));
        expect(container.querySelector('code')?.textContent).toBe('TEST-2');
        await advance(1000);
        expect(pending).toHaveLength(2);
        await advance(2000);
        expect(pending[1]!.signal.aborted).toBe(true);
        expect(container.querySelector('[role="status"]')?.textContent).toContain('过期');
        await click('使用验证码重新授权飞书主日历');
        await advance(1000);
        await click('取消验证码授权');
        expect(pending[2]!.signal.aborted).toBe(true);
        await click('使用验证码重新授权飞书主日历');
        await advance(1000);
      },
    );
    expect(pending[3]!.signal.aborted).toBe(true);
    await act(async () => pending[2]!.reply.resolve(ok({ status: 'connected' })));
    await advance(1000);
    expect(pending).toHaveLength(4);
  } finally {
    mock.timers.reset();
  }
});
