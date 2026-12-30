import { expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

it('saves only changed profile fields with CSRF, keeps rejected edits, and can clear the timezone', async () => {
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
  const calls: unknown[] = [];
  await withTestDom(
    {
      url: 'http://web.test/account',
      fetch: (input, init) => {
        const body = JSON.parse(String(init?.body));
        calls.push([
          init?.method,
          String(input),
          new Headers(init?.headers).get('x-csrf-token'),
          body,
        ]);
        return body.timezone_id === 'Mars/Phobos'
          ? errorEnvelope(422, 'UNKNOWN_TIMEZONE')
          : okEnvelope({ display_name: 'Tester', timezone_id: body.timezone_id });
      },
    },
    async ({ page, dom }) => {
      // UI primitives may detect DOM support on first module evaluation.
      const { AccountProfileForm } =
        await import('../src/features/account/view/account-profile-form');
      const { container } = await dom.mount(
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
      const tz = container.querySelector<HTMLInputElement>('#account-timezone')!;
      const save = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(save.disabled).toBe(true);
      await act(async () => save.click());
      expect(calls).toEqual([]);

      await setControlValue(page, tz, 'Mars/Phobos');
      expect(save.disabled).toBe(false);
      await act(async () => save.click());
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(tz.value).toBe('Mars/Phobos');
      expect(save.disabled).toBe(false);
      expect(refreshCalls).toBe(0);

      await setControlValue(page, tz, 'Asia/Tokyo');
      await act(async () => save.click());
      expect(save.disabled).toBe(true);
      expect(tz.value).toBe('Asia/Tokyo');

      await setControlValue(page, tz, '');
      await act(async () => save.click());
      expect(save.disabled).toBe(true);
      expect(tz.value).toBe('');
      expect(calls).toEqual([
        ['POST', '/api/v1/auth/account/profile', 'csrf-profile', { timezone_id: 'Mars/Phobos' }],
        ['POST', '/api/v1/auth/account/profile', 'csrf-profile', { timezone_id: 'Asia/Tokyo' }],
        ['POST', '/api/v1/auth/account/profile', 'csrf-profile', { timezone_id: null }],
      ]);
      expect(refreshCalls).toBe(2);
    },
  );
});
