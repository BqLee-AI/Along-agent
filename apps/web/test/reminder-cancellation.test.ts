import { expect, it } from 'bun:test';
import { createElement } from 'react';
import { ReminderDetailBody } from '../src/features/reminders/view/reminder-detail-body';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { meEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const returnTo = `/tasks/${taskId}`;
const taskPath = `/api/v1${returnTo}`;
const task = {
  task_id: taskId,
  kind: 'reminder',
  state: 'scheduled' as const,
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
const identity = {
  user: { id: ownerId, display_name: 'Owner' },
  confirmed_timezone: 'Asia/Tokyo',
};

function cancelButton(container: ParentNode) {
  return [...container.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === '取消这条提醒',
  );
}

it.each(['cancelled', 'fired', 'missed', 'cancel_pending'] as const)(
  'disables reminder cancellation in %s state even with CSRF',
  async (state) => {
    await withTestDom({}, async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(ReminderDetailBody, {
          taskId,
          initialDetail: { ok: true, data: { ...task, state } },
          returnTo,
          meResult: { ok: true, data: { ...identity, csrf_token: 'csrf' } },
        }),
      );
      expect(cancelButton(container)?.disabled).toBe(true);
    });
  },
);

it('recovers CSRF, requires explicit confirmation and status read before retry, and never treats a pending receipt as cancellation', async () => {
  const requests: unknown[] = [];
  let key: string | undefined;
  await withTestDom(
    {
      url: `http://web.test${returnTo}`,
      fetch: (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url === '/api/v1/me') {
          requests.push([method, url]);
          return meEnvelope({
            id: ownerId,
            csrfToken: 'csrf-recovered',
            confirmedTimezone: 'Asia/Tokyo',
          });
        }
        if (method === 'GET' && url === taskPath) {
          requests.push([method, url]);
          return okEnvelope(task);
        }
        const body = JSON.parse(String(init?.body));
        requests.push([method, url, new Headers(init?.headers).get('x-csrf-token'), body]);
        if (key === undefined) {
          key = body.idempotency_key;
          throw new Error('network dropped');
        }
        return okEnvelope({ task_id: taskId, state: 'cancel_pending', duplicate: false });
      },
    },
    async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(ReminderDetailBody, {
          taskId,
          initialDetail: { ok: true, data: task },
          returnTo,
          meResult: { ok: true, data: { ...identity, csrf_token: null } },
        }),
      );
      expect(cancelButton(container)?.disabled).toBe(true);
      expect(requests).toEqual([]);
      await clickButtonByText(container, '重新读取身份');
      expect(cancelButton(container)?.disabled).toBe(false);
      await clickButtonByText(container, '取消这条提醒');
      await clickButtonByText(container, '保留提醒');
      expect(requests).toEqual([['GET', '/api/v1/me']]);

      await clickButtonByText(container, '取消这条提醒');
      await clickButtonByText(container, '确认取消此提醒');
      expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      const post = [
        'POST',
        `${taskPath}/actions/cancel`,
        'csrf-recovered',
        { idempotency_key: key },
      ];
      expect(requests).toEqual([['GET', '/api/v1/me'], post]);
      expect(container.textContent).toContain('不会自动补发取消');
      expect(cancelButton(container)?.disabled).toBe(true);

      await clickButtonByText(container, '读取取消状态');
      expect(requests).toEqual([['GET', '/api/v1/me'], post, ['GET', taskPath]]);
      expect(cancelButton(container)?.disabled).toBe(false);
      await clickButtonByText(container, '取消这条提醒');
      await clickButtonByText(container, '确认取消此提醒');
      expect(requests).toEqual([['GET', '/api/v1/me'], post, ['GET', taskPath], post]);
      expect(cancelButton(container)?.disabled).toBe(true);
      expect(container.textContent).toContain('不能视作已取消');
      expect(container.textContent).toContain('取消处理中');
      expect(container.textContent).not.toContain('提醒已取消');
      expect(container.textContent).not.toContain('已确认排期');
      const reminder = container.querySelector('[aria-label="提醒时间与状态"]');
      expect(reminder?.textContent).toContain('2026-12-20 09:00');
      expect(reminder?.textContent).toContain('Asia/Shanghai');
    },
  );
});
