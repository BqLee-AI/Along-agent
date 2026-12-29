import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement, StrictMode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { z } from 'zod';
import { authInvitationsSchema, SEARCH_BUDGET_MAX_SETTING } from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import {
  accountActions,
  readAccountCollection,
  takeFragmentToken,
} from '../src/features/account/model/account-actions';
import {
  submitAccountOperation,
  validateAccountFields,
  validateSignInIdentifier,
  type AccountOperation,
} from '../src/features/account/model/account-operation';
import { submitSignUp } from '../src/features/account/model/registration';
import { consumeThreadStream } from '../src/features/conversations/model/conversation-run';
import { readEnvelope } from '../src/shared/http/client';
import { MeSchema } from '../src/shared/session/identity';
import {
  loginHref,
  pageReturnTo,
  protectedLoginHref,
  safeReturnTo,
} from '../src/shared/session/navigation';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const validToken = 'a'.repeat(43);

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

function installMockLocation(
  pathname = '/conversations',
  search = '?conversation_id=orig&run_id=r1',
) {
  const navigations: string[] = [];
  const storage: Record<string, unknown> = {
    'run-resume:conversation:run': '{"checkpoint_id":"old"}',
    'run-cancel:conversation:run': 'old-key',
    'document-decision:approval:confirm:hash': 'old-decision',
    unrelated: 'preserved',
  };
  Object.defineProperty(storage, 'removeItem', {
    value: (k: string) => {
      delete storage[k];
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { pathname, search, replace: (t: string) => navigations.push(t) },
      sessionStorage: storage,
    },
  });
  return { navigations, storage };
}

function statusResponse(status: number, data: unknown = null) {
  if (status < 300) return okEnvelope(data, { status, headers: { 'retry-after': '60' } });
  const codes: Record<number, string> = {
    401: 'UNAUTHENTICATED',
    403: 'FORBIDDEN',
    409: 'STATE_CONFLICT',
    429: 'RATE_LIMITED',
  };
  return errorEnvelope(status, codes[status] ?? 'NOT_READY', 'precise error', {
    headers: { 'retry-after': '60' },
  });
}

describe('safe returnTo and protected HTTP 401 vs stream error boundaries', () => {
  it.each([
    'https://evil.example/path',
    '//evil.example',
    '/\\evil.example',
    '/%5cevil.example',
    '/%2fevil.example',
    '/%252fevil.example',
    '/login',
    '/LOGIN?returnTo=/tasks',
    '/%6cogin',
    '/tasks/../login',
    '/setup',
    '/logout',
    '/claim',
    '/api/v1/auth/sign-out',
    '/tasks\n//evil.example',
    '/tasks/%',
    '/invite#token=secret',
    '/reset-password',
    '/verify-contact',
    '/sign-up/verify#token=secret',
    '/forgot-password',
    '',
    null,
    ['//evil.example'],
  ])('rejects unsafe, looping, or token-bearing destination %j', (candidate) => {
    expect(safeReturnTo(candidate)).toBe('/');
  });

  it('preserves safe returnTo paths/queries and ignores non-401 statuses for protectedLoginHref', () => {
    const target = pageReturnTo('/conversations', { conversation_id: 'orig', filter: ['a', 'b'] });
    expect(safeReturnTo(target)).toBe('/conversations?conversation_id=orig&filter=a&filter=b');
    const encoded = '/tasks?q=hello%20world&progress=100%25&source=https%3A%2F%2Fexample.test';
    expect(safeReturnTo(encoded)).toBe(encoded);
    expect(
      safeReturnTo(new URL(loginHref(encoded), 'http://web.test').searchParams.get('returnTo')),
    ).toBe(encoded);
    for (const s of [0, 200, 400, 403, 409, 503])
      expect(protectedLoginHref(s, '/tasks/1')).toBeNull();
  });

  it('redirects HTTP 401 (even when storage throws), keeps 403/503 inline, and separates SSE HTTP 401 from stream errors', async () => {
    const browser = installMockLocation();
    await expect(readEnvelope(statusResponse(401))).rejects.toThrow('原操作不会自动重放');
    expect(browser.navigations).toEqual([
      '/login?returnTo=%2Fconversations%3Fconversation_id%3Dorig%26run_id%3Dr1',
    ]);
    expect(Object.keys(browser.storage)).toEqual(['unrelated']);

    const disabledStorage = installMockLocation();
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('disabled');
      },
    });
    await expect(readEnvelope(statusResponse(401))).rejects.toThrow('会话已过期');
    expect(disabledStorage.navigations).toHaveLength(1);

    for (const status of [403, 503]) {
      const b = installMockLocation();
      await expect(readEnvelope(statusResponse(status))).rejects.toThrow('precise error');
      expect(b.navigations).toEqual([]);
      expect(b.storage['run-resume:conversation:run']).toBeDefined();
    }

    const sse401 = installMockLocation();
    const events: ThreadEvent[] = [];
    await expect(consumeThreadStream(statusResponse(401), (e) => events.push(e))).rejects.toThrow(
      '会话已过期',
    );
    expect([events, sse401.navigations.length]).toEqual([[], 1]);

    const sseBiz = installMockLocation();
    const bizEvent = {
      protocol_version: 'v2',
      seq: 1,
      type: 'thread.failed',
      request_id: 'req-auth',
      payload: {
        conversation_id: ownerId,
        run_id: taskId,
        error: { code: 'UNAUTHENTICATED', message: 'business failure', http_status: 401 },
        goal_result: {
          status: 'blocked',
          outcomes: [{ description: 'business failure', status: 'blocked', receipt_refs: [] }],
          clarification: null,
          answer: 'business failure',
        },
      },
    };
    await consumeThreadStream(
      new Response(`data: ${JSON.stringify(bizEvent)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }),
      (e) => events.push(e),
    );
    expect([events.map((e) => e.type), sseBiz.navigations]).toEqual([['thread.failed'], []]);
  });
});

function fd(entries: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(entries)) form.set(key, value);
  return form;
}

function checkedOperation(operation: AccountOperation, entries: Record<string, string>) {
  const parsed = validateAccountFields(operation, fd(entries));
  if (!parsed.ok) throw new Error(`Unexpected ${operation} validation failure`);
  return parsed;
}

describe('account validation, fragment tokens, action/operation boundaries and collection GET', () => {
  it('validates fields without trimming passwords, enforces claim confirmation, and selects login_method explicitly', () => {
    expect(
      validateAccountFields(
        'initialize',
        fd({
          display_name: ' 原用户 ',
          login_name: ' Admin ',
          password: ' password ',
          password_confirmation: ' password ',
        }),
      ),
    ).toEqual({
      ok: true,
      operation: 'initialize',
      body: { display_name: '原用户', login_name: 'admin', password: ' password ' },
    });
    expect(
      validateAccountFields(
        'initialize',
        fd({
          display_name: 'U',
          login_name: 'a',
          password: ' password ',
          password_confirmation: 'password',
        }),
      ).ok,
    ).toBe(false);
    expect(
      validateAccountFields(
        'claim',
        fd({ login_name: 'Admin', password: 'password', password_confirmation: 'password' }),
      ).ok,
    ).toBe(false);
    expect(
      validateAccountFields(
        'claim',
        fd({
          login_name: 'Admin',
          password: 'password',
          password_confirmation: 'password',
          confirmed: 'on',
        }),
      ),
    ).toEqual({
      ok: true,
      operation: 'claim',
      body: { login_name: 'admin', password: 'password', confirmed: true },
    });
    expect(
      validateAccountFields(
        'sign-in',
        fd({
          login_method: 'email',
          email: 'Mixed@Example.COM',
          login_name: 'ignored',
          password: ' password ',
        }),
      ),
    ).toEqual({
      ok: true,
      operation: 'sign-in',
      body: { email: 'Mixed@Example.COM', password: ' password ' },
    });
    expect(
      validateAccountFields(
        'sign-in',
        fd({ login_method: 'login_name', login_name: ' User@Name ', password: ' password ' }),
      ),
    ).toEqual({
      ok: true,
      operation: 'sign-in',
      body: { login_name: 'user@name', password: ' password ' },
    });
  });

  it('validates only the chosen identifier in the first login step and preserves its display spelling', () => {
    expect(validateSignInIdentifier('login_name', ' User@Name ')).toEqual({
      ok: true,
      value: 'User@Name',
    });
    expect(validateSignInIdentifier('email', ' User@Name ')).toEqual({
      ok: false,
      message: '请输入有效的联系邮箱。',
    });
    expect(validateSignInIdentifier('login_name', ' '.repeat(130))).toEqual({
      ok: false,
      message: '请输入用户名。',
    });
    expect(validateSignInIdentifier('login_name', 'a'.repeat(129))).toEqual({
      ok: false,
      message: '用户名过长，请检查输入。',
    });
  });

  it('captures fragment tokens in memory, scrubs URL, and keeps MeSchema backward-compatible with avatar', () => {
    const urls: Array<string | URL | null | undefined> = [];
    const history = {
      replaceState(_d: unknown, _u: string, url?: string | URL | null) {
        urls.push(url);
      },
    };
    expect(takeFragmentToken({ hash: `#token=${validToken}`, pathname: '/invite' }, history)).toBe(
      validToken,
    );
    expect(
      takeFragmentToken({ hash: '#token=invalid', pathname: '/reset-password' }, history),
    ).toBeNull();
    expect(urls).toEqual(['/invite', '/reset-password']);

    const legacyMe = z.object({
      user: z.object({ id: z.string().uuid(), display_name: z.string() }),
      csrf_token: z.string().nullable(),
      confirmed_timezone: z.string().nullable(),
    });
    const payload = {
      user: { id: ownerId, display_name: 'Renamed', avatar: 'data:image/jpeg;base64,/9j/2Q==' },
      csrf_token: 'csrf',
      confirmed_timezone: 'Asia/Shanghai',
    };
    expect(legacyMe.parse(payload).user).not.toHaveProperty('avatar');
    expect(MeSchema.parse(payload)).toEqual(payload);
  });

  it('keeps current-password 401 inline, handles 403/409/429/503/lost/malformed, and gates collection 401', async () => {
    const { navigations } = installMockLocation();
    let calls = 0;
    const pw401 = await accountActions.changePassword.submit(
      { current_password: ' bad password ', new_password: ' new password ' },
      'csrf',
      async (_p, init) => {
        calls++;
        expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
        return statusResponse(401);
      },
    );
    expect(pw401).toMatchObject({
      kind: 'failure',
      status: 401,
      currentPassword: true,
      uncertain: false,
    });
    expect([calls, navigations]).toEqual([1, []]);

    for (const status of [403, 409, 429, 503]) {
      const res = await accountActions.forgotPassword.submit(
        { email: 'a@example.com' },
        null,
        async () => statusResponse(status),
      );
      expect(res).toMatchObject({ kind: 'failure', status, uncertain: status === 503 });
    }
    expect(
      await accountActions.acceptInvitation.submit(
        { token: validToken, login_name: 'name', display_name: 'Name', password: 'password' },
        null,
        async () => statusResponse(201, { account_created: true, authenticated: false }),
      ),
    ).toEqual({ kind: 'success', data: { account_created: true, authenticated: false } });
    expect(
      await accountActions.profile.submit({ avatar: null }, 'csrf', async () =>
        statusResponse(200, { display_name: 'Renamed', timezone_id: null, avatar: null }),
      ),
    ).toEqual({
      kind: 'success',
      data: { display_name: 'Renamed', timezone_id: null, avatar: null },
    });
    expect(
      await accountActions.changePassword.submit(
        { current_password: 'password', new_password: 'new-password' },
        'csrf',
        async () => {
          throw new Error('lost');
        },
      ),
    ).toMatchObject({ kind: 'failure', uncertain: true, status: null });
    expect(
      await accountActions.changePassword.submit(
        { current_password: 'password', new_password: 'new-password' },
        'csrf',
        async () => statusResponse(200, { password_changed: true }),
      ),
    ).toMatchObject({ kind: 'failure', uncertain: true, status: 200 });

    await expect(
      readAccountCollection('invitations', authInvitationsSchema, async () => statusResponse(401)),
    ).rejects.toThrow();
    expect(navigations).toEqual(['/login?returnTo=%2Faccount']);
    navigations.length = 0;
    for (const s of [403, 429, 503])
      await expect(
        readAccountCollection('invitations', authInvitationsSchema, async () => statusResponse(s)),
      ).rejects.toThrow();
    expect(navigations).toEqual([]);
  });

  it('blocks invalid fields and mismatched confirmation before writing and does not replay an unknown password change', async () => {
    const writes: unknown[] = [];
    await withTestDom(
      {
        fetch: async (input, init) => {
          writes.push([String(input), JSON.parse(String(init?.body))]);
          throw new Error('lost response');
        },
      },
      async ({ page, dom }) => {
        // The dialog primitives shared with AccountOverview detect the DOM on module load.
        const { default: AccountDashboard } =
          await import('../src/features/account/view/account-dashboard');
        dom.setGlobal('FormData', page.FormData);
        const { container } = await dom.mount(
          createElement(AccountDashboard, {
            account: {
              user: { id: ownerId, display_name: 'Owner' },
              account_status: 'active',
              installation_admin: false,
              contact: { state: 'unbound', masked_email: null, verified_at: null },
              pending_contact: null,
              workspace: { count: 0, state: 'none' },
            },
            section: 'password',
            csrfToken: 'csrf',
          }),
        );
        const input = (name: string) =>
          container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
        const form = container.querySelector('form')!;
        const submit = () =>
          act(async () =>
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
          );
        await submit();
        expect(input('current_password').getAttribute('aria-invalid')).toBe('true');
        expect(input('new_password').getAttribute('aria-invalid')).toBe('true');
        expect(writes).toEqual([]);

        await setControlValue(page, input('current_password'), ' old password ');
        await setControlValue(page, input('new_password'), ' new password ');
        await setControlValue(page, input('password_confirmation'), 'new password');
        await submit();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('两次密码不一致');
        expect(writes).toEqual([]);

        await setControlValue(page, input('password_confirmation'), ' new password ');
        await submit();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('结果未知');
        await submit();
        expect(writes).toEqual([
          [
            '/api/v1/auth/password/change',
            { current_password: ' old password ', new_password: ' new password ' },
          ],
        ]);
      },
    );
  });

  it('enforces sign-out/sign-in/claim/initialize contracts and sign-out return link', async () => {
    const b = installMockLocation();
    expect(
      (
        await submitAccountOperation(checkedOperation('sign-out', {}), 'csrf', async () =>
          statusResponse(503),
        )
      ).kind,
    ).toBe('unconfirmed');
    expect(
      (
        await submitAccountOperation(checkedOperation('sign-out', {}), 'csrf', async () =>
          statusResponse(200, { authenticated: true }),
        )
      ).kind,
    ).toBe('unconfirmed');
    expect(b.navigations).toEqual([]);
    const signIn = checkedOperation('sign-in', { login_name: ' Admin ', password: ' password ' });
    for (const [status, rereadRequired] of [
      [401, false],
      [403, true],
    ] as const) {
      const urls: string[] = [];
      const outcome = await submitAccountOperation(signIn, null, async (url) => {
        urls.push(url);
        return statusResponse(status);
      });
      expect(outcome).toMatchObject({ kind: 'rejected', failure: { status }, rereadRequired });
      expect(urls).toEqual(['/api/v1/auth/sign-in']);
    }
    expect(
      await submitAccountOperation(signIn, null, async (input, init) => {
        if (String(input) === '/api/v1/me') {
          expect(init?.body).toBeUndefined();
          return meEnvelope({ id: ownerId });
        }
        expect(String(input)).toBe('/api/v1/auth/sign-in');
        expect(JSON.parse(String(init.body))).toEqual({
          login_name: 'admin',
          password: ' password ',
        });
        return statusResponse(200, { authenticated: true });
      }),
    ).toEqual({ kind: 'authenticated', workspacePending: false });
    expect(
      await submitAccountOperation(
        checkedOperation('claim', {
          login_name: 'admin',
          password: 'password',
          password_confirmation: 'password',
          confirmed: 'on',
        }),
        'csrf',
        async (input) =>
          String(input) === '/api/v1/me'
            ? statusResponse(503)
            : statusResponse(200, {
                authenticated: true,
                workspace_binding: 'pending_local_configuration',
              }),
      ),
    ).toMatchObject({ kind: 'accepted-unverified', workspacePending: true });
    expect(
      await submitAccountOperation(
        checkedOperation('initialize', {
          display_name: 'U',
          login_name: 'admin',
          password: 'password',
          password_confirmation: 'password',
        }),
        null,
        async () => statusResponse(409),
      ),
    ).toMatchObject({ kind: 'rejected', rereadRequired: true });

    await withTestDom({}, async () => {
      const { default: AccountForm } = await import('../src/features/account/view/account-form');
      expect(
        renderToStaticMarkup(
          createElement(AccountForm, { operation: 'sign-out', csrfToken: 'csrf' }),
        ),
      ).toContain('href="/account"');
    });
  });
});

describe('registration, signup verify, profile/overview/audit, search budget and CancelAction', () => {
  it('interprets submitSignUp errors/cooldowns and scrubs signup verify fragment in memory', async () => {
    const body = { email: 'lin@example.test', password: 'private-example' };
    await withTestDom({}, async ({ dom }) => {
      dom.setFetch(async () =>
        errorEnvelope(403, 'FORBIDDEN', 'closed', { reason: 'REGISTRATION_CLOSED' }),
      );
      expect(await submitSignUp(body)).toEqual({
        kind: 'closed',
        status: { state: 'ready', registration_mode: 'invite_only' },
      });
      dom.setFetch(async () =>
        errorEnvelope(422, 'VALIDATION', 'captcha', { reason: 'CAPTCHA_FAILED' }),
      );
      expect(await submitSignUp(body)).toMatchObject({
        kind: 'failed',
        message: expect.stringContaining('重新验证'),
      });
      dom.setFetch(async () =>
        errorEnvelope(429, 'RATE_LIMITED', 'wait', {
          headers: {
            date: 'Tue, 22 Dec 2026 10:00:00 GMT',
            'retry-after': 'Tue, 22 Dec 2026 10:00:45 GMT',
          },
        }),
      );
      expect(await submitSignUp(body)).toMatchObject({ kind: 'failed', retryAfter: 45 });
      dom.setFetch(async () => errorEnvelope(503, 'NOT_READY'));
      expect(await submitSignUp(body)).toMatchObject({
        kind: 'failed',
        message: expect.stringContaining('先查看邮箱'),
      });
    });

    const calls: unknown[] = [];
    await withTestDom(
      {
        url: `http://web.test/sign-up/verify?token=wrong#token=${validToken}`,
        fetch: async (input, init) => {
          calls.push([String(input), init?.method, JSON.parse(String(init?.body))]);
          return okEnvelope({ verified: true });
        },
      },
      async ({ page, dom }) => {
        const { default: SignUpVerifyPage } = await import('../src/app/sign-up/verify/page');
        dom.setGlobal('FormData', page.FormData);
        const { container } = await dom.mount(
          createElement(StrictMode, null, createElement(SignUpVerifyPage)),
        );
        expect([
          page.location.href,
          page.localStorage.length + page.sessionStorage.length,
          calls,
        ]).toEqual(['http://web.test/sign-up/verify', 0, []]);
        expect(container.textContent).not.toContain(validToken);
        await clickButtonByText(container, '确认邮箱并完成注册');
        expect(calls).toEqual([['/api/v1/auth/sign-up/verify', 'POST', { token: validToken }]]);
        expect(container.querySelector('[role="status"]')?.textContent).toContain('注册邮箱已验证');
      },
    );
  });

  it('validates AccountProfileForm dirty/CSRF submit, AccountOverview local filter, and AccountAuditLog opaque cursor retry', async () => {
    let refreshCalls = 0;
    const router = {
      push() {},
      replace() {},
      back() {},
      forward() {},
      refresh() {
        refreshCalls++;
      },
      prefetch() {},
      bfcacheId: 'account',
    };
    const profileCalls: Array<{ csrf: string | null; body: unknown }> = [];
    const auditCalls: string[] = [];
    await withTestDom(
      {
        url: 'http://web.test/account',
        fetch: async (input, init) => {
          const url = String(input);
          if (url === '/api/v1/auth/account/profile') {
            const body = JSON.parse(String(init?.body));
            profileCalls.push({ csrf: new Headers(init?.headers).get('x-csrf-token'), body });
            return body.timezone_id === 'Mars/Phobos'
              ? errorEnvelope(422, 'UNKNOWN_TIMEZONE', '不支持的时区')
              : okEnvelope({ display_name: 'Tester', timezone_id: body.timezone_id ?? null });
          }
          if (url.startsWith('/api/v1/me/audit-events')) {
            auditCalls.push(url);
            if (auditCalls.length === 1) {
              return okEnvelope({
                items: [
                  {
                    id: ownerId,
                    event_type: 'auth.sign_in',
                    outcome: 'succeeded',
                    recorded_at_utc: '2026-11-06T07:08:09Z',
                    action: null,
                    resource_type: null,
                    metadata: { extra: 'private-detail' },
                    ip_address: '192.0.2.123',
                  },
                ],
                next_cursor: '+a/b=',
              });
            }
            if (auditCalls.length === 2) return errorEnvelope(503, 'NOT_READY');
            return okEnvelope({
              items: [
                {
                  id: taskId,
                  event_type: 'entitlement.override_change',
                  outcome: 'denied',
                  recorded_at_utc: '2026-11-06T07:08:09Z',
                  action: 'revoke',
                  resource_type: null,
                },
              ],
              next_cursor: null,
            });
          }
          return errorEnvelope(503, 'NOT_READY');
        },
      },
      async ({ page, dom }) => {
        const { AccountProfileForm } =
          await import('../src/features/account/view/account-profile-form');
        const { AccountOverview } = await import('../src/features/account/view/account-overview');
        const { AccountAuditLog } = await import('../src/features/account/view/account-audit-log');

        const prof = await dom.mount(
          createElement(AppRouterContext, {
            value: router,
            children: createElement(AccountProfileForm, {
              displayName: 'Tester',
              avatar: null,
              timezone: 'Asia/Shanghai',
              csrfToken: 'csrf-profile',
            }),
          }),
        );
        const tz = prof.container.querySelector<HTMLInputElement>('#account-timezone')!;
        expect(
          prof.container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled,
        ).toBe(true);
        await setControlValue(page, tz, 'Mars/Phobos');
        await act(async () =>
          prof.container
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
        expect(prof.container.querySelector('[role="alert"]')?.textContent).toContain(
          '不支持的时区',
        );
        await setControlValue(page, tz, 'Asia/Tokyo');
        await act(async () =>
          prof.container
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
        await setControlValue(page, tz, '');
        await act(async () =>
          prof.container
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
        expect(profileCalls).toEqual([
          { csrf: 'csrf-profile', body: { timezone_id: 'Mars/Phobos' } },
          { csrf: 'csrf-profile', body: { timezone_id: 'Asia/Tokyo' } },
          { csrf: 'csrf-profile', body: { timezone_id: null } },
        ]);
        expect(refreshCalls).toBe(2);

        const overview = await dom.mount(
          createElement(AccountOverview, {
            actor: {
              user: { id: ownerId, display_name: 'Owner' },
              csrf_token: null,
              confirmed_timezone: null,
            },
            account: null,
            canSignOut: false,
            initialSection: 'workspace',
            workspaces: [
              {
                readable_paths: ['docs'],
                writable_paths: [],
                workspace_id: 'ws-1',
                label: '旧资料',
              },
              {
                readable_paths: ['docs'],
                writable_paths: [],
                workspace_id: 'ws-2',
                label: '本机资料',
                source: 'local',
              },
              {
                readable_paths: ['docs'],
                writable_paths: [],
                workspace_id: 'ws-3',
                label: '云端资料',
                source: 'cloud',
              },
            ],
          }),
        );
        expect(overview.container.textContent).toContain('已授权 2 个受管目录');
        expect(document.querySelector('#workspace-registration')?.textContent).not.toContain(
          '云端资料',
        );

        const audit = await dom.mount(createElement(AccountAuditLog));
        expect(audit.container.textContent).not.toContain('private-detail');
        expect(audit.container.textContent).not.toContain('192.0.2.123');
        await clickButtonByText(audit.container, '加载更多');
        await clickButtonByText(audit.container, '重试读取审计记录（GET）');
        expect(auditCalls.slice(1)).toEqual(
          Array(2).fill('/api/v1/me/audit-events?before=%2Ba%2Fb%3D'),
        );
        expect(audit.container.querySelectorAll('li')).toHaveLength(2);
      },
    );
  });

  it('validates AccountSearchBudget admin controls, integer fen save and denied PUT readback', async () => {
    const personal = {
      backend: 'baidu',
      dailyUsage: Array.from({ length: 7 }, (_, i) => ({
        date: `2026-12-${String(7 - i).padStart(2, '0')}`,
        searches: 2,
        pages: i,
      })),
      personal: { used: 2, limit: 10, remaining: 8 },
      resetsAt: '2026-12-01T16:00:00.000Z',
      resetsAtDisplay: '2026/12/02 00:00',
    };
    const admin = {
      personalDailyLimit: 10,
      freeDailyCalls: 50,
      paidDailyBudgetFen: 60,
      used: 51,
      limit: 66,
      remaining: 15,
      estimatedPaidMilliYuan: 36,
    };
    const writes: unknown[] = [];
    let putStatus = 200;
    let includeAdmin = true;

    await withTestDom(
      {
        url: 'http://web.test/account?section=search-budget',
        fetch: async (input, init) => {
          if (String(input) === '/api/v1/me/search-budget')
            return okEnvelope(includeAdmin ? { ...personal, admin } : personal);
          expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
          const body = JSON.parse(String(init?.body));
          writes.push(body);
          return putStatus !== 200
            ? errorEnvelope(putStatus, 'REJECTED', 'failed')
            : okEnvelope({ ...personal, admin: { ...admin, ...body, estimatedPaidMilliYuan: 72 } });
        },
      },
      async ({ page, dom }) => {
        const { AccountSearchBudget } =
          await import('../src/features/account/view/account-search-budget');
        const { container } = await dom.mount(
          createElement(AccountSearchBudget, { csrfToken: 'csrf' }),
        );
        expect(container.textContent).toContain('北京时间 UTC+8');
        expect(container.textContent).not.toMatch(/DeepSeek|百度/);
        const limit = container.querySelector<HTMLInputElement>(
          '#search-budget-personalDailyLimit',
        )!;
        const money = container.querySelector<HTMLInputElement>(
          '#search-budget-paidDailyBudgetFen',
        )!;
        const submit = () =>
          act(async () =>
            container
              .querySelector('form')!
              .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
          );

        await setControlValue(page, limit, String(SEARCH_BUDGET_MAX_SETTING + 1));
        await submit();
        expect([limit.getAttribute('aria-invalid'), writes]).toEqual(['true', []]);

        await setControlValue(page, limit, '12');
        await setControlValue(page, money, '1.23');
        await submit();
        expect(writes).toEqual([
          { personalDailyLimit: 12, freeDailyCalls: 50, paidDailyBudgetFen: 123 },
        ]);
        expect(container.querySelector('[role=status]')?.textContent).toBe('搜索额度已保存。');

        putStatus = 403;
        includeAdmin = false;
        await setControlValue(page, limit, '15');
        await submit();
        expect(container.querySelector('form')).toBeNull();
        expect(container.querySelector('[role=alert]')?.textContent).toContain('本次保存被拒绝');
      },
    );
  });

  it('enforces reminder detail non-cancellable states, CSRF gate, two-step abort, D10 wording and UUID idempotency reuse', async () => {
    const task = {
      task_id: taskId,
      kind: 'reminder',
      state: 'scheduled',
      state_version: 1,
      fire_at_local: '2026-12-20T09:00:00',
      timezone_id: 'Asia/Shanghai',
      resolved_utc_offset_seconds: 28800,
      fire_at_utc: '2026-12-20T01:00:00Z',
      source_approval_id: null,
      source_invocation_id: null,
      schedule_receipt: 'receipt-1',
      recreated_from: null,
      created_at: '2026-12-16T00:00:00Z',
      notifications: [],
    };
    const returnTo = `/tasks/${taskId}`;
    const cancelKeys: string[] = [];
    let attempt = 0;
    await withTestDom(
      {
        url: `http://web.test/tasks/${taskId}`,
        fetch: async (input, init) => {
          const url = String(input);
          if (url === '/api/v1/me') return meEnvelope({ id: ownerId, csrfToken: 'csrf-recovered' });
          if (url === `/api/v1/tasks/${taskId}` && (!init?.method || init.method === 'GET')) {
            return okEnvelope(task);
          }
          cancelKeys.push(JSON.parse(String(init?.body)).idempotency_key);
          expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf-recovered');
          if (++attempt === 1) throw new Error('network dropped');
          return okEnvelope({ task_id: taskId, state: 'cancel_pending', duplicate: false });
        },
      },
      async ({ dom }) => {
        // UI dependencies detect DOM support on first import, including the account dialogs.
        const { ReminderDetailBody } =
          await import('../src/features/reminders/view/reminder-detail-body');
        for (const state of ['cancelled', 'fired', 'missed', 'cancel_pending'] as const) {
          const m = await dom.mount(
            createElement(ReminderDetailBody, {
              taskId,
              initialDetail: { ok: true, data: { ...task, state } },
              returnTo,
              meResult: {
                ok: true,
                data: {
                  user: { id: ownerId, display_name: 'T' },
                  csrf_token: 'c',
                  confirmed_timezone: null,
                },
              },
            }),
          );
          expect(
            [...m.container.querySelectorAll<HTMLButtonElement>('button')].find(
              (b) => b.textContent?.trim() === '取消这条提醒',
            )!.disabled,
          ).toBe(true);
        }
        const { container } = await dom.mount(
          createElement(ReminderDetailBody, {
            taskId,
            initialDetail: { ok: true, data: task },
            returnTo,
            meResult: {
              ok: true,
              data: {
                user: { id: ownerId, display_name: 'T' },
                csrf_token: null,
                confirmed_timezone: null,
              },
            },
          }),
        );
        const cancelBtn = () =>
          [...container.querySelectorAll<HTMLButtonElement>('button')].find(
            (b) => b.textContent?.trim() === '取消这条提醒',
          )!;
        expect(cancelBtn().disabled).toBe(true);
        await clickButtonByText(container, '重新读取身份');
        await clickButtonByText(container, '取消这条提醒');
        await clickButtonByText(container, '保留提醒');
        expect(cancelKeys).toHaveLength(0);

        await clickButtonByText(container, '取消这条提醒');
        await clickButtonByText(container, '确认取消此提醒');
        expect(container.textContent).toContain('不会自动补发取消');
        expect(cancelBtn().disabled).toBe(true);

        await clickButtonByText(container, '读取取消状态');
        await clickButtonByText(container, '取消这条提醒');
        await clickButtonByText(container, '确认取消此提醒');
        expect(cancelKeys).toHaveLength(2);
        expect(cancelKeys[1]).toBe(cancelKeys[0]);
        expect(container.textContent).toContain('不能视作已取消');
        expect(container.textContent).toContain('取消处理中');
        expect(container.textContent).not.toContain('已确认排期');
      },
    );
  });
});
