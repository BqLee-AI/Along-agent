import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Oversight } from '@along/contracts';
import {
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
} from '../src/features/capabilities/model/email-connector';
import { standingReasonLabel } from '../src/features/standing-tasks/viewmodel/run-reason';
import { createDomHarness } from './helpers/dom';
import { meEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const connId = '22222222-2222-4222-8222-222222222222';
const rev1 = '33333333-3333-4333-8333-333333333333';
const rev2 = '33333333-3333-4333-8333-333333333334';
const folderInboxId = '44444444-4444-4444-8444-444444444444';
const folderGoneId = '55555555-5555-4555-8555-555555555555';

const ok = (data: unknown) => okEnvelope(data);
const meResponse = () => meEnvelope({ id: ownerId, csrfToken: 'csrf-email' });

const dom = createDomHarness();

afterEach(async () => {
  await dom.cleanup();
});

function installWindow(url = 'http://web.test/connectors?app=email') {
  return dom.install({ url });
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
    const page = installWindow();
    const { default: ConnectorsPage } = await import('../src/app/connectors/page');
    const element = await ConnectorsPage({ searchParams: Promise.resolve({ app: 'email' }) });
    const markup = renderToStaticMarkup(element);
    page.document.body.innerHTML = markup;
    const presetLabels = [...page.document.querySelectorAll('button')].map((b) =>
      b.textContent?.trim(),
    );
    expect(EMAIL_PROVIDER_PRESETS.map((p) => p.label)).toEqual([
      'QQ 邮箱',
      '网易邮箱',
      'Gmail',
      '其他邮箱',
    ]);
    for (const label of ['QQ 邮箱', '网易邮箱', 'Gmail', '其他邮箱']) {
      expect(presetLabels.some((text) => text?.includes(label))).toBe(true);
    }
    expect(page.document.querySelector('[aria-label="只读安全边界说明"]')).not.toBeNull();
    expect(markup).toContain('严格只读');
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

    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const { container } = await dom.mount(createElement(EmailConnectionScreen));

    const findButton = (label: string, scope: ParentNode = document) =>
      [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(label),
      );

    // Open QQ Mail onboarding modal -> Step 1 (Along Will / Never D10 boundary contract)
    await act(async () => {
      findButton('QQ 邮箱', container)!.click();
    });
    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]')!;
    const boundary = dialog().querySelector('[data-testid="email-boundary-contract"]')!;
    expect(boundary.textContent).toContain('Along 会做');
    expect(boundary.textContent).toContain('Along 绝不做');
    expect(boundary.textContent).toContain('绝不改动邮件的未读状态');

    // Step 1 -> Step 2 (Along labeled credentials + inline collapsible guide)
    await act(async () => {
      findButton('同意边界并继续', dialog())!.click();
    });
    expect(
      dialog()
        .querySelector('[role="group"][aria-label="选择邮箱服务商"] button[aria-pressed="true"]')
        ?.textContent?.trim(),
    ).toBe('QQ 邮箱');
    expect(dialog().querySelector('input[type="email"]')).not.toBeNull();
    expect(dialog().querySelector('input[type="password"]')).not.toBeNull();
    // Inline IMAP guide expands on click with QQ settings link
    expect(document.querySelector('[data-testid="imap-onboarding-guide"]')).toBeNull();
    await act(async () => {
      findButton('在哪找', dialog())!.click();
    });
    const guide = document.querySelector('[data-testid="imap-onboarding-guide"]')!;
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
    expect(togglePwdBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      togglePwdBtn.click();
    });
    expect(dialog().querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe(
      'qq-auth-code-16',
    );
    const hidePwdBtn = dialog().querySelector<HTMLButtonElement>(
      'button[aria-label="隐藏授权码"]',
    )!;
    expect(hidePwdBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      hidePwdBtn.click();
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
    expect(dialog().querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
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
    // Step 4: Completion state confirms saved provider/email receipt alongside Standing Task + Activity links
    expect(dialog().textContent).toContain('QQ 邮箱');
    expect(dialog().textContent).toContain('alice@qq.com');
    expect(dialog().querySelector('a[href="/tasks?tab=standing"]') !== null).toBe(true);
    expect(dialog().querySelector('a[href="/activity"]') !== null).toBe(true);
    await act(async () => {
      findButton('完成', dialog())!.click();
    });

    expect(container.querySelector('[aria-label="个人邮箱 alice@qq.com"]')).not.toBeNull();
    expect(container.textContent).not.toContain('qq-auth-code-16');

    // Two-step full disconnect confirmation (B2 distinguishes 停用读取 / 撤销发信 / 断开整个连接)
    await act(async () => {
      findButton('断开整个连接', container)!.click();
    });
    expect(
      container.querySelector('[role="alertdialog"][aria-label="确认断开整个邮箱连接"]'),
    ).not.toBeNull();
    expect(calls.some((c) => c.url.endsWith('/disconnect'))).toBe(false);

    await act(async () => {
      findButton('确认断开并撤销全部授权', container)!.click();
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

    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const { container } = await dom.mount(createElement(EmailConnectionScreen));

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
    const submitBtn = dialog().querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(backBtn.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(probeAborted).toBe(true);
    expect(pwdInput().value).toBe('');
    // Pending lock MUST be released immediately (not stuck on 'probe'); submit stays disabled only because password was cleared.
    expect(backBtn.disabled).toBe(false);
    expect(submitBtn.disabled).toBe(true);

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

    const { ConnectorListScreen } =
      await import('../src/features/capabilities/view/connector-list-screen');
    const { container } = await dom.mount(createElement(ConnectorListScreen));

    for (const preset of ['QQ 邮箱', '网易邮箱', 'Gmail', '其他邮箱']) {
      expect(container.querySelector(`button[aria-label="连接${preset}"]`)).not.toBeNull();
    }

    const qqBtn = container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!;
    await act(async () => {
      qqBtn.click();
    });
    const dialog = document.querySelector('[data-testid="email-onboarding-dialog"]')!;
    const boundary = dialog.querySelector('[data-testid="email-boundary-contract"]')!;
    expect(boundary.textContent).toContain('Along 会做');
    expect(boundary.textContent).toContain('Along 绝不做');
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

    const { ConnectorListScreen } =
      await import('../src/features/capabilities/view/connector-list-screen');
    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');

    const { container, root } = await dom.mount(createElement(ConnectorListScreen));

    // P1-3: When list fails, '+' button is disabled, retry button and manage link remain available
    const qqAdd = container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!;
    expect(qqAdd.disabled).toBe(true);
    const retryBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('重新读取邮箱状态'),
    );
    expect(retryBtn).toBeDefined();
    expect(container.querySelector('a[href="/connectors?app=email"]')).not.toBeNull();

    // Retry succeeds -> '+' becomes enabled
    failList = false;
    await act(async () => {
      retryBtn!.click();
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
      root.render(createElement(EmailConnectionScreen));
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

    // P2-5: Reach Step 3 (scope) then dispatch pagehide -> returns cleanly to Step 2 with alert notice
    await setDialogInput('input[type="email"]', 'alice@gmail.com');
    await setDialogInput('input[type="password"]', 'gmail-app-pwd-16');
    await act(async () => {
      dialog()!
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(dialog()!.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(dialog()!.querySelector('input[type="password"]')).not.toBeNull();
    expect(dialog()!.querySelector('[role="status"], [role="alert"]')).not.toBeNull();

    // P1-1: Session invalidation (401) during Gmail probe closes dialog and wipes cached items
    probeUnauthorized = true;
    await setDialogInput('input[type="password"]', 'gmail-app-pwd-16');
    await act(async () => {
      dialog()!
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();
    expect(container.querySelector('[aria-label="个人邮箱 alice@qq.com"]') === null).toBe(true);
    expect(container.textContent).not.toContain('alice@qq.com');
    expect(container.querySelector('[role="alert"]') !== null).toBe(true);
    expect(findButton('重新查看连接状态', container)).toBeDefined();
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
    };
    const page = installWindow();
    page.document.body.innerHTML = renderToStaticMarkup(
      createElement(OversightBoundaries, { boundaries }),
    );
    const manageLink = page.document.querySelector('a[aria-label="管理个人邮箱"]');
    expect(manageLink?.getAttribute('href')).toBe('/connectors?app=email');
    expect(page.document.body.textContent).toContain('已连接（只读）· 已确认只读范围：INBOX');
  });

  it.each([
    { reason: 'email_auth_failed', expectedKeyword: '认证失败' },
    { reason: 'email_timeout', expectedKeyword: '超时' },
    { reason: 'email_tls_failed', expectedKeyword: 'TLS' },
    { reason: 'email_folder_unavailable', expectedKeyword: '文件夹' },
  ])(
    'maps standing task failure reason $reason to a readable diagnosis',
    ({ reason, expectedKeyword }) => {
      expect(standingReasonLabel(reason, 'run')).toContain(expectedKeyword);
    },
  );
});
