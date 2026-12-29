import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ObservedTaskUpdate } from '../src/features/reminders/view/reminder-detail-dialog';
import {
  cancellationAllowed,
  cancelReceipt,
  checked,
  readNextPage,
  readReminder,
  TaskEventsPageSchema,
  TaskListPageSchema,
  taskEventsRequest,
  taskFilter,
  taskListRequest,
} from '../src/features/reminders/model/data';
import type { PageSnapshot } from '../src/features/reminders/model/data';
import { TaskDetailSchema } from '../src/features/reminders/model/types';
import type { TaskEventItem, TaskListItem } from '../src/features/reminders/model/types';
import { createBrowserApi } from '../src/shared/http/eden';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';
import { clickButtonByText, withTestDom } from './helpers/dom';

const taskId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const frozenLocal = '2026-11-01 01:30:00.123456';
const frozenUtc = '2026-11-01T05:30:00.123456Z';
const taskCursor = 'task+cursor/with=&opaque?';
const eventCursor = 'event+cursor/with=&opaque?';

const tasks: TaskListItem[] = Array.from({ length: 51 }, (_, i) => ({
  task_id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  state: 'scheduled',
  fire_at_utc: frozenUtc,
  fire_at_local: frozenLocal,
  timezone_id: 'America/New_York',
  source_approval_id: null,
  source_invocation_id: null,
  schedule_receipt: i === 0 ? 'receipt/raw' : null,
}));
const events: TaskEventItem[] = Array.from({ length: 51 }, (_, i) => ({
  event_id: `00000000-0000-4000-9000-${String(i + 1).padStart(12, '0')}`,
  type: 'scheduled',
  recorded_at_utc: frozenUtc,
  state_version: i + 1,
  evidence_ref: i === 0 ? '  original evidence\nline two  ' : '',
}));

const mockClient = (handler: (url: URL, method: string) => Response) =>
  createBrowserApi((input, init) =>
    Promise.resolve(
      handler(new URL(String(input), 'http://reminders.test'), init?.method ?? 'GET'),
    ),
  );

it('preserves elapsed time_basis, recurring links, and rejects unknown elapsed revisions', async () => {
  const time_basis = {
    kind: 'elapsed' as const,
    anchor_utc: '2026-11-01T05:00:00Z',
    duration_seconds: 1800,
    source_message_id: taskId,
    revision: 'elapsed/1' as const,
  };
  const item = { ...tasks[0]!, time_basis, display_version: 'elapsed/1' as const };
  expect(
    TaskListPageSchema.parse({ items: [item], next_cursor: null }).items[0]?.time_basis,
  ).toEqual(time_basis);
  expect(
    TaskListPageSchema.parse({ items: [tasks[0]], next_cursor: null }).items[0]?.time_basis,
  ).toBeUndefined();

  const detail = {
    ...item,
    kind: 'reminder',
    state_version: 1,
    recreated_from: null,
    created_at: frozenUtc,
    notifications: [],
    series_id: otherId,
    series_revision: 2,
    series_slot_key: '2:2026-11-01T01:30:00:1',
  };
  const parsed = TaskDetailSchema.parse(detail);
  expect(parsed).toEqual(detail);
  await withTestDom({}, async () => {
    // Load the shared UI package with DOM globals, as required by its dialog portals.
    const { TaskSummary } = await import('../src/features/reminders/view/task-content');
    expect(renderToStaticMarkup(createElement(TaskSummary, { task: parsed }))).toContain(
      'href="/tasks?tab=recurring"',
    );
  });
  expect(
    TaskDetailSchema.safeParse({ ...detail, time_basis: { ...time_basis, revision: 'elapsed/2' } })
      .success,
  ).toBe(false);
});

describe('bounded reminder GET consumers', () => {
  it('paginates tasks to 51, retains accepted rows and cursor on 503 retry, and freezes fields', async () => {
    const seen: Array<[string | null, string | null, string]> = [];
    let failedOnce = false;
    const api = mockClient((url, method) => {
      const cursor = url.searchParams.get('cursor');
      seen.push([cursor, url.searchParams.get('limit'), method]);
      if (cursor === taskCursor && !failedOnce) {
        failedOnce = true;
        return errorEnvelope(503, 'NOT_READY', 'Read unavailable', { requestId: 'rem-fail' });
      }
      const tail = cursor === taskCursor;
      return okEnvelope({
        items: tail ? tasks.slice(50) : tasks.slice(0, 50),
        next_cursor: tail ? null : taskCursor,
      });
    });

    const path = taskListRequest('all', api);
    const first = await readNextPage<TaskListItem>(
      path,
      { page: null, error: null },
      TaskListPageSchema,
      (x) => x.task_id,
    );
    expect([first.page?.items.length, first.page?.items[0]?.fire_at_local]).toEqual([
      50,
      frozenLocal,
    ]);
    const failed = await readNextPage(path, first, TaskListPageSchema, (x) => x.task_id);
    expect(failed.page).toBe(first.page);
    expect(failed.error).toMatchObject({ status: 503, code: 'NOT_READY', requestId: 'rem-fail' });
    const last = await readNextPage(path, failed, TaskListPageSchema, (x) => x.task_id);
    expect([last.page?.items.length, last.page?.next_cursor]).toEqual([51, null]);
    expect(await readNextPage(path, last, TaskListPageSchema, (x) => x.task_id)).toBe(last);
    expect(seen).toEqual([
      [null, '50', 'GET'],
      [taskCursor, '50', 'GET'],
      [taskCursor, '50', 'GET'],
    ]);
  });

  it('retries events cursor after 403, deduplicates overlap, and preserves malformed/401/404 errors', async () => {
    let failedOnce = false;
    const cursors: Array<string | null> = [];
    const api = mockClient((url) => {
      const cursor = url.searchParams.get('cursor');
      cursors.push(cursor);
      if (cursor === eventCursor && !failedOnce) {
        failedOnce = true;
        return errorEnvelope(403, 'FORBIDDEN');
      }
      const tail = cursor === eventCursor;
      return okEnvelope({
        items: tail ? [events[49], events[50]] : events.slice(0, 50),
        next_cursor: tail ? null : eventCursor,
      });
    });

    const path = taskEventsRequest(taskId, api);
    const first = await readNextPage<TaskEventItem>(
      path,
      { page: null, error: null },
      TaskEventsPageSchema,
      (x) => x.event_id,
    );
    const failed = await readNextPage(path, first, TaskEventsPageSchema, (x) => x.event_id);
    expect(failed.error).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    const last = await readNextPage(path, failed, TaskEventsPageSchema, (x) => x.event_id);
    expect(last.page?.items.map((x) => x.event_id)).toEqual(events.map((x) => x.event_id));
    expect(last.page?.items[0]?.evidence_ref).toBe('  original evidence\nline two  ');
    expect(cursors).toEqual([null, eventCursor, eventCursor]);

    const current: PageSnapshot<TaskEventItem> = {
      page: { items: [events[0]!], next_cursor: eventCursor },
      error: null,
    };
    const invalid = await readNextPage(
      taskEventsRequest(
        taskId,
        mockClient(() => okEnvelope({ items: [{ state_version: 'bad' }], next_cursor: null })),
      ),
      current,
      TaskEventsPageSchema,
      (x) => x.event_id,
    );
    expect([invalid.page === current.page, invalid.error?.code]).toEqual([
      true,
      'INVALID_RESPONSE',
    ]);
    expect(
      await readReminder(
        () => mockClient(() => errorEnvelope(401, 'UNAUTHORIZED')).api.v1.tasks.get(),
        TaskListPageSchema,
      ),
    ).toMatchObject({ ok: false, status: 401, code: 'UNAUTHORIZED' });
    expect(
      await readReminder(
        () => mockClient(() => errorEnvelope(404, 'NOT_FOUND')).api.v1.tasks.get(),
        TaskListPageSchema,
      ),
    ).toMatchObject({ ok: false, status: 404, code: 'NOT_FOUND' });
  });
});

it('enforces cancellation receipt ownership, cancellable states, finite filters, and frozen fields', () => {
  expect(
    cancelReceipt({ task_id: taskId, state: 'cancel_pending', duplicate: false }, taskId)?.state,
  ).toBe('cancel_pending');
  expect(
    cancelReceipt({ task_id: taskId, state: 'cancelled', duplicate: true }, taskId)?.state,
  ).toBe('cancelled');
  expect(
    cancelReceipt({ task_id: otherId, state: 'cancelled', duplicate: false }, taskId),
  ).toBeNull();
  expect(
    cancelReceipt({ task_id: taskId, state: 'scheduled', duplicate: false }, taskId),
  ).toBeNull();
  for (const s of ['saved', 'pending_schedule', 'scheduled'])
    expect(cancellationAllowed(s)).toBe(true);
  for (const s of ['fired', 'missed', 'cancel_pending', 'cancelled', 'unknown'])
    expect(cancellationAllowed(s)).toBe(false);
  expect([taskFilter('scheduled'), taskFilter(['scheduled']), taskFilter('unknown')]).toEqual([
    'scheduled',
    'all',
    'all',
  ]);
  const list = checked(
    { ok: true, data: { items: [tasks[0]], next_cursor: taskCursor } },
    TaskListPageSchema,
  );
  expect(list.ok && list.data.items[0]?.fire_at_local).toBe(frozenLocal);
  if (list.ok) expect(list.data.items[0]).not.toHaveProperty('title');
});

it('keeps an unverified cancellation through refresh failure and rejects a late pre-cancel read', async () => {
  const task = {
    ...tasks[0]!,
    task_id: taskId,
    kind: 'reminder',
    state_version: 7,
    recreated_from: null,
    created_at: frozenUtc,
    notifications: [],
  };
  const delayed = Promise.withResolvers<Response>();
  const switched = Promise.withResolvers<Response>();
  const observed: ObservedTaskUpdate[] = [];
  const keys: string[] = [];
  let nextRead: 'fail' | 'delay' | 'switch' | undefined;
  await withTestDom(
    {
      fetch: (input, init) => {
        const pathname = new URL(String(input), 'http://web.test').pathname;
        if (pathname === '/api/v1/me') return meEnvelope();
        if (pathname.endsWith('/events')) return okEnvelope({ items: [], next_cursor: null });
        if (pathname === `/api/v1/tasks/${taskId}`) {
          const read = nextRead;
          nextRead = undefined;
          if (read === 'fail') return errorEnvelope(503, 'NOT_READY');
          if (read === 'delay') return delayed.promise;
          if (read === 'switch') return switched.promise;
          return okEnvelope(keys.length === 2 ? { ...task, state: 'cancel_pending' } : task);
        }
        if (pathname === `/api/v1/tasks/${otherId}`) {
          return okEnvelope({ ...task, task_id: otherId, state: 'fired' });
        }
        if (pathname !== `/api/v1/tasks/${taskId}/actions/cancel`) {
          throw new Error(`Unexpected reminder request: ${pathname}`);
        }
        keys.push(JSON.parse(String(init?.body)).idempotency_key);
        return okEnvelope(
          keys.length === 1
            ? { task_id: otherId, state: 'cancelled', duplicate: false }
            : { task_id: taskId, state: 'cancel_pending', duplicate: true },
        );
      },
    },
    async ({ dom }) => {
      // Dialog portals need the test DOM installed before loading the component.
      const { ReminderDetailDialog } =
        await import('../src/features/reminders/view/reminder-detail-dialog');
      const dialog = (target: string | null) =>
        createElement(ReminderDetailDialog, {
          taskId: target,
          returnTo: '/tasks',
          onClose: () => {},
          onTaskObserved: (update) => observed.push(update),
        });
      const { root } = await dom.mount(dialog(null));
      await act(async () => root.render(dialog(taskId)));
      const panel = document.querySelector('[data-testid="reminder-detail-dialog"]')!;
      const refresh = panel.querySelector<HTMLButtonElement>('[aria-label="刷新提醒详情与事件"]')!;
      const cancelButton = () =>
        [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent?.trim() === '取消这条提醒',
        )!;
      expect(panel.textContent).toContain('已确认排期');

      await clickButtonByText(panel, '取消这条提醒');
      await clickButtonByText(panel, '确认取消此提醒');
      expect(panel.textContent).toContain('取消结果待确认');
      expect(observed.at(-1)?.state).toBe('scheduled');

      nextRead = 'fail';
      await act(async () => refresh.click());
      expect(panel.textContent).toContain('重新读取提醒');
      expect(panel.textContent).toContain('取消结果待确认');
      expect(panel.textContent).toContain('已确认排期');
      expect(cancelButton().disabled).toBe(true);
      expect(keys).toHaveLength(1);

      await clickButtonByText(panel, '读取取消状态');
      nextRead = 'delay';
      await act(async () => refresh.click());
      await clickButtonByText(panel, '取消这条提醒');
      await clickButtonByText(panel, '确认取消此提醒');
      await act(async () => delayed.resolve(okEnvelope({ ...task, state_version: 6 })));

      expect(keys).toHaveLength(2);
      expect(keys[0]).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
      expect(keys[1]).toBe(keys[0]);
      expect(panel.textContent).toContain('已提交取消申请');
      expect(panel.textContent).not.toContain('已确认排期');
      expect(panel.textContent).not.toContain('提醒已取消');
      expect(observed.at(-1)).toEqual({ taskId, state: 'cancel_pending' });
      expect(
        [...panel.querySelectorAll('dt')].find(
          (term) => term.textContent?.trim() === 'state_version:',
        )?.nextElementSibling?.textContent,
      ).toBe('7');

      nextRead = 'switch';
      await act(async () => refresh.click());
      await act(async () => root.render(dialog(otherId)));
      await act(async () => switched.resolve(okEnvelope({ ...task, state: 'scheduled' })));
      expect(observed.at(-1)).toMatchObject({ taskId: otherId, state: 'fired' });
      expect(panel.textContent).toContain('已触发');

      await act(async () => root.render(dialog(null)));
      await act(async () => root.render(dialog(taskId)));
      expect(observed.at(-1)).toMatchObject({ taskId, state: 'cancel_pending' });
      expect(
        document.querySelector('[data-testid="reminder-detail-dialog"]')?.textContent,
      ).toContain('取消处理中');
      expect(keys).toHaveLength(2);
    },
  );
});
