import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import type { Oversight } from '@along/contracts';
import {
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
} from '../src/features/capabilities/model/email-connector';
import { standingReasonLabel } from '../src/features/standing-tasks/viewmodel/run-reason';

const ownerId = '11111111-1111-4111-8111-111111111111';
const connId = '22222222-2222-4222-8222-222222222222';
const rev1 = '33333333-3333-4333-8333-333333333333';
const rev2 = '33333333-3333-4333-8333-333333333334';
const folderInboxId = '44444444-4444-4444-8444-444444444444';
const folderGoneId = '55555555-5555-4555-8555-555555555555';

const originalFetch = globalThis.fetch;
const ok = (data: unknown) =>
  Response.json({ code: 0, msg: 'ok', data, error: null, request_id: 'test' });
const meResponse = () =>
  ok({
    user: { id: ownerId, display_name: 'Owner' },
    csrf_token: 'csrf-email',
    confirmed_timezone: null,
  });

let root: Root | undefined;
const windows: Window[] = [];
const originalGlobals = new Map<string, PropertyDescriptor | undefined>();

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  for (const page of windows.splice(0)) await page.happyDOM.close();
  for (const [key, desc] of originalGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  originalGlobals.clear();
  globalThis.fetch = originalFetch;
});

function installWindow(url = 'http://web.test/connectors?app=email') {
  const page = new Window({ url });
  windows.push(page);
  for (const [key, value] of Object.entries({
    window: page,
    document: page.document,
    navigator: page.navigator,
    Node: page.Node,
    Element: page.Element,
    HTMLElement: page.HTMLElement,
    HTMLInputElement: page.HTMLInputElement,
    HTMLButtonElement: page.HTMLButtonElement,
    HTMLTextAreaElement: page.HTMLTextAreaElement,
    HTMLSelectElement: page.HTMLSelectElement,
    MutationObserver: page.MutationObserver,
    ResizeObserver: page.ResizeObserver,
    matchMedia: page.matchMedia.bind(page),
    getComputedStyle: page.getComputedStyle.bind(page),
    requestAnimationFrame: page.requestAnimationFrame.bind(page),
    cancelAnimationFrame: page.cancelAnimationFrame.bind(page),
    Event: page.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    if (!originalGlobals.has(key))
      originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  return page;
}

describe('personal email connector web experience', () => {
  it('renders EmailConnectionScreen shell with honest presets excluding Outlook basic auth (P1-1)', async () => {
    expect(EMAIL_PROVIDER_PRESETS.map((p) => p.id as string)).not.toContain('outlook');
    expect(formatEmailFolderLabel({ name: 'INBOX', displayName: 'INBOX' })).toEqual({
      primary: '收件箱',
      secondary: 'INBOX',
    });
    expect(formatEmailFolderLabel({ name: '&XfJT0ZAB-', displayName: '已发送' })).toEqual({
      primary: '已发送',
      secondary: null,
    });

    // Base UI must first evaluate with a document so subsequent portal tests mount cleanly.
    installWindow();
    const { default: ConnectorsPage } = await import('../src/app/connectors/page');
    const element = await ConnectorsPage({ searchParams: Promise.resolve({ app: 'email' }) });
    const markup = renderToStaticMarkup(element);
    expect(markup).toContain('个人邮箱');
    expect(markup).toContain('严格只读');
    expect(markup).toContain('QQ 邮箱');
    expect(markup).toContain('网易邮箱');
    expect(markup).toContain('Gmail');
    expect(markup).toContain('其他邮箱');
    expect(markup).toContain('OAuth2');
    expect(markup).not.toContain('imap-mail.outlook.com');
  });

  it('runs the 3-step onboarding modal (intro -> guide + credentials -> scope -> done) and two-step disconnect', async () => {
    const page = installWindow();
    const calls: { url: string; method: string; body: unknown; csrf: string | null }[] = [];
    const savedConnection = {
      id: connId,
      providerKind: 'imap',
      label: '个人主邮箱',
      emailAddress: 'alice@qq.com',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      tlsMode: 'imaps',
      hasCredential: true,
      folders: [{ id: folderInboxId, name: 'INBOX', displayName: 'INBOX' }],
      lookbackDays: 7,
      maxMessagesPerRead: 20,
      status: 'connected',
      revision: rev1,
      lastVerifiedAt: '2026-12-14T08:00:00.000Z',
      lastErrorCode: null,
      updatedAt: '2026-12-14T08:00:00.000Z',
    };

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return meResponse();
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const csrf = new Headers(init?.headers).get('x-csrf-token');
      calls.push({ url, method, body, csrf });
      if (url === '/api/v1/connectors/email' && method === 'GET') {
        return ok({ ownerId, items: [] });
      }
      if (url === '/api/v1/connectors/email/probe' && method === 'POST') {
        return ok({
          ok: true,
          folders: [
            { name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true },
            { name: '&XfJT0ZAB-', displayName: '已发送', delimiter: '/', selectable: true },
          ],
        });
      }
      if (url === '/api/v1/connectors/email' && method === 'POST') {
        return ok(savedConnection);
      }
      if (url === `/api/v1/connectors/email/${connId}/disconnect` && method === 'POST') {
        return ok({ disconnected: true, id: connId });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const { createRoot } = await import('react-dom/client');
    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(EmailConnectionScreen));
    });

    const findButton = (label: string, scope: ParentNode = document) =>
      [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(label),
      );

    // Open QQ Mail onboarding modal -> Step 1 (Along Will / Never boundary contract)
    await act(async () => {
      findButton('QQ 邮箱', container)!.click();
    });
    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]')!;
    expect(dialog().textContent).toContain('Along 会做');
    expect(dialog().textContent).toContain('Along 绝不做');
    expect(dialog().textContent).toContain('绝不改动邮件的未读状态');

    // Step 1 -> Step 2 (Along labeled credentials + inline collapsible guide)
    await act(async () => {
      findButton('同意边界并继续', dialog())!.click();
    });
    expect(dialog().textContent).toContain('验证 QQ 邮箱');
    // Inline IMAP guide expands on click with QQ settings link
    expect(document.querySelector('[data-testid="imap-onboarding-guide"]')).toBeNull();
    await act(async () => {
      findButton('在哪找', dialog())!.click();
    });
    const guide = document.querySelector('[data-testid="imap-onboarding-guide"]')!;
    expect(guide.textContent).toContain('16 位授权码');
    expect(guide.querySelector('a')?.getAttribute('href')).toBe('https://mail.qq.com/');

    const setInput = async (selector: string, value: string) => {
      const el = dialog().querySelector<HTMLInputElement>(selector)!;
      const setter = Object.getOwnPropertyDescriptor(
        page.HTMLInputElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    await setInput('input[type="email"]', 'alice@qq.com');
    await setInput('input[type="password"]', 'qq-auth-code-16');

    // Eye toggle reveals and hides password cleanly
    const togglePwdBtn = dialog().querySelector<HTMLButtonElement>(
      'button[aria-label="显示授权码"]',
    )!;
    await act(async () => {
      togglePwdBtn.click();
    });
    expect(dialog().querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe(
      'qq-auth-code-16',
    );
    await act(async () => {
      dialog().querySelector<HTMLButtonElement>('button[aria-label="隐藏授权码"]')!.click();
    });

    // Step 2: Probe
    const form = dialog().querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(
      calls.some((c) => c.url === '/api/v1/connectors/email/probe' && c.csrf === 'csrf-email'),
    ).toBe(true);
    // Step 3: Scope confirmation with friendly folder names (no raw Modified UTF-7)
    expect(dialog().textContent).toContain('圈定只读目录与范围');
    expect(dialog().textContent).toContain('收件箱');
    expect(dialog().textContent).toContain('已发送');
    expect(dialog().textContent).not.toContain('&XfJT0ZAB-');

    // Step 3: Save
    await act(async () => {
      findButton('开启只读连接', dialog())!.click();
    });
    expect(calls.some((c) => c.url === '/api/v1/connectors/email' && c.method === 'POST')).toBe(
      true,
    );
    // Step 4: Completion state offers Standing Task + Activity entries and closes cleanly
    expect(dialog().textContent).toContain('已接入 QQ 邮箱');
    expect(dialog().textContent).toContain('去「常事」开启定时邮件巡检');
    expect(dialog().textContent).toContain('查看「行迹与边界」');
    await act(async () => {
      findButton('完成', dialog())!.click();
    });

    expect(container.textContent).toContain('alice@qq.com');
    expect(container.textContent).not.toContain('qq-auth-code-16');

    // Two-step disconnect confirmation
    await act(async () => {
      findButton('断开连接', container)!.click();
    });
    expect(container.textContent).toContain('确认断开并撤销授权');
    expect(calls.some((c) => c.url.endsWith('/disconnect'))).toBe(false);

    await act(async () => {
      findButton('确认断开并撤销授权', container)!.click();
    });
    expect(calls.some((c) => c.url.endsWith('/disconnect') && c.csrf === 'csrf-email')).toBe(true);
  });

  it('merges missing authorized folders on refresh (P1-4) and clears password state on preset switch and pagehide (P1-5)', async () => {
    const page = installWindow();
    const calls: { url: string; method: string; body: unknown }[] = [];
    const existing = {
      id: connId,
      providerKind: 'imap',
      label: '测试邮箱',
      emailAddress: 'alice@qq.com',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      tlsMode: 'imaps',
      hasCredential: true,
      folders: [
        { id: folderInboxId, name: 'INBOX', displayName: 'INBOX' },
        { id: folderGoneId, name: 'OldDeletedFolder', displayName: '已删旧目录' },
      ],
      lookbackDays: 7,
      maxMessagesPerRead: 20,
      status: 'connected',
      revision: rev1,
      lastVerifiedAt: '2026-12-14T08:00:00.000Z',
      lastErrorCode: null,
      updatedAt: '2026-12-14T08:00:00.000Z',
    };

    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return meResponse();
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method, body });
      if (url === '/api/v1/connectors/email' && method === 'GET') {
        return ok({ ownerId, items: [existing] });
      }
      if (url === '/api/v1/connectors/email/probe' && method === 'POST') {
        return ok({
          ok: true,
          folders: [{ name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true }],
        });
      }
      if (url === `/api/v1/connectors/email/${connId}/update` && method === 'POST') {
        return ok({
          ...existing,
          revision: rev2,
          folders: [{ id: folderInboxId, name: 'INBOX', displayName: 'INBOX' }],
        });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    const { createRoot } = await import('react-dom/client');
    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(EmailConnectionScreen));
    });

    const findButton = (label: string, scope: ParentNode = document) =>
      [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(label),
      );

    // P1-4: Edit -> refresh folders -> missing authorized folder stays visible & marked unavailable so user can uncheck it
    await act(async () => {
      findButton('编辑范围与设置', container)!.click();
    });
    await act(async () => {
      findButton('重新读取文件夹', container)!.click();
    });
    expect(container.textContent).toContain('已删旧目录');
    expect(container.textContent).toContain('当前不可用');

    const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    await act(async () => {
      checkboxes[1]!.click();
    });
    const editForm = container.querySelector('form')!;
    await act(async () => {
      editForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const updateCall = calls.find((c) => c.url.endsWith('/update'))!;
    expect(
      (updateCall.body as { folders: { name: string; displayName?: string }[] }).folders,
    ).toEqual([{ name: 'INBOX', displayName: 'INBOX' }]);

    // P1-5: Open onboarding modal for QQ -> Step 2 -> type password -> switch preset -> password cleared;
    // type again + start in-flight probe + pagehide -> probe aborted, password cleared, pending lock released
    await act(async () => {
      findButton('QQ 邮箱', container)!.click();
    });
    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]')!;
    await act(async () => {
      findButton('继续', dialog())!.click();
    });

    const pwdInput = () => dialog().querySelector<HTMLInputElement>('input[type="password"]')!;
    const emailInput = () => dialog().querySelector<HTMLInputElement>('input[type="email"]')!;
    const setter = Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, 'value')!.set!;

    await act(async () => {
      setter.call(pwdInput(), 'secret-before-preset');
      pwdInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(pwdInput().value).toBe('secret-before-preset');

    await act(async () => {
      findButton('网易邮箱', dialog())!.click();
    });
    expect(pwdInput().value).toBe('');

    // Auto-detect @126.com host while password is empty
    await act(async () => {
      setter.call(emailInput(), 'bob@126.com');
      emailInput().dispatchEvent(new Event('input', { bubbles: true }));
      emailInput().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(dialog().textContent).toContain('imap.126.com:993');

    await act(async () => {
      setter.call(pwdInput(), 'secret-before-pagehide');
      pwdInput().dispatchEvent(new Event('input', { bubbles: true }));
      pwdInput().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(pwdInput().value).toBe('secret-before-pagehide');

    let probeAborted = false;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return meResponse();
      if (url === '/api/v1/connectors/email/probe') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            probeAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    const probeForm = dialog().querySelector('form')!;
    await act(async () => {
      probeForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const backBtn = dialog().querySelector<HTMLButtonElement>('button[aria-label="返回上一步"]')!;
    expect(backBtn.disabled).toBe(true);
    expect(dialog().textContent).toContain('正在验证并读取目录');

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(probeAborted).toBe(true);
    expect(pwdInput().value).toBe('');
    // Pending lock MUST be released immediately (not stuck on 'probe')
    expect(backBtn.disabled).toBe(false);
    expect(dialog().textContent).not.toContain('正在验证并读取目录');

    await act(async () => {
      setter.call(pwdInput(), 'fresh-secret-after-pagehide');
      pwdInput().dispatchEvent(new Event('input', { bubbles: true }));
      pwdInput().dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect({
      email: emailInput().value,
      pwd: pwdInput().value,
      backDisabled: backBtn.disabled,
      submitDisabled: findButton('验证并读取目录', dialog())!.disabled,
    }).toEqual({
      email: 'bob@126.com',
      pwd: 'fresh-secret-after-pagehide',
      backDisabled: false,
      submitDisabled: false,
    });
  });

  it('opens provider onboarding modal directly from ConnectorListScreen directory grid', async () => {
    installWindow('http://web.test/connectors');
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url === '/api/v1/connectors/email') return ok({ ownerId, items: [] });
      if (url === '/api/v1/office/feishu/bot') return ok({ state: 'idle' });
      throw new Error(`Unexpected: ${url}`);
    }) as typeof fetch;

    const { createRoot } = await import('react-dom/client');
    const { ConnectorListScreen } =
      await import('../src/features/capabilities/view/connector-list-screen');
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(ConnectorListScreen));
    });

    expect(container.textContent).toContain('QQ 邮箱');
    expect(container.textContent).toContain('网易邮箱');
    expect(container.textContent).toContain('Gmail');
    expect(container.textContent).toContain('其他邮箱');

    const qqBtn = container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!;
    await act(async () => {
      qqBtn.click();
    });
    const dialog = document.querySelector('[data-testid="email-onboarding-dialog"]')!;
    expect(dialog.textContent).toContain('QQ 邮箱');
    expect(dialog.textContent).toContain('Along 会做');
    expect(dialog.textContent).toContain('Along 绝不做');
  });

  it('guards load failures, closes dialog on session reset, keeps edit/create exclusive, and recovers scope pagehide', async () => {
    const page = installWindow('http://web.test/connectors');
    let failList = true;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url === '/api/v1/office/feishu/bot') return ok({ state: 'idle' });
      if (url === '/api/v1/connectors/email') {
        if (failList)
          return Response.json(
            {
              code: 503,
              msg: 'unavailable',
              data: null,
              error: { code: 'NOT_READY', message: '暂不可用', request_id: 'r1' },
              request_id: 'r1',
            },
            { status: 503 },
          );
        return ok({ ownerId, items: [] });
      }
      throw new Error(`Unexpected: ${url}`);
    }) as typeof fetch;

    const { createRoot } = await import('react-dom/client');
    const { ConnectorListScreen } =
      await import('../src/features/capabilities/view/connector-list-screen');
    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');

    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(ConnectorListScreen));
    });

    // P1-3: When list fails, '+' button is disabled, retry button and manage link remain available
    const qqAdd = container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!;
    expect(qqAdd.disabled).toBe(true);
    expect(container.textContent).toContain('重新读取邮箱状态');
    expect(container.querySelector('a[href="/connectors?app=email"]')).not.toBeNull();

    // Retry succeeds -> '+' becomes enabled
    failList = false;
    const retryBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('重新读取邮箱状态'),
    )!;
    await act(async () => {
      retryBtn.click();
    });
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!.disabled,
    ).toBe(false);

    // P1-4, P2-5, P2-6 & P1-1 on EmailConnectionScreen
    const existingNarrow = {
      id: connId,
      providerKind: 'imap',
      label: '精细范围',
      emailAddress: 'alice@qq.com',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      tlsMode: 'imaps',
      hasCredential: true,
      folders: [{ id: folderInboxId, name: 'INBOX', displayName: 'INBOX' }],
      lookbackDays: 1,
      maxMessagesPerRead: 2,
      status: 'connected',
      revision: rev1,
      lastVerifiedAt: '2026-12-14T08:00:00.000Z',
      lastErrorCode: null,
      updatedAt: '2026-12-14T08:00:00.000Z',
    };
    let probeUnauthorized = false;
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') {
        if (probeUnauthorized) return new Response(null, { status: 401 });
        return meResponse();
      }
      if (url === '/api/v1/connectors/email' && (!init?.method || init.method === 'GET')) {
        return ok({ ownerId, items: [existingNarrow] });
      }
      if (url === '/api/v1/connectors/email/probe') {
        return ok({
          ok: true,
          folders: [{ name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true }],
        });
      }
      throw new Error(`Unexpected: ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root!.render(createElement(EmailConnectionScreen));
    });

    const findButton = (label: string, scope: ParentNode = document) =>
      [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(label),
      );

    // P2-6: Edit screen preserves non-preset 1 day / 2 messages via numeric inputs
    await act(async () => {
      findButton('编辑范围与设置', container)!.click();
    });
    const daysInput = container.querySelector<HTMLInputElement>('input[type="number"][max="30"]')!;
    const maxInput = container.querySelector<HTMLInputElement>('input[type="number"][max="20"]')!;
    expect(daysInput.value).toBe('1');
    expect(maxInput.value).toBe('2');

    // P1-4: Opening create onboarding modal closes active edit form cleanly
    await act(async () => {
      findButton('Gmail', container)!.click();
    });
    expect(container.querySelector('input[type="number"][max="30"]')).toBeNull();

    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]');
    await act(async () => {
      findButton('继续', dialog()!)!.click();
    });

    const setter = Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, 'value')!.set!;
    const setDialogInput = async (selector: string, value: string) => {
      const el = dialog()!.querySelector<HTMLInputElement>(selector)!;
      await act(async () => {
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };

    // P2-5: Reach Step 3 (scope) then dispatch pagehide -> returns cleanly to Step 2 with notice
    await setDialogInput('input[type="email"]', 'alice@gmail.com');
    await setDialogInput('input[type="password"]', 'gmail-app-pwd-16');
    await act(async () => {
      dialog()!
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(dialog()!.textContent).toContain('圈定只读目录与范围');
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(dialog()!.textContent).toContain('验证 Gmail');
    expect(dialog()!.textContent).toContain('页面曾离开');

    // P1-1: Session invalidation (401) during Gmail probe closes dialog and wipes cached items
    probeUnauthorized = true;
    await setDialogInput('input[type="password"]', 'gmail-app-pwd-16');
    await act(async () => {
      dialog()!
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain('alice@qq.com');
    expect(container.textContent).toContain('重新查看连接状态');
  });

  it('displays authorized personal email sources in StandingTaskEditor and boundaries in /activity', async () => {
    const { StandingTaskEditor } =
      await import('../src/features/standing-tasks/view/standing-task-editor');
    const { OversightBoundaries } =
      await import('../src/features/oversight/view/oversight-boundaries');
    const editorMarkup = renderToStaticMarkup(
      createElement(StandingTaskEditor, {
        options: {
          timezone: 'Asia/Shanghai',
          timezones: ['Asia/Shanghai'],
          bots: [{ id: 'bot-1', name: '助理' }],
          destination: {
            provider_id: 'p-1',
            model_id: 'model-1',
            version_id: 'v-1',
            providerName: 'Provider',
          },
          wechatAvailable: false,
          sources: [{ kind: 'email', id: folderInboxId, label: 'alice@qq.com · INBOX' }],
        },
        onCancel: () => {},
        onSaved: () => {},
      }),
    );
    expect(editorMarkup).toContain('个人邮箱：alice@qq.com · INBOX');

    const boundaries: Oversight['boundaries'] = {
      items: [
        {
          id: 'email-connector-0',
          label: '个人邮箱',
          state: '已连接（只读）· 已确认只读范围：INBOX',
          href: '/connectors?app=email',
        },
      ],
      unavailable: [],
      usage: null,
    };
    const boundaryMarkup = renderToStaticMarkup(createElement(OversightBoundaries, { boundaries }));
    expect(boundaryMarkup).toContain('个人邮箱');
    expect(boundaryMarkup).toContain('已连接（只读）· 已确认只读范围：INBOX');
    expect(boundaryMarkup).toContain('/connectors?app=email');

    expect(standingReasonLabel('email_auth_failed', 'run')).toContain('认证失败');
    expect(standingReasonLabel('email_timeout', 'run')).toContain('超时');
    expect(standingReasonLabel('email_tls_failed', 'run')).toContain('TLS');
    expect(standingReasonLabel('email_folder_unavailable', 'run')).toContain('文件夹');
  });
});
