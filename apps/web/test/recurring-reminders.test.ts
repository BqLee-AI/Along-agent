import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import type { RecurringCommand, RecurringReminder } from '@along/contracts';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const base = '/api/v1/recurring-reminders';
const seriesId = '11111111-1111-4111-8111-111111111111';
const taskId = '22222222-2222-4222-8222-222222222222';
const sample: RecurringReminder = {
  series_id: seriesId,
  revision: 1,
  note: '核对账单',
  rule: {
    start_local_date: '2027-01-04',
    time: '09:00',
    timezone_id: 'America/New_York',
    frequency: 'weekly',
    weekdays: [1, 2, 3, 4, 5],
    fold: 'ask',
  },
  state: 'active',
  error: null,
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
  exceptions: [],
};
const ok = (items: unknown) => okEnvelope(items, { requestId: 'read' });

test('recurring list shows frozen wall time, state, timezone and instance link even when UTC changes', async () => {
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
      expect(time()?.textContent).toBe('2027-01-04 09:00');
      expect(time()?.getAttribute('datetime')).toBe(fire);
      expect(container.textContent).toContain('America/New_York');
      expect(container.querySelector(`a[href="/tasks/${taskId}"]`)).not.toBeNull();
      fire = '2027-01-05T03:50:00Z';
      await clickButtonByText(container, '刷新');
      expect(time()?.textContent).toBe('2027-01-04 09:00');
      expect(time()?.getAttribute('datetime')).toBe(fire);
    },
  );
});

test('explicit management commands preserve original slot, revision and idempotency across response loss', async () => {
  let series: RecurringReminder | null = null;
  const submissions: RecurringCommand[] = [];
  await withTestDom(
    {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path === '/api/v1/me')
          return meEnvelope({
            id: seriesId,
            displayName: '本人',
            csrfToken: 'csrf',
            requestId: 'me',
          });
        if (path !== base) throw new Error(`unexpected ${path}`);
        if (init?.method !== 'POST') return ok({ items: series ? [series] : [] });
        expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf');
        const command = JSON.parse(String(init.body)) as RecurringCommand;
        submissions.push(command);
        if (submissions.length === 1) throw new TypeError('response lost');
        if (command.action === 'create') series = sample;
        if (!series) throw new Error('missing series');
        if (command.action === 'override')
          series = {
            ...series,
            exceptions: [
              {
                kind: 'override',
                original_slot_wall_time: command.original_slot_wall_time,
                wall_time: command.wall_time ?? null,
              },
            ],
          };
        if (command.action === 'skip')
          series = {
            ...series,
            exceptions: [
              {
                kind: 'skip',
                original_slot_wall_time: command.original_slot_wall_time,
                wall_time: null,
              },
            ],
          };
        if (command.action === 'pause') series = { ...series, state: 'paused', current: null };
        if (command.action === 'resume')
          series = { ...series, state: 'active', current: sample.current };
        if (command.action === 'replace')
          series = {
            ...series,
            revision: 2,
            note: command.note,
            rule: command.rule,
            exceptions: [],
          };
        if (command.action === 'stop') series = { ...series, state: 'stopped', current: null };
        return ok(series);
      },
    },
    async ({ dom, page }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      const click = (name: string) => clickButtonByText(container, name);
      async function fill(name: string, value: string) {
        const label = [...container.querySelectorAll('label')].find(
          (item) => item.firstChild?.textContent === name,
        );
        const input = label?.querySelector('input,select,textarea');
        if (!input) throw new Error(`missing field ${name}`);
        await setControlValue(page, input as unknown as HTMLInputElement, value);
      }
      async function selectOption(labelId: string, optionLabel: string) {
        const flush = async () => {
          for (let i = 0; i < 4; i++) {
            await act(async () => {
              await Promise.resolve();
              await new Promise((r) => setTimeout(r, 10));
            });
          }
        };
        const trigger = container.querySelector<HTMLElement>(
          `button[aria-labelledby="${labelId}"]`,
        );
        if (!trigger) throw new Error(`missing select ${labelId}`);
        await act(async () => {
          trigger.click();
        });
        await flush();
        const option = [...page.document.querySelectorAll('[role="option"]')].find((el) =>
          el.textContent?.includes(optionLabel),
        ) as unknown as HTMLElement | undefined;
        if (!option) throw new Error(`missing option ${optionLabel}`);
        await act(async () => {
          option.click();
        });
        await flush();
      }
      await click('新建重复提醒');
      await fill('提醒内容', sample.note);
      await fill('开始日期', '2027-01-04');
      await fill('提醒时间', '09:00');
      await fill('时区', sample.rule.timezone_id);
      await selectOption('recurring-frequency-label', '每周');
      await click('工作日');
      await click('保存提醒');
      expect(submissions).toHaveLength(1);
      await click('保存提醒');
      expect(submissions[1]).toEqual(submissions[0]);
      expect(submissions[1]).toMatchObject({
        action: 'create',
        note: sample.note,
        rule: sample.rule,
      });
      await click('改期一次');
      await fill('原提醒时间', '2027-01-06T09:00:00');
      await fill('改至时间', '2027-01-08T10:00:00');
      await click('确认改期');
      expect(submissions[2]).toMatchObject({
        action: 'override',
        series_id: seriesId,
        revision: 1,
        original_slot_wall_time: '2027-01-06T09:00:00',
        wall_time: '2027-01-08T10:00:00',
      });
      await click('跳过下次');
      await click('确认跳过');
      expect(submissions[3]).toMatchObject({
        action: 'skip',
        series_id: seriesId,
        revision: 1,
        original_slot_wall_time: sample.current!.original_slot_wall_time,
      });
      await click('暂停');
      await click('确认暂停');
      await click('恢复');
      await click('确认恢复');
      await click('编辑');
      expect(container.textContent).toContain('失效');
      expect(container.textContent).toContain('2027-01-04 09:00');
      await fill('提醒内容', '核对新账单');
      await click('保存修改');
      await click('停止');
      expect(submissions).toHaveLength(7);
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
      expect(
        [...container.querySelectorAll('button')].some((button) => button.textContent === '恢复'),
      ).toBe(false);
    },
  );
});

test('ambiguous time retains actual two candidates and retry uses explicit choice; conflict does not replace accepted rule', async () => {
  let calls = 0;
  const commands: RecurringCommand[] = [];
  const candidates = [
    { fold_choice: 'first', offset_seconds: -14400, fire_at_utc: '2027-11-07T05:30:00Z' },
    { fold_choice: 'second', offset_seconds: -18000, fire_at_utc: '2027-11-07T06:30:00Z' },
  ];
  await withTestDom(
    {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/v1/me')
          return meEnvelope({
            id: seriesId,
            displayName: '本人',
            csrfToken: 'csrf',
            requestId: 'me',
          });
        if (init?.method !== 'POST') return ok({ items: [sample] });
        commands.push(JSON.parse(String(init.body)));
        if (++calls === 1)
          return errorEnvelope(422, 'AMBIGUOUS_LOCAL_TIME', '请选择第一次或第二次。', {
            requestId: 'ambiguous',
            details: { wall_time: '2027-11-07T01:30:00', candidates },
          });
        return errorEnvelope(409, 'STATE_CONFLICT', '请重新读取记录。', { requestId: 'conflict' });
      },
    },
    async ({ dom, page }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      const click = (label: string) => clickButtonByText(container, label);
      await click('改期一次');
      const field = [...container.querySelectorAll('label')]
        .find((x) => x.textContent === '改至时间')
        ?.querySelector('input');
      if (!field) throw new Error('missing wall time');
      await setControlValue(page, field as unknown as HTMLInputElement, '2027-11-07T01:30:00');
      await click('确认改期');
      expect(container.textContent).toContain(candidates[0]!.fire_at_utc);
      expect(container.textContent).toContain(candidates[1]!.fire_at_utc);
      await click('选择第二次');
      await click('确认改期');
      expect(commands[1]).toMatchObject({ action: 'override', fold: 'second' });
      expect(commands[1]?.idempotency_key).not.toBe(commands[0]?.idempotency_key);
      expect(container.textContent).toContain('请重新读取记录。');
      expect(container.querySelector('time')?.textContent).toBe('2027-01-04 09:00');
    },
  );
});

test('a blocked sequence exposes actual candidates without a current instance and can resolve the single slot', async () => {
  const blockedWall = '2027-11-07T01:30:00';
  const blocked: RecurringReminder = {
    ...sample,
    state: 'schedule_error',
    current: null,
    rule: { ...sample.rule, frequency: 'daily', weekdays: undefined, time: '01:30' },
    error: {
      code: 'AMBIGUOUS_LOCAL_TIME',
      details: {
        wall_time: blockedWall,
        candidates: [
          { fold_choice: 'first', offset_seconds: -14400, fire_at_utc: '2027-11-07T05:30:00Z' },
          { fold_choice: 'second', offset_seconds: -18000, fire_at_utc: '2027-11-07T06:30:00Z' },
        ],
      },
    },
  };
  let series = blocked;
  let command: RecurringCommand | undefined;
  await withTestDom(
    {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/v1/me')
          return meEnvelope({
            id: seriesId,
            displayName: '本人',
            csrfToken: 'csrf',
            requestId: 'me',
          });
        if (init?.method !== 'POST') return ok({ items: [series] });
        command = JSON.parse(String(init.body)) as RecurringCommand;
        series = {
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
        return ok(series);
      },
    },
    async ({ dom }) => {
      const { RecurringScreen } = await import('../src/features/reminders/view/recurring-screen');
      const { container } = await dom.mount(createElement(RecurringScreen));
      expect(command).toBeUndefined();
      expect(container.textContent).toContain('需要处理');
      expect(container.textContent).toContain('2027-11-07 01:30');
      expect(container.querySelector('time')).toBeNull();
      await clickButtonByText(container, '改期一次');
      await clickButtonByText(container, '选择第二次');
      await clickButtonByText(container, '取消');
      expect(command).toBeUndefined();
      await clickButtonByText(container, '改期一次');
      await clickButtonByText(container, '选择第二次');
      await clickButtonByText(container, '确认改期');
      expect(command).toMatchObject({
        action: 'override',
        series_id: seriesId,
        revision: 1,
        original_slot_wall_time: blockedWall,
        wall_time: blockedWall,
        fold: 'second',
      });
      expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
        '2027-11-07T06:30:00Z',
      );
      expect(container.textContent).not.toContain('需要处理');
    },
  );
});
