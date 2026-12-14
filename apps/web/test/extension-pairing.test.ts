import { expect, test } from 'bun:test';
import type { MessageHistoryItem, Oversight } from '@along/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { ExtensionPairingPanel } from '../src/features/account/view/ExtensionPairingPanel';
import { OversightScreen } from '../src/features/oversight/view/oversight-screen';
import { MessageRow } from '../src/features/conversations/view/conversation-messages';
import { StandingEditorLoader } from '../src/features/standing-tasks/view/standing-task-editor-loader';

const envelope = (data: unknown, status = 200) =>
  Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'req-web-1' }, { status });

const errorEnvelope = (status: number, code: string, message: string) =>
  Response.json(
    {
      code: status,
      data: null,
      msg: message,
      error: { code, message, request_id: 'req-web-err' },
      request_id: 'req-web-err',
    },
    { status },
  );

const me = envelope({
  user: { id: '11111111-1111-4111-8111-111111111111', display_name: 'Tester' },
  csrf_token: 'csrf-token-web',
  confirmed_timezone: 'Asia/Shanghai',
});

async function withDom(
  node: React.ReactElement,
  run: (ctx: {
    container: HTMLDivElement;
    requests: Array<{
      path: string;
      init?: RequestInit;
      resolve: (response: Response) => void;
      reject: (error: Error) => void;
    }>;
    click: (label: string) => Promise<void>;
  }) => Promise<void>,
) {
  const page = new Window({ url: 'http://web.test/devices' });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const requests: Parameters<typeof run>[0]['requests'] = [];
  const globals = {
    window: page,
    document: page.document,
    Event: page.Event,
    HTMLElement: page.HTMLElement,
    HTMLButtonElement: page.HTMLButtonElement,
    HTMLInputElement: page.HTMLInputElement,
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
  const { createRoot } = await import('react-dom/client');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(node));
    await run({
      container,
      requests,
      async click(label) {
        const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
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

test('ExtensionPairingPanel issues one-time plaintext token and handles revoke failure truthfully', async () => {
  const tokenId = '22222222-2222-4222-8222-222222222222';
  const createdItem = {
    id: tokenId,
    name: '工作 Edge 侧栏',
    status: 'active' as const,
    created_at: '2026-12-14T01:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
  };
  const plaintext = `along_ext_${'x'.repeat(43)}`;

  await withDom(createElement(ExtensionPairingPanel), async ({ container, requests, click }) => {
    // Initial GET list
    expect(requests[0]!.path).toBe('/api/v1/auth/extension-tokens');
    await act(async () => requests[0]!.resolve(envelope({ items: [] })));
    expect(container.textContent).toContain('暂无已配对的浏览器扩展');
    expect(
      container.querySelectorAll('[data-testid="extension-onboarding-steps"] > li'),
    ).toHaveLength(3);

    // Fill name and submit
    const input = container.querySelector<HTMLInputElement>('input[name="extension_name"]')!;
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )!.set!;
    await act(async () => {
      setter.call(input, '工作 Edge 侧栏');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('生成配对令牌');

    // CSRF lookup + POST create
    expect(requests[1]!.path).toBe('/api/v1/me');
    await act(async () => requests[1]!.resolve(me.clone()));
    expect(requests[2]!.path).toBe('/api/v1/auth/extension-tokens');
    expect(requests[2]!.init?.method).toBe('POST');
    await act(async () =>
      requests[2]!.resolve(envelope({ token: plaintext, item: createdItem }, 201)),
    );

    // One-time plaintext shown
    expect(container.querySelector('[data-testid="issued-extension-token"]')?.textContent).toBe(
      plaintext,
    );
    expect(container.textContent).toContain('仅显示一次');
    await click('我已保存，收起令牌');
    expect(container.querySelector('[data-testid="issued-extension-token"]')).toBeNull();

    // Failed revoke does NOT falsely mark the token revoked
    await click('吊销');
    await click('确认吊销');
    await act(async () => requests[3]!.resolve(me.clone()));
    expect(requests[4]!.path).toBe(`/api/v1/auth/extension-tokens/${tokenId}/revoke`);
    await act(async () =>
      requests[4]!.resolve(errorEnvelope(503, 'NOT_READY', '数据库写入暂不可确认。')),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '数据库写入暂不可确认',
    );
    expect(container.textContent).toContain('有效');
    expect(container.textContent).not.toContain('已吊销');

    // Succeeding revoke updates row to 已吊销
    await click('确认吊销');
    await act(async () => requests[5]!.resolve(me.clone()));
    await act(async () =>
      requests[6]!.resolve(
        envelope({
          revoked: true,
          item: {
            ...createdItem,
            status: 'revoked',
            revoked_at: '2026-12-14T02:00:00.000Z',
          },
        }),
      ),
    );
    expect(container.textContent).toContain('已吊销');
  });
});

test('OversightScreen displays paired extension boundary linked to /devices and unavailable warning', async () => {
  const oversight: Oversight = {
    pause: { paused: false, until: null, updatedAt: null },
    timeline: { entries: [], unavailable: [] },
    boundaries: {
      items: [
        {
          id: 'browser-extension-1',
          label: '浏览器扩展 · 公司 Edge',
          state: '已配对有效 · 最近使用 2026-12-14 03:00 UTC',
          href: '/devices',
        },
      ],
      unavailable: ['浏览器扩展配对'],
      usage: null,
    },
  };

  await withDom(
    createElement(OversightScreen, { initial: { ok: true, data: oversight } }),
    async ({ container }) => {
      expect(container.textContent).toContain('浏览器扩展 · 公司 Edge');
      expect(container.textContent).toContain('已配对有效');
      expect(
        container.querySelector('a[aria-label="管理浏览器扩展 · 公司 Edge"]')?.getAttribute('href'),
      ).toBe('/devices');
      expect(container.textContent).toContain('浏览器扩展配对');
    },
  );
});

test('MessageRow renders read-only page_context source link and blocks javascript: href', async () => {
  const safeMsg: MessageHistoryItem = {
    message_id: '33333333-3333-4333-8333-333333333333',
    role: 'user',
    content: '请帮我总结这篇文档',
    created_at: '2026-12-14T00:00:00.000000Z',
    page_context: {
      mode: 'page',
      title: '产品设计文档',
      url: 'https://docs.example.com/design',
      truncated: true,
    },
  };

  await withDom(
    createElement(
      'ol',
      null,
      createElement(MessageRow, {
        message: safeMsg,
        botId: '44444444-4444-4444-8444-444444444444',
      }),
    ),
    async ({ container }) => {
      const card = container.querySelector('[data-testid="message-page-context"]')!;
      expect(card.textContent).toContain('附带当前页');
      expect(card.textContent).toContain('已截断');
      const link = card.querySelector('a')!;
      expect(link.getAttribute('href')).toBe('https://docs.example.com/design');
      expect(link.textContent).toBe('产品设计文档');
    },
  );

  // Defense-in-depth: even if an unvalidated javascript: URL reached the view layer, it never becomes an anchor href.
  const unsafeMsg = {
    ...safeMsg,
    page_context: {
      mode: 'selection' as const,
      title: 'Unsafe Title',
      url: 'javascript:alert(1)',
      truncated: false,
    },
  };
  await withDom(
    createElement(
      'ol',
      null,
      createElement(MessageRow, {
        message: unsafeMsg,
        botId: '44444444-4444-4444-8444-444444444444',
      }),
    ),
    async ({ container }) => {
      const card = container.querySelector('[data-testid="message-page-context"]')!;
      expect(card.querySelector('a')).toBeNull();
      expect(card.textContent).toContain('Unsafe Title');
    },
  );
});

test('P2-1 & P2-2: late list GET cannot overwrite create/revoke and missing clipboard never claims copied', async () => {
  const tokenId = '22222222-2222-4222-8222-222222222222';
  const createdItem = {
    id: tokenId,
    name: '竞态测试扩展',
    status: 'active' as const,
    created_at: '2026-12-14T01:00:00.000Z',
    last_used_at: null,
    revoked_at: null,
  };
  const plaintext = `along_ext_${'z'.repeat(43)}`;

  const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: undefined,
  });

  try {
    await withDom(createElement(ExtensionPairingPanel), async ({ container, requests, click }) => {
      // Leave initial GET (requests[0]) unresolved while user immediately creates a token!
      expect(requests[0]!.path).toBe('/api/v1/auth/extension-tokens');

      const input = container.querySelector<HTMLInputElement>('input[name="extension_name"]')!;
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        setter.call(input, '竞态测试扩展');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await click('生成配对令牌');

      await act(async () => requests[1]!.resolve(me.clone()));
      await act(async () =>
        requests[2]!.resolve(envelope({ token: plaintext, item: createdItem }, 201)),
      );

      // Now resolve the stale mount GET with an empty list — MUST NOT wipe the created item!
      // And because the full list was never loaded, do not claim a misleading total count ("有效 1").
      await act(async () => requests[0]!.resolve(envelope({ items: [] })));
      expect(container.textContent).toContain('竞态测试扩展');
      expect(container.textContent).not.toContain('有效 1');

      // P2-2: clicking 复制令牌 when navigator.clipboard is undefined must NOT claim 已复制令牌
      await click('复制令牌');
      expect(container.textContent).not.toContain('已复制令牌');
      expect(container.textContent).toContain('手动选中');
      expect(container.querySelector('[data-testid="issued-extension-token"]')?.textContent).toBe(
        plaintext,
      );
    });
  } finally {
    if (prevClipboard) Object.defineProperty(navigator, 'clipboard', prevClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

test('P0-2: StandingEditorLoader loads opaque prefillRef via signed session and shows error on 404 without leaking content', async () => {
  const ref = `along_prefill_${'q'.repeat(32)}`;
  await withDom(
    createElement(StandingEditorLoader, {
      prefillRef: ref,
      onCancel: () => {},
      onSaved: () => {},
    }),
    async ({ container, requests }) => {
      const optionsReq = requests.find((r) => r.path === '/api/v1/standing-tasks/options')!;
      const prefillReq = requests.find(
        (r) => r.path === `/api/v1/standing-tasks/extension-prefill/${ref}`,
      )!;
      expect(optionsReq).toBeTruthy();
      expect(prefillReq).toBeTruthy();

      await act(async () => {
        optionsReq.resolve(
          envelope({
            timezone: 'Asia/Shanghai',
            timezones: ['Asia/Shanghai'],
            bots: [{ id: '44444444-4444-4444-8444-444444444444', name: '助手' }],
            sources: [],
            destination: null,
            wechatAvailable: false,
          }),
        );
        prefillReq.resolve(
          errorEnvelope(404, 'NOT_FOUND', '找不到该预填草稿，可能已过期或不属于当前账号。'),
        );
      });

      expect(container.querySelector('[role="alert"]')?.textContent).toContain('找不到该预填草稿');
    },
  );
});
