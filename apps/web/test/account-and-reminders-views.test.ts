import { describe, expect, it, mock } from 'bun:test';
import { act, createElement } from 'react';
import type { ApiResult } from '../src/shared/http/result';
import type { Me } from '../src/shared/session/identity';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

let refreshCalls = 0;
mock.module('next/navigation', () => ({
  useRouter: () => ({
    push: () => {},
    refresh: () => {
      refreshCalls += 1;
    },
    replace: () => {},
  }),
}));

const ownerId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';

const validMe: ApiResult<Me> = {
  ok: true,
  data: {
    user: { id: ownerId, display_name: 'Tester' },
    csrf_token: 'csrf-reminder',
    confirmed_timezone: 'Asia/Shanghai',
  },
};

describe('AccountProfileForm validation, submission, and failure recovery', () => {
  it('keeps submit disabled until edited, rejects blank display names client-side, and posts only changed fields with CSRF', async () => {
    const { AccountProfileForm } = await import('../src/features/account/view/AccountProfileForm');
    refreshCalls = 0;
    const calls: Array<{ url: string; method: string; csrf: string | null; body: unknown }> = [];
    let shouldFail = false;

    await withTestDom(
      {
        url: 'http://web.test/account',
        fetch: (async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          const csrf = new Headers(init?.headers).get('x-csrf-token');
          const body = init?.body ? JSON.parse(String(init.body)) : null;
          calls.push({ url, method, csrf, body });
          if (shouldFail) return errorEnvelope(422, 'UNKNOWN_TIMEZONE', '不支持的时区');
          return okEnvelope({
            display_name: (body as { display_name?: string }).display_name ?? 'Tester',
            timezone_id: (body as { timezone_id?: string | null }).timezone_id ?? null,
          });
        }) as typeof fetch,
      },
      async ({ page, dom }) => {
        const { container } = await dom.mount(
          createElement(AccountProfileForm, {
            displayName: 'Tester',
            avatar: null,
            timezone: 'Asia/Shanghai',
            csrfToken: 'csrf-profile',
          }),
        );
        const submitBtn = () =>
          container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        const nameInput = container.querySelector<HTMLInputElement>('#account-display-name')!;
        const tzInput = container.querySelector<HTMLInputElement>('#account-timezone')!;
        const form = container.querySelector('form')!;

        expect(submitBtn().disabled).toBe(true);

        // Blank display name fails client validation before calling fetch
        await setControlValue(page, nameInput, '   ');
        expect(submitBtn().disabled).toBe(false);
        await act(async () => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(container.querySelector('[role="alert"]') !== null).toBe(true);
        expect(calls).toHaveLength(0);

        // Server failure retains user draft and displays role="alert"
        shouldFail = true;
        await setControlValue(page, nameInput, 'Tester');
        await setControlValue(page, tzInput, 'Mars/Phobos');
        await act(async () => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual({
          url: '/api/v1/auth/account/profile',
          method: 'POST',
          csrf: 'csrf-profile',
          body: { timezone_id: 'Mars/Phobos' },
        });
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('不支持的时区');
        expect(tzInput.value).toBe('Mars/Phobos');

        // Valid save sends only changed fields, shows role="status", refreshes router, and disables submit again
        shouldFail = false;
        await setControlValue(page, tzInput, 'Asia/Tokyo');
        await act(async () => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(calls[1]).toEqual({
          url: '/api/v1/auth/account/profile',
          method: 'POST',
          csrf: 'csrf-profile',
          body: { timezone_id: 'Asia/Tokyo' },
        });
        expect(container.querySelector('[role="status"]') !== null).toBe(true);
        expect(submitBtn().disabled).toBe(true);
        expect(refreshCalls).toBe(1);
      },
    );
  });
});

describe('CancelAction safety contract, two-step confirmation, and idempotent uncertainty recovery', () => {
  it.each(['cancelled', 'fired', 'missed', 'cancel_pending'] as const)(
    'disables cancel button when reminder state is non-cancellable (%s)',
    async (state) => {
      const { default: CancelAction } = await import('../src/features/reminders/view/CancelAction');
      await withTestDom({ url: `http://web.test/tasks/${taskId}` }, async ({ dom }) => {
        const { container } = await dom.mount(
          createElement(CancelAction, { taskId, state, meResult: validMe }),
        );
        const cancelBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
          (b) => b.textContent?.trim() === '取消这条提醒',
        )!;
        expect(cancelBtn.disabled).toBe(true);
      });
    },
  );

  it('requires CSRF token, supports two-step abort, preserves D10 cancel_pending receipt wording, and reuses idempotency key after uncertain failure', async () => {
    const { default: CancelAction } = await import('../src/features/reminders/view/CancelAction');
    const cancelKeys: string[] = [];
    const csrfHeaders: Array<string | null> = [];
    const taskReadPaths: string[] = [];
    let attempt = 0;

    await withTestDom(
      {
        url: `http://web.test/tasks/${taskId}`,
        fetch: (async (input, init) => {
          const url = String(input);
          if (url === '/api/v1/me') {
            return meEnvelope({ id: ownerId, csrfToken: 'csrf-recovered' });
          }
          if (url === `/api/v1/tasks/${taskId}` && (!init?.method || init.method === 'GET')) {
            taskReadPaths.push(url);
            return okEnvelope({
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
            });
          }
          if (url === `/api/v1/tasks/${taskId}/actions/cancel` && init?.method === 'POST') {
            attempt += 1;
            const body = JSON.parse(String(init.body)) as { idempotency_key: string };
            cancelKeys.push(body.idempotency_key);
            csrfHeaders.push(new Headers(init.headers).get('x-csrf-token'));
            if (attempt === 1) throw new Error('network dropped');
            return okEnvelope({ task_id: taskId, state: 'cancel_pending', duplicate: false });
          }
          throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
        }) as typeof fetch,
      },
      async ({ dom }) => {
        // Start with missing CSRF token -> cancel disabled until identity recovered
        const { container } = await dom.mount(
          createElement(CancelAction, {
            taskId,
            state: 'scheduled',
            meResult: {
              ok: true,
              data: {
                user: { id: ownerId, display_name: 'Tester' },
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
        expect(cancelBtn().disabled).toBe(false);

        // Two-step confirmation: backing out sends zero POSTs
        await clickButtonByText(container, '取消这条提醒');
        await clickButtonByText(container, '保留提醒');
        expect(cancelKeys).toHaveLength(0);

        // Confirm cancel -> network error enters uncertain state, disables cancel until explicit GET read
        await clickButtonByText(container, '取消这条提醒');
        await clickButtonByText(container, '确认取消此提醒');
        expect(cancelKeys).toHaveLength(1);
        expect(csrfHeaders[0]).toBe('csrf-recovered');
        expect(cancelBtn().disabled).toBe(true);
        expect(container.textContent).toContain('不会自动补发取消');

        // Explicit GET state read confirms still scheduled, re-enables cancel, and retry reuses exact same UUID idempotency key
        await clickButtonByText(container, '读取取消状态');
        expect(taskReadPaths).toEqual([`/api/v1/tasks/${taskId}`]);
        expect(cancelKeys).toHaveLength(1);
        expect(cancelBtn().disabled).toBe(false);
        await clickButtonByText(container, '取消这条提醒');
        await clickButtonByText(container, '确认取消此提醒');

        expect(cancelKeys).toHaveLength(2);
        expect(cancelKeys[0]).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );
        expect(cancelKeys[1]).toBe(cancelKeys[0]);
        // Keep D10 cancel_pending safety wording: accepted cancel_pending != cancelled
        expect(container.textContent).toContain('不能视作已取消');
        expect(cancelBtn().disabled).toBe(true);
      },
    );
  });
});
