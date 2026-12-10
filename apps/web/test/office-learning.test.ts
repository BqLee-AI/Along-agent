import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { OfficeLearningPanel } from '../src/features/office-learning/view/office-learning-panel';

const endpoint = '/api/v1/office/learning';
const owner = '11111111-1111-4111-8111-111111111111';
const rootId = '22222222-2222-4222-8222-222222222222';
const ok = (data: unknown) => Response.json({ data });

test('selection UI shows coverage and explicit removal, and does not hide an unconfirmed Feishu revoke', async () => {
  const page = new Window({
    url: 'http://office.test/connectors?app=feishu&office_oauth=connected',
  });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const globals = {
    window: page,
    document: page.document,
    navigator: page.navigator,
    Node: page.Node,
    Element: page.Element,
    HTMLElement: page.HTMLElement,
    HTMLButtonElement: page.HTMLButtonElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: globalThis.fetch,
  };
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  let selected = false;
  let disconnected = false;
  const container = document.createElement('div');
  document.body.append(container);
  const react = createRoot(container);
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), page.location.href);
    const path = url.pathname;
    if (path === '/api/v1/me')
      return ok({
        user: { id: owner, display_name: '本人' },
        csrf_token: 'csrf',
        confirmed_timezone: null,
      });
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
    expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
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
    expect(container.textContent).toContain('本人授权已完成');
    expect(page.location.search).toBe('?app=feishu');
    await click('选择知识空间');
    await click('加载更多');
    await click('添加 交付范围');
    expect(container.textContent).toContain('部分资料未能读取');
    expect(container.textContent).toContain('多维表格：不支持读取 1');
    expect(container.textContent).toContain('新版飞书文档：权限不足或已不存在 1');
    await click('移出 交付范围');
    expect(selected).toBe(true);
    await click('确认移出');
    expect(container.textContent).not.toContain('部分资料未能读取');
    await click('断开办公资料');
    await click('确认断开');
    expect(container.textContent).toContain('未能确认飞书端撤销');
    expect(container.textContent).toContain('授权办公资料');
    expect(container.textContent).toContain('授权飞书主日历');
  } finally {
    await act(async () => react.unmount());
    await page.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
