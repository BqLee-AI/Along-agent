import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import type { RecurringCommand, RecurringReminder } from '@along/contracts';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const base = '/api/v1/recurring-reminders';
const seriesId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const candidates = [
  { fold_choice: 'first', offset_seconds: -14400, fire_at_utc: '2027-11-07T05:30:00Z' },
  { fold_choice: 'second', offset_seconds: -18000, fire_at_utc: '2027-11-07T06:30:00Z' },
] as const;
const sample: RecurringReminder = {
  series_id: seriesId,
  revision: 1,
  note: '核对账单',
  state: 'active',
  error: null,
  exceptions: [],
  rule: {
    start_local_date: '2027-01-04',
    time: '09:00',
    timezone_id: 'America/New_York',
    frequency: 'weekly',
    weekdays: [1, 2, 3, 4, 5],
    fold: 'ask',
  },
  current: {
    task_id: taskId,
    state: 'saved',
    original_slot_wall_time: '2027-01-04T09:00:00',
    wall_time: '2027-01-04T09:00:00',
    fire_at_utc: '2027-01-04T14:00:00Z',
    fold: 0,
    resolved_utc_offset_seconds: -18000,
    tzdb_version: 'fixture-v1',
  },
};
const ok = (items: unknown) => okEnvelope(items, { requestId: 'read' });
const me = () =>
  meEnvelope({ id: seriesId, displayName: '本人', csrfToken: 'csrf', requestId: 'me' });

test('shows frozen wall time, timezone and instance link even when fire_at_utc changes (D2)', async () => {
  let fire = sample.current!.fire_at_utc;
  await withTestDom(
    {
      fetch: async () =>
        ok({ items: [{ ...sample, current: { ...sample.current!, fire_at_utc: fire } }] }),
    },
    async ({ dom }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      const time = () => container.querySelector('time');
      expect([time()?.textContent, time()?.getAttribute('datetime')]).toEqual([
        '2027-01-04 09:00',
        fire,
      ]);
      expect(container.textContent).toContain('America/New_York');
      expect(container.querySelector(`a[href="/tasks/${taskId}"]`)).not.toBeNull();
      fire = '2027-01-05T03:50:00Z';
      await clickButtonByText(container, '刷新');
      expect([time()?.textContent, time()?.getAttribute('datetime')]).toEqual([
        '2027-01-04 09:00',
        fire,
      ]);
    },
  );
});

test('explicit management commands preserve original slot, revision, CSRF and idempotency across response loss', async () => {
  let series: RecurringReminder | null = null;
  const submissions: RecurringCommand[] = [];
  await withTestDom(
    {
      fetch: async (input, init) => {
        const path = String(input);
        if (path === '/api/v1/me') return me();
        if (path !== base) throw new Error(`unexpected ${path}`);
        if (init?.method !== 'POST') return ok({ items: series ? [series] : [] });
        expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf');
        const cmd = JSON.parse(String(init.body)) as RecurringCommand;
        submissions.push(cmd);
        if (submissions.length === 1) throw new TypeError('response lost');
        if (cmd.action === 'create') series = sample;
        if (!series) throw new Error('missing series');
        if (cmd.action === 'override' || cmd.action === 'skip') {
          series = {
            ...series,
            exceptions: [
              {
                kind: cmd.action,
                original_slot_wall_time: cmd.original_slot_wall_time,
                wall_time: cmd.action === 'override' ? (cmd.wall_time ?? null) : null,
              },
            ],
          };
        } else if (cmd.action === 'pause' || cmd.action === 'stop') {
          series = {
            ...series,
            state: cmd.action === 'pause' ? 'paused' : 'stopped',
            current: null,
          };
        } else if (cmd.action === 'resume') {
          series = { ...series, state: 'active', current: sample.current };
        } else if (cmd.action === 'replace') {
          series = { ...series, revision: 2, note: cmd.note, rule: cmd.rule, exceptions: [] };
        }
        return ok(series);
      },
    },
    async ({ dom, page }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      const click = (name: string) => clickButtonByText(container, name);
      const fill = async (name: string, value: string) => {
        const input = [...container.querySelectorAll('label')]
          .find((i) => i.firstChild?.textContent === name)
          ?.querySelector('input,select,textarea');
        await setControlValue(page, input as unknown as HTMLInputElement, value);
      };
      const flush = async () => {
        for (let i = 0; i < 4; i++)
          await act(async () => {
            await Promise.resolve();
            await new Promise((r) => setTimeout(r, 10));
          });
      };

      await click('新建重复提醒');
      await fill('提醒内容', sample.note);
      await fill('开始日期', '2027-01-04');
      await fill('提醒时间', '09:00');
      await fill('时区', sample.rule.timezone_id);
      await act(async () =>
        container
          .querySelector<HTMLElement>('button[aria-labelledby="recurring-frequency-label"]')!
          .click(),
      );
      await flush();
      await act(async () =>
        (
          [...page.document.querySelectorAll('[role="option"]')].find((el) =>
            el.textContent?.includes('每周'),
          ) as unknown as HTMLElement
        ).click(),
      );
      await flush();
      await click('工作日');
      await click('保存提醒');
      await click('保存提醒');
      expect(submissions[1]).toEqual(submissions[0]);

      await click('改期一次');
      await fill('原提醒时间', '2027-01-06T09:00:00');
      await fill('改至时间', '2027-01-08T10:00:00');
      await click('确认改期');
      await click('跳过下次');
      await click('确认跳过');
      await click('暂停');
      await click('确认暂停');
      await click('恢复');
      await click('确认恢复');
      await click('编辑');
      expect(container.textContent).toContain('失效');
      await fill('提醒内容', '核对新账单');
      await click('保存修改');
      await click('停止');
      await click('确认停止');

      expect(submissions.map((x) => x.action)).toEqual([
        'create',
        'create',
        'override',
        'skip',
        'pause',
        'resume',
        'replace',
        'stop',
      ]);
      expect(submissions[7]).toMatchObject({ revision: 2, series_id: seriesId });
      expect(new Set(submissions.slice(1).map((x) => x.idempotency_key)).size).toBe(7);
      expect(container.textContent).toContain('已停止');
      expect([...container.querySelectorAll('button')].some((b) => b.textContent === '恢复')).toBe(
        false,
      );
    },
  );
});

test('resolves ambiguous DST candidates on override/blocked sequence and keeps accepted rule on 409 conflict', async () => {
  let calls = 0;
  const commands: RecurringCommand[] = [];
  await withTestDom(
    {
      fetch: async (input, init) => {
        if (String(input) === '/api/v1/me') return me();
        if (init?.method !== 'POST') return ok({ items: [sample] });
        commands.push(JSON.parse(String(init.body)));
        return ++calls === 1
          ? errorEnvelope(422, 'AMBIGUOUS_LOCAL_TIME', '请选择第一次或第二次。', {
              details: { wall_time: '2027-11-07T01:30:00', candidates },
            })
          : errorEnvelope(409, 'STATE_CONFLICT', '请重新读取记录。');
      },
    },
    async ({ dom, page }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      await clickButtonByText(container, '改期一次');
      const field = [...container.querySelectorAll('label')]
        .find((x) => x.textContent === '改至时间')
        ?.querySelector('input') as unknown as HTMLInputElement;
      await setControlValue(page, field, '2027-11-07T01:30:00');
      await clickButtonByText(container, '确认改期');
      expect(container.textContent).toContain(candidates[0].fire_at_utc);
      expect(container.textContent).toContain(candidates[1].fire_at_utc);
      await clickButtonByText(container, '选择第二次');
      await clickButtonByText(container, '确认改期');
      expect(commands[1]).toMatchObject({ action: 'override', fold: 'second' });
      expect(commands[1]?.idempotency_key).not.toBe(commands[0]?.idempotency_key);
      expect(container.querySelector('time')?.textContent).toBe('2027-01-04 09:00');
    },
  );

  const blockedWall = '2027-11-07T01:30:00';
  let blocked: RecurringReminder = {
    ...sample,
    state: 'schedule_error',
    current: null,
    rule: { ...sample.rule, frequency: 'daily', weekdays: undefined, time: '01:30' },
    error: {
      code: 'AMBIGUOUS_LOCAL_TIME',
      details: { wall_time: blockedWall, candidates: [...candidates] },
    },
  };
  let resolvedCmd: RecurringCommand | undefined;
  await withTestDom(
    {
      fetch: async (input, init) => {
        if (String(input) === '/api/v1/me') return me();
        if (init?.method !== 'POST') return ok({ items: [blocked] });
        resolvedCmd = JSON.parse(String(init.body)) as RecurringCommand;
        blocked = {
          ...blocked,
          state: 'active',
          error: null,
          current: {
            ...sample.current!,
            original_slot_wall_time: blockedWall,
            wall_time: blockedWall,
            fire_at_utc: '2027-11-07T06:30:00Z',
            fold: 1,
          },
        };
        return ok(blocked);
      },
    },
    async ({ dom }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      expect([
        container.querySelector('time'),
        container.textContent?.includes('需要处理'),
      ]).toEqual([null, true]);
      await clickButtonByText(container, '改期一次');
      await clickButtonByText(container, '选择第二次');
      await clickButtonByText(container, '取消');
      expect(resolvedCmd).toBeUndefined();
      await clickButtonByText(container, '改期一次');
      await clickButtonByText(container, '选择第二次');
      await clickButtonByText(container, '确认改期');
      expect(resolvedCmd).toMatchObject({
        action: 'override',
        original_slot_wall_time: blockedWall,
        wall_time: blockedWall,
        fold: 'second',
      });
      expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
        '2027-11-07T06:30:00Z',
      );
    },
  );
});
