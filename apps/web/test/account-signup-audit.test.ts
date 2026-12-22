import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { submitSignUp } from '../src/features/account/model/registration';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const objectId = '22222222-2222-4222-8222-222222222222';

// Base UI checks for a document at import time, before mounting the dialog portal.
async function signUpPage(initialMode: 'light' | 'dark' = 'light') {
  const { AppTheme } = await import('../src/shared/ui/app-theme');
  const { SignUpFlow } = await import('../src/features/account/view/sign-up-flow');
  return createElement(AppTheme, { initialMode, children: createElement(SignUpFlow) });
}

function preferReducedMotion() {
  // Avoid leaving native animation promises pending when the test window closes.
  const matchMedia = window.matchMedia.bind(window);
  window.matchMedia = (query) => {
    const media = matchMedia(query);
    if (query === '(prefers-reduced-motion: reduce)') {
      Object.defineProperty(media, 'matches', { value: true });
    }
    return media;
  };
}

describe('public registration', () => {
  it.each(['open', 'invite_only', 'invalid'])(
    'login and signup agree on %s registration status',
    async (registration_mode) => {
      const calls: string[] = [];
      await withTestDom(
        {
          fetch: async (input: RequestInfo | URL) => {
            calls.push(String(input));
            return okEnvelope({ state: 'ready', registration_mode });
          },
        },
        async ({ dom }) => {
          preferReducedMotion();
          // Show the footer immediately instead of relying on simulated intersection geometry.
          Object.defineProperty(window, 'IntersectionObserver', {
            configurable: true,
            value: undefined,
          });
          const { AppTheme } = await import('../src/shared/ui/app-theme');
          const { LoginFlow } = await import('../src/features/account/view/login-flow');
          const login = await dom.mount(
            createElement(AppTheme, {
              initialMode: 'light',
              children: createElement(LoginFlow, { returnTo: '/', destinationLabel: '首页' }),
            }),
          );
          const signup = await dom.mount(await signUpPage());
          expect(login.container.querySelector('#login_name')).not.toBeNull();
          expect(Boolean(login.container.querySelector('a[href="/sign-up"]'))).toBe(
            registration_mode === 'open',
          );
          expect(Boolean(signup.container.querySelector('form'))).toBe(
            registration_mode === 'open',
          );
          expect(calls).toEqual(['/api/v1/auth/status', '/api/v1/auth/status']);
          if (registration_mode === 'invalid') {
            expect(login.container.querySelector('[role="alert"]')).toBeNull();
            dom.setFetch(async () => okEnvelope({ state: 'ready', registration_mode: 'open' }));
            await clickButtonByText(signup.container, '重新读取');
            expect(signup.container.querySelector('form')).not.toBeNull();
          }
        },
      );
    },
  );

  it('interprets changed eligibility, captcha failure, HTTP-date cooldown and uncertain receipts', async () => {
    const body = { email: 'lin@example.test', password: 'private-example' };
    await withTestDom({}, async ({ dom }) => {
      for (const [reason, status] of [
        ['REGISTRATION_CLOSED', { state: 'ready', registration_mode: 'invite_only' }],
        ['INITIALIZATION_REQUIRED', { state: 'setup_required' }],
      ] as const) {
        dom.setFetch(async () => errorEnvelope(403, 'FORBIDDEN', 'closed', { reason }));
        expect(await submitSignUp(body)).toEqual({ kind: 'closed', status });
      }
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
      for (const response of [
        () => okEnvelope({ accepted: false }, { status: 202 }),
        () => errorEnvelope(503, 'NOT_READY'),
        () => {
          throw new TypeError('offline');
        },
      ]) {
        dom.setFetch(response);
        expect(await submitSignUp(body)).toMatchObject({
          kind: 'failed',
          message: expect.stringContaining('先查看邮箱'),
        });
      }
    });
  });

  it.each([
    ['setup_required', 'open', '/setup'],
    ['ready', 'invite_only', '/login'],
  ])('does not accept signups when %s / %s', async (state, registration_mode, target) => {
    await withTestDom(
      { fetch: async () => okEnvelope({ state, registration_mode }) },
      async ({ dom }) => {
        const { container } = await dom.mount(await signUpPage('dark'));
        expect(container.querySelector('input[name=password]')).toBeNull();
        expect(container.querySelector(`a[href="${target}"]`)).not.toBeNull();
      },
    );
  });

  it('discards the old Turnstile token when the widget switches themes and after a rejected submission', async () => {
    const previousKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'test-site';
    const widgets: { theme: string; callback: (token: string) => void }[] = [];
    const sent: string[] = [];
    try {
      await withTestDom(
        {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input).endsWith('/status'))
              return okEnvelope({ state: 'ready', registration_mode: 'open' });
            sent.push(JSON.parse(String(init?.body)).captcha_token);
            return errorEnvelope(422, 'VALIDATION', 'captcha', { reason: 'CAPTCHA_FAILED' });
          },
        },
        async ({ dom, page }) => {
          dom.setGlobal('FormData', page.FormData);
          preferReducedMotion();
          Object.defineProperty(window, 'turnstile', {
            value: {
              render: (_element: HTMLElement, widget: (typeof widgets)[number]) =>
                String(widgets.push(widget)),
              remove: () => {},
            },
          });
          const { container } = await dom.mount(await signUpPage());
          await act(async () => {
            document.getElementById('along-turnstile')!.dispatchEvent(new Event('load'));
          });
          const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
          expect(submit.disabled).toBe(true);
          await act(async () => widgets[0].callback('first-token'));
          expect(submit.disabled).toBe(false);
          await act(async () => {
            container
              .querySelector<HTMLButtonElement>('button[aria-label="切换到深色模式"]')!
              .click();
          });
          expect(widgets[1].theme).toBe('dark');
          await act(async () => widgets[0].callback('stale-token'));
          expect(submit.disabled).toBe(true);
          await act(async () => widgets[1].callback('second-token'));
          await setControlValue(
            page,
            container.querySelector<HTMLInputElement>('#signup-email')!,
            'lin@example.test',
          );
          await setControlValue(
            page,
            container.querySelector<HTMLInputElement>('#signup-password')!,
            'private-example',
          );
          await act(async () => {
            container
              .querySelector('form')!
              .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          });
          expect(sent).toEqual(['second-token']);
          expect(submit.disabled).toBe(true);
          await act(async () => widgets[2].callback('fresh-token'));
          expect(submit.disabled).toBe(false);
        },
      );
    } finally {
      if (previousKey === undefined) delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
      else process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = previousKey;
    }
  });

  it.each([202, 429])(
    'submits only signup fields and distinguishes queued mail from throttling (%i)',
    async (status) => {
      const requests: unknown[] = [];
      const fields = {
        email: 'lin@example.test',
        password: 'private-example',
        display_name: '林一',
      };
      await withTestDom(
        {
          url: 'http://web.test/sign-up',
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            if (String(input) === '/api/v1/auth/status')
              return okEnvelope({ state: 'ready', registration_mode: 'open' });
            requests.push([String(input), init?.method, JSON.parse(String(init?.body))]);
            return status === 202
              ? okEnvelope({ accepted: true }, { status })
              : errorEnvelope(status, 'RATE_LIMITED', 'rate limited', {
                  headers: { 'Retry-After': '37' },
                });
          },
        },
        async ({ page, dom }) => {
          dom.setGlobal('FormData', page.FormData);
          const { container } = await dom.mount(await signUpPage());
          for (const [name, value] of Object.entries(fields)) {
            await setControlValue(
              page,
              container.querySelector<HTMLInputElement>(`input[name=${name}]`)!,
              value,
            );
          }
          await act(async () => {
            const form = container.querySelector('form')!;
            for (let i = 0; i < 2; i++) {
              form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            }
          });
          expect(requests).toEqual([['/api/v1/auth/sign-up', 'POST', fields]]);
          if (status === 202) {
            expect(container.textContent).toContain('验证邮件已提交发送队列');
            expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
            expect(document.activeElement?.textContent).toContain('注册请求已接受');
            expect(container.querySelector('input[name=password]')).toBeNull();
          } else {
            expect(container.textContent).toContain('37');
            expect(
              container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled,
            ).toBe(true);
            await act(async () => {
              container
                .querySelector('form')!
                .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            });
            expect(requests).toHaveLength(1);
            expect(container.textContent).not.toContain('验证邮件已提交发送队列');
          }
        },
      );
    },
  );
});

it('counts and lists only explicit and legacy local registrations in the account panel', async () => {
  const paths = { readable_paths: ['docs'], writable_paths: [] };
  await withTestDom({ fetch: async () => errorEnvelope(503, 'NOT_READY') }, async ({ dom }) => {
    const { AccountOverview } = await import('../src/features/account/view/account-overview');
    const { container } = await dom.mount(
      createElement(AccountOverview, {
        actor: {
          user: { id: workspaceId, display_name: 'Owner' },
          csrf_token: null,
          confirmed_timezone: null,
        },
        account: null,
        canSignOut: false,
        initialSection: 'workspace',
        workspaces: [
          { ...paths, workspace_id: 'ws-legacy', label: '旧资料' },
          { ...paths, workspace_id: 'ws-local', label: '本机资料', source: 'local' },
          { ...paths, workspace_id: 'ws-cloud', label: '云端资料', source: 'cloud' },
        ],
      }),
    );
    expect(container.textContent).toContain('已授权 2 个受管目录');
    const dialog = document.querySelector('#workspace-registration');
    expect(dialog?.textContent).toContain('旧资料');
    expect(dialog?.textContent).toContain('本机资料');
    expect(dialog?.textContent).not.toContain('云端资料');
  });
});

it('filters across audit pages, retries an opaque cursor and renders only the owner projection', async () => {
  const first = {
    id: workspaceId,
    event_type: 'auth.sign_in',
    outcome: 'succeeded',
    recorded_at_utc: '2026-11-06T07:08:09.123456Z',
    action: null,
    resource_type: null,
    metadata: { extra: 'private-detail' },
    ip_address: '192.0.2.123',
  };
  const calls: string[] = [];
  await withTestDom(
    {
      fetch: async (input: RequestInfo | URL) => {
        calls.push(String(input));
        if (calls.length === 1) return okEnvelope({ items: [first], next_cursor: '+a/b=' });
        if (calls.length === 2) return errorEnvelope(503, 'NOT_READY');
        return okEnvelope({
          items: [
            {
              ...first,
              id: objectId,
              event_type: 'entitlement.override_change',
              outcome: 'denied',
              action: 'revoke',
            },
          ],
          next_cursor: null,
        });
      },
    },
    async ({ dom }) => {
      const { AccountAuditLog } = await import('../src/features/account/view/account-audit-log');
      const { container } = await dom.mount(createElement(AccountAuditLog));
      expect(container.querySelector('li')?.textContent).toContain('登录');
      expect(container.textContent).not.toContain('private-detail');
      expect(container.textContent).not.toContain('192.0.2.123');
      await clickButtonByText(container, '订阅与权益');
      expect(container.querySelector('li')).toBeNull();
      await clickButtonByText(container, '加载更多');
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.textContent).not.toContain('test-error');
      await clickButtonByText(container, '登录与会话');
      expect(container.querySelector('li')?.textContent).toContain('登录');
      await clickButtonByText(container, '订阅与权益');
      await clickButtonByText(container, '重试读取审计记录（GET）');
      expect(calls.slice(1)).toEqual(Array(2).fill('/api/v1/me/audit-events?before=%2Ba%2Fb%3D'));
      expect(container.querySelector('li')?.textContent).toContain('权益调整');
      expect(container.querySelector('li')?.textContent).toContain('已拒绝');
      expect(container.querySelector('li')?.textContent).toContain('撤销');
      await clickButtonByText(container, '全部');
      expect(container.querySelectorAll('li')).toHaveLength(2);
      expect(container.textContent).not.toContain('加载更多');
      expect(calls).toHaveLength(3);
    },
  );
});
