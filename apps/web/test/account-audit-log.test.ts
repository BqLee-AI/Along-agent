import { expect, it } from 'bun:test';
import { createElement } from 'react';
import { AccountAuditLog } from '../src/features/account/view/account-audit-log';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

it('retains audit results while retrying the same opaque cursor and displays no private diagnostics', async () => {
  const first = {
    id: '11111111-1111-4111-8111-111111111111',
    event_type: 'auth.sign_in',
    outcome: 'succeeded',
    recorded_at_utc: '2026-11-06T07:08:09Z',
    action: null,
    resource_type: null,
    metadata: { extra: 'private-detail' },
    ip_address: '192.0.2.123',
  };
  const calls: string[] = [];
  await withTestDom(
    {
      fetch: (input, init) => {
        calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
        if (calls.length === 1) return okEnvelope({ items: [first], next_cursor: '+a/b=' });
        if (calls.length === 2) return errorEnvelope(503, 'NOT_READY', 'private-error');
        return okEnvelope({
          items: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              event_type: 'entitlement.override_change',
              outcome: 'denied',
              recorded_at_utc: first.recorded_at_utc,
              action: 'revoke',
              resource_type: null,
            },
          ],
          next_cursor: null,
        });
      },
    },
    async ({ dom }) => {
      const { container } = await dom.mount(createElement(AccountAuditLog));
      expect(container.querySelector('li h3')?.textContent).toBe('登录');
      expect(container.textContent).not.toContain('private-detail');
      expect(container.textContent).not.toContain('192.0.2.123');
      await clickButtonByText(container, '加载更多');
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.textContent).not.toContain('private-error');
      expect(container.querySelector('li h3')?.textContent).toBe('登录');
      await clickButtonByText(container, '重试读取审计记录（GET）');
      expect(calls).toEqual([
        'GET /api/v1/me/audit-events',
        'GET /api/v1/me/audit-events?before=%2Ba%2Fb%3D',
        'GET /api/v1/me/audit-events?before=%2Ba%2Fb%3D',
      ]);
      expect([...container.querySelectorAll('li h3')].map((item) => item.textContent)).toEqual([
        '登录',
        '权益调整',
      ]);
    },
  );
});
