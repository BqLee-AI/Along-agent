import { describe, expect, it } from 'bun:test';
import { createElement, StrictMode } from 'react';
import SignUpVerifyPage from '../src/app/sign-up/verify/page';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const token = 'a'.repeat(43);
const confirmLabel = '确认邮箱并完成注册';
const path = '/sign-up/verify';

describe('signup email verification', () => {
  it('captures the fragment in memory, clears the URL and verifies only on explicit confirmation', async () => {
    const calls: Array<{ url: string; method?: string; body: unknown; csrf: string | null }> = [];
    await withTestDom(
      {
        url: `http://web.test${path}?token=wrong#token=${token}`,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({
            url: String(input),
            method: init?.method,
            body: JSON.parse(String(init?.body)),
            csrf: new Headers(init?.headers).get('x-csrf-token'),
          });
          return okEnvelope({ verified: true });
        },
      },
      async ({ page, dom }) => {
        dom.setGlobal('FormData', page.FormData);
        const { container } = await dom.mount(
          createElement(StrictMode, null, createElement(SignUpVerifyPage)),
        );
        expect(page.location.href).toBe(`http://web.test${path}`);
        expect(container.textContent).not.toContain(token);
        expect(page.localStorage.length).toBe(0);
        expect(page.sessionStorage.length).toBe(0);
        expect(calls).toEqual([]);
        await clickButtonByText(container, confirmLabel);
        expect(calls).toEqual([
          { url: '/api/v1/auth/sign-up/verify', method: 'POST', body: { token }, csrf: null },
        ]);
        expect(container.querySelector('[role="status"]')?.textContent).toContain('注册邮箱已验证');
        expect(container.querySelector('a[href^="/login"]')).not.toBeNull();
        expect(page.location.href).toBe(`http://web.test${path}`);
        expect(container.querySelector('fieldset')?.disabled).toBe(true);
      },
    );
  });

  it.each([`?token=${token}`, '#token=invalid', ''])(
    'rejects missing or malformed fragment without posting (%s)',
    async (suffix) => {
      const calls: string[] = [];
      await withTestDom(
        {
          url: `http://web.test${path}${suffix}`,
          fetch: async (input: RequestInfo | URL) => {
            calls.push(String(input));
            return okEnvelope({ verified: true });
          },
        },
        async ({ page, dom }) => {
          const { container } = await dom.mount(createElement(SignUpVerifyPage));
          expect(page.location.href).toBe(`http://web.test${path}`);
          expect(container.querySelector('[role="status"]')?.textContent).toContain('链接无效');
          expect(container.querySelector('button[type="submit"]')).toBeNull();
          expect(container.querySelector('a[href^="/login"]')).not.toBeNull();
          expect(calls).toEqual([]);
        },
      );
    },
  );

  it.each([
    [409, 'TOKEN_INVALID', '注册链接无效'],
    [403, 'REGISTRATION_CLOSED', '当前未开放注册'],
  ] as const)(
    'shows a clear verification error for HTTP %i without replay or login',
    async (status, reason, message) => {
      const calls: string[] = [];
      await withTestDom(
        {
          url: `http://web.test${path}#token=${token}`,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            calls.push(`${init?.method} ${input}`);
            return errorEnvelope(
              status,
              status === 409 ? 'STATE_CONFLICT' : 'FORBIDDEN',
              'rejected',
              { reason },
            );
          },
        },
        async ({ page, dom }) => {
          dom.setGlobal('FormData', page.FormData);
          const { container } = await dom.mount(createElement(SignUpVerifyPage));
          expect(calls).toEqual([]);
          await clickButtonByText(container, confirmLabel);
          expect(calls).toEqual(['POST /api/v1/auth/sign-up/verify']);
          expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
          expect(container.textContent).not.toContain('注册邮箱已验证');
          expect(container.querySelector('a[href^="/login"]')).not.toBeNull();
          expect(page.location.href).toBe(`http://web.test${path}`);
        },
      );
    },
  );
});
