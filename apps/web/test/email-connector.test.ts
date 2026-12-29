import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Oversight } from '@along/contracts';
import {
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
} from '../src/features/capabilities/model/email-connector';
import { standingReasonLabel } from '../src/features/standing-tasks/viewmodel/run-reason';
import { createDomHarness, setControlValue } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const connId = '22222222-2222-4222-8222-222222222222';
const rev1 = '33333333-3333-4333-8333-333333333333';
const rev2 = '33333333-3333-4333-8333-333333333334';
const folderInboxId = '44444444-4444-4444-8444-444444444444';
const folderGoneId = '55555555-5555-4555-8555-555555555555';

const meResponse = () => meEnvelope({ id: ownerId, csrfToken: 'csrf-email' });
const makeConnection = (overrides: Record<string, unknown> = {}) => ({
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
  ...overrides,
});

const dom = createDomHarness();
afterEach(async () => {
  await dom.cleanup();
});

const findButton = (label: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    b.textContent?.includes(label),
  );
const clickMatch = (label: string, scope: ParentNode = document) =>
  act(async () => void findButton(label, scope)!.click());
const submitForm = (scope: ParentNode) =>
  act(
    async () =>
      void scope
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
  );

describe('personal email connector web experience', () => {
  it('renders honest presets excluding Outlook basic auth and decodes folder labels', async () => {
    expect(EMAIL_PROVIDER_PRESETS.map((p) => p.id as string)).not.toContain('outlook');
    expect(formatEmailFolderLabel({ name: 'INBOX', displayName: 'INBOX' })).toEqual({
      primary: '收件箱',
      secondary: 'INBOX',
    });
    expect(formatEmailFolderLabel({ name: '&XfJT0ZAB-', displayName: '已发送' })).toEqual({
      primary: '已发送',
      secondary: null,
    });
    const page = dom.install({ url: 'http://web.test/connectors?app=email' });
    const { default: ConnectorsPage } = await import('../src/app/connectors/page');
    const markup = renderToStaticMarkup(
      await ConnectorsPage({ searchParams: Promise.resolve({ app: 'email' }) }),
    );
    page.document.body.innerHTML = markup;
    for (const label of ['QQ 邮箱', '网易邮箱', 'Gmail', '其他邮箱', '严格只读'])
      expect(markup).toContain(label);
    expect(page.document.querySelector('[aria-label="只读安全边界说明"]')).not.toBeNull();
    expect(markup).not.toContain('imap-mail.outlook.com');
  });

  it('runs 3-step onboarding modal with CSRF, guide, password toggle, and two-step disconnect', async () => {
    const page = dom.install({ url: 'http://web.test/connectors?app=email' });
    const calls: { url: string; method: string; csrf: string | null }[] = [];
    const saved = makeConnection();

    dom.setFetch(async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return meResponse();
      const method = init?.method ?? 'GET';
      calls.push({ url, method, csrf: new Headers(init?.headers).get('x-csrf-token') });
      if (url === '/api/v1/connectors/email' && method === 'GET')
        return okEnvelope({ ownerId, items: [] });
      if (url === '/api/v1/connectors/email/probe')
        return okEnvelope({
          ok: true,
          folders: [
            { name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true },
            { name: '&XfJT0ZAB-', displayName: '已发送', delimiter: '/', selectable: true },
          ],
        });
      if (url === '/api/v1/connectors/email' && method === 'POST') return okEnvelope(saved);
      if (url === `/api/v1/connectors/email/${connId}/disconnect`)
        return okEnvelope({ disconnected: true, id: connId });
      throw new Error(`Unexpected: ${method} ${url}`);
    });

    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const { container } = await dom.mount(createElement(EmailConnectionScreen));
    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]')!;

    await clickMatch('QQ 邮箱', container);
    expect(
      dialog().querySelector('[data-testid="email-boundary-contract"]')?.textContent,
    ).toContain('Along 绝不做');
    await clickMatch('同意边界并继续', dialog());
    await clickMatch('在哪找', dialog());
    expect(
      document.querySelector('[data-testid="imap-onboarding-guide"] a')?.getAttribute('href'),
    ).toBe('https://mail.qq.com/');

    await setControlValue(
      page,
      dialog().querySelector<HTMLInputElement>('input[type="email"]')!,
      'alice@qq.com',
    );
    await setControlValue(
      page,
      dialog().querySelector<HTMLInputElement>('input[type="password"]')!,
      'qq-auth-code-16',
    );
    await act(
      async () =>
        void dialog().querySelector<HTMLButtonElement>('button[aria-label="显示授权码"]')!.click(),
    );
    expect(dialog().querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe(
      'qq-auth-code-16',
    );
    await act(
      async () =>
        void dialog().querySelector<HTMLButtonElement>('button[aria-label="隐藏授权码"]')!.click(),
    );

    await submitForm(dialog());
    expect(calls.some((c) => c.url.endsWith('/probe') && c.csrf === 'csrf-email')).toBe(true);
    expect(dialog().textContent).toContain('已发送');
    expect(dialog().textContent).not.toContain('&XfJT0ZAB-');

    await clickMatch('开启只读连接', dialog());
    expect(dialog().querySelector('a[href="/tasks?tab=standing"]')).not.toBeNull();
    expect(dialog().querySelector('a[href="/activity"]')).not.toBeNull();
    await clickMatch('完成', dialog());
    expect(container.querySelector('[aria-label="个人邮箱 alice@qq.com"]')).not.toBeNull();
    expect(container.textContent).not.toContain('qq-auth-code-16');

    await clickMatch('断开整个连接', container);
    expect(calls.some((c) => c.url.endsWith('/disconnect'))).toBe(false);
    await clickMatch('确认断开并撤销全部授权', container);
    expect(calls.some((c) => c.url.endsWith('/disconnect') && c.csrf === 'csrf-email')).toBe(true);
  });

  it('retains unavailable folders on refresh, wipes secret on preset switch and pagehide, and aborts in-flight probe', async () => {
    const page = dom.install({ url: 'http://web.test/connectors?app=email' });
    const calls: { url: string; body: unknown }[] = [];
    const existing = makeConnection({
      folders: [
        { id: folderInboxId, name: 'INBOX', displayName: 'INBOX' },
        { id: folderGoneId, name: 'OldDeletedFolder', displayName: '已删旧目录' },
      ],
    });
    let holdProbe = false;
    let probeAborted = false;

    dom.setFetch(async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return meResponse();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url === '/api/v1/connectors/email') return okEnvelope({ ownerId, items: [existing] });
      if (url === '/api/v1/connectors/email/probe') {
        if (holdProbe) {
          return new Promise<Response>((_r, reject) => {
            init?.signal?.addEventListener('abort', () => {
              probeAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
        }
        return okEnvelope({
          ok: true,
          folders: [{ name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true }],
        });
      }
      if (url.endsWith('/update'))
        return okEnvelope({ ...existing, revision: rev2, folders: [existing.folders[0]] });
      throw new Error(`Unexpected: ${url}`);
    });

    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const { container } = await dom.mount(createElement(EmailConnectionScreen));
    await clickMatch('编辑范围与设置', container);
    await clickMatch('重新读取文件夹', container);
    expect(container.textContent).toContain('当前不可用');
    const checkboxes = [
      ...container.querySelectorAll<HTMLInputElement>('form input[type="checkbox"]'),
    ];
    await act(async () => void checkboxes[1]!.click());
    await submitForm(container);
    expect(
      (calls.find((c) => c.url.endsWith('/update'))!.body as { folders: unknown[] }).folders,
    ).toEqual([{ name: 'INBOX', displayName: 'INBOX' }]);

    await clickMatch('QQ 邮箱', container);
    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]')!;
    await clickMatch('继续', dialog());
    const pwd = () => dialog().querySelector<HTMLInputElement>('input[type="password"]')!;
    const email = () => dialog().querySelector<HTMLInputElement>('input[type="email"]')!;
    await setControlValue(page, pwd(), 'secret-before-preset');
    await clickMatch('网易邮箱', dialog());
    expect(pwd().value).toBe('');
    await setControlValue(page, email(), 'bob@126.com');
    expect(dialog().textContent).toContain('imap.126.com:993');
    await setControlValue(page, pwd(), 'secret-before-pagehide');

    holdProbe = true;
    await submitForm(dialog());
    const backBtn = dialog().querySelector<HTMLButtonElement>('button[aria-label="返回上一步"]')!;
    expect(backBtn.disabled).toBe(true);
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    expect(probeAborted).toBe(true);
    expect(pwd().value).toBe('');
    expect(backBtn.disabled).toBe(false);
    await setControlValue(page, pwd(), 'fresh-secret');
    expect(findButton('验证并读取目录', dialog())!.disabled).toBe(false);
  });

  it('guards list load failures, closes modal on 401 session reset, and handles scope pagehide', async () => {
    const page = dom.install({ url: 'http://web.test/connectors' });
    let failList = true;
    let listItems: unknown[] = [];
    let probe401 = false;
    const narrow = makeConnection({ lookbackDays: 1, maxMessagesPerRead: 2 });

    dom.setFetch(async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me')
        return probe401 ? new Response(null, { status: 401 }) : meResponse();
      if (url === '/api/v1/office/feishu/bot') return okEnvelope({ state: 'idle' });
      if (url === '/api/v1/connectors/email')
        return failList
          ? errorEnvelope(503, 'NOT_READY', '暂不可用')
          : okEnvelope({ ownerId, items: listItems });
      if (url.endsWith('/probe'))
        return okEnvelope({
          ok: true,
          folders: [{ name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true }],
        });
      throw new Error(`Unexpected: ${init?.method ?? 'GET'} ${url}`);
    });

    const { ConnectorListScreen } =
      await import('../src/features/capabilities/view/connector-list-screen');
    const { EmailConnectionScreen } =
      await import('../src/features/capabilities/view/email-connection-screen');
    const { container, root } = await dom.mount(createElement(ConnectorListScreen));
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!.disabled,
    ).toBe(true);
    failList = false;
    await clickMatch('重新读取邮箱状态', container);
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="连接QQ 邮箱"]')!.disabled,
    ).toBe(false);

    listItems = [narrow];
    await act(async () => void root.render(createElement(EmailConnectionScreen)));
    await clickMatch('编辑范围与设置', container);
    expect(container.querySelector<HTMLInputElement>('input[type="number"][max="30"]')?.value).toBe(
      '1',
    );
    expect(container.querySelector<HTMLInputElement>('input[type="number"][max="20"]')?.value).toBe(
      '2',
    );

    // Opening create closes edit; pagehide on Step 3 returns to Step 2; 401 wipes state & closes dialog
    await clickMatch('Gmail', container);
    expect(container.querySelector('input[type="number"][max="30"]')).toBeNull();
    const dialog = () => document.querySelector('[data-testid="email-onboarding-dialog"]');
    await clickMatch('继续', dialog()!);
    await setControlValue(
      page,
      dialog()!.querySelector<HTMLInputElement>('input[type="email"]')!,
      'alice@gmail.com',
    );
    await setControlValue(
      page,
      dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!,
      'gmail-app-pwd-16',
    );
    await submitForm(dialog()!);
    expect(dialog()!.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    expect(dialog()!.querySelector('input[type="password"]')).not.toBeNull();

    probe401 = true;
    await setControlValue(
      page,
      dialog()!.querySelector<HTMLInputElement>('input[type="password"]')!,
      'gmail-app-pwd-16',
    );
    await submitForm(dialog()!);
    expect(dialog()).toBeNull();
    expect(container.textContent).not.toContain('alice@qq.com');
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('displays authorized email sources in StandingTaskEditor and boundaries in /activity', async () => {
    const { StandingTaskEditor } =
      await import('../src/features/standing-tasks/view/standing-task-editor');
    const { OversightBoundaries } =
      await import('../src/features/oversight/view/oversight-boundaries');
    expect(
      renderToStaticMarkup(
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
      ),
    ).toContain('个人邮箱：alice@qq.com · INBOX');
    const boundaries: Oversight['boundaries'] = {
      items: [
        {
          id: 'email-0',
          label: '个人邮箱',
          state: '已连接（只读）· 已确认只读范围：INBOX',
          href: '/connectors?app=email',
        },
      ],
      unavailable: [],
    };
    const markup = renderToStaticMarkup(createElement(OversightBoundaries, { boundaries }));
    expect(markup).toContain('href="/connectors?app=email"');
    expect(markup).toContain('已连接（只读）· 已确认只读范围：INBOX');
  });

  it.each([
    ['email_auth_failed', '认证失败'],
    ['email_timeout', '超时'],
    ['email_tls_failed', 'TLS'],
    ['email_folder_unavailable', '文件夹'],
  ])('maps standing failure reason %s -> %s', (reason, keyword) => {
    expect(standingReasonLabel(reason, 'run')).toContain(keyword);
  });
});
