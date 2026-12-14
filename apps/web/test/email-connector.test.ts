import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import type { Oversight } from '@along/contracts';
import ConnectorsPage from '../src/app/connectors/page';
import { EMAIL_PROVIDER_PRESETS } from '../src/features/capabilities/model/email-connector';
import { EmailConnectionScreen } from '../src/features/capabilities/view/email-connection-screen';
import { StandingTaskEditor } from '../src/features/standing-tasks/view/standing-task-editor';
import { OversightBoundaries } from '../src/features/oversight/view/oversight-boundaries';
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
    HTMLSelectElement: page.HTMLSelectElement,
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
    expect(EMAIL_PROVIDER_PRESETS.some((p) => p.id === 'outlook')).toBe(false);
    const element = await ConnectorsPage({ searchParams: Promise.resolve({ app: 'email' }) });
    const markup = renderToStaticMarkup(element);
    expect(markup).toContain('个人邮箱（只读 IMAP）');
    expect(markup).toContain('严格只读边界');
    expect(markup).toContain('EXAMINE');
    expect(markup).toContain('BODY.PEEK');
  });

  it('probes, confirms folders, saves read-only email connection, and disconnects with two-step confirmation', async () => {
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

    // React detects input-event support at import time, after the test DOM is installed.
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(EmailConnectionScreen));
    });

    // P1-1: Honest Outlook OAuth2 notice shown in the create form (no Outlook password preset)
    expect(container.textContent).toContain('OAuth2');
    expect(container.textContent).not.toContain('imap-mail.outlook.com');

    const setInput = async (selector: string, value: string) => {
      const el = container.querySelector<HTMLInputElement>(selector)!;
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

    const findButton = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(label),
      );

    // Step 1: Probe
    const form = container.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(
      calls.some((c) => c.url === '/api/v1/connectors/email/probe' && c.csrf === 'csrf-email'),
    ).toBe(true);
    expect(container.textContent).toContain('确认允许读取的文件夹范围');
    expect(container.textContent).toContain('已发送');

    // Step 2: Save
    const saveBtn = findButton('确认保存只读范围')!;
    await act(async () => {
      saveBtn.click();
    });
    expect(calls.some((c) => c.url === '/api/v1/connectors/email' && c.method === 'POST')).toBe(
      true,
    );
    expect(container.textContent).toContain('alice@qq.com');
    expect(container.textContent).not.toContain('qq-auth-code-16');

    // Step 3: Two-step disconnect confirmation
    const disconnectBtn = findButton('断开连接')!;
    await act(async () => {
      disconnectBtn.click();
    });
    expect(container.textContent).toContain('确认断开并撤销授权');
    expect(calls.some((c) => c.url.endsWith('/disconnect'))).toBe(false);

    const confirmBtn = findButton('确认断开并撤销授权')!;
    await act(async () => {
      confirmBtn.click();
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
        // Remote no longer returns OldDeletedFolder!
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

    // React detects input-event support at import time, after the test DOM is installed.
    const { createRoot } = await import('react-dom/client');
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(EmailConnectionScreen));
    });

    const findButton = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(label),
      );

    // P1-4: Edit -> refresh folders -> missing authorized folder stays visible & marked unavailable so user can uncheck it
    await act(async () => {
      findButton('编辑范围与设置')!.click();
    });
    await act(async () => {
      findButton('重新读取文件夹')!.click();
    });
    expect(container.textContent).toContain('已删旧目录');
    expect(container.textContent).toContain('当前不可用');

    // Uncheck the unavailable folder and save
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

    // P1-5: Open "添加另一个个人邮箱", type password, switch preset -> password cleared; type again + pagehide -> cleared
    await act(async () => {
      findButton('添加另一个个人邮箱')!.click();
    });
    const pwdInput = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    const setter = Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(pwdInput, 'secret-before-preset');
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(pwdInput.value).toBe('secret-before-preset');
    await act(async () => {
      findButton('网易 163 邮箱')!.click();
    });
    expect(pwdInput.value).toBe('');

    await act(async () => {
      setter.call(pwdInput, 'secret-before-pagehide');
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
      pwdInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(pwdInput.value).toBe('secret-before-pagehide');

    // Start an in-flight probe that hangs until aborted, then trigger pagehide ->
    // assert fetch aborted, password cleared, AND pending is released (buttons stay interactive!)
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

    const emailInput = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    await act(async () => {
      setter.call(emailInput, 'bob@163.com');
      emailInput.dispatchEvent(new Event('input', { bubbles: true }));
      emailInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(emailInput.value).toBe('bob@163.com');
    const probeForm = container.querySelector('form')!;
    await act(async () => {
      probeForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const probeSubmitBtn = findButton('测试连接并读取文件夹')!;
    const cancelAddBtn = findButton('取消')!;
    expect(probeSubmitBtn.disabled).toBe(true);
    expect(cancelAddBtn.disabled).toBe(true);
    expect(container.textContent).toContain('正在进行只读 IMAP 探测');

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(probeAborted).toBe(true);
    expect(pwdInput.value).toBe('');
    // Pending lock MUST be released immediately (not stuck on 'probe')
    expect(cancelAddBtn.disabled).toBe(false);
    expect(container.textContent).not.toContain('正在进行只读 IMAP 探测');
    // Re-entering a secret makes the probe submit button interactive again
    await act(async () => {
      setter.call(pwdInput, 'fresh-secret-after-pagehide');
      pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
      pwdInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const hostInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="imap.qq.com"]',
    )!;
    expect({
      email: emailInput.value,
      host: hostInput.value,
      pwd: pwdInput.value,
      cancelDisabled: cancelAddBtn.disabled,
      submitDisabled: findButton('测试连接并读取文件夹')!.disabled,
    }).toEqual({
      email: 'bob@163.com',
      host: 'imap.163.com',
      pwd: 'fresh-secret-after-pagehide',
      cancelDisabled: false,
      submitDisabled: false,
    });
  });

  it('displays authorized personal email sources in StandingTaskEditor and boundaries in /activity', () => {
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
