import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getStandingRuns,
  type StandingRun,
  type StandingTask,
} from '../src/features/standing-tasks/model/standing-task';
import { formatLocalTime } from '../src/shared/format/local-time';
import { StandingRunRow } from '../src/features/standing-tasks/view/standing-run-row';
import { ReplyStandingTaskAction } from '../src/features/standing-tasks/view/standing-task-editor-loader';
import { StandingSchedule } from '../src/features/standing-tasks/view/standing-task-presentation';

const base = '/api/v1/standing-tasks';
const owner = '11111111-1111-4111-8111-111111111111';
const reference = { conversationId: 'conversation-1', messageId: 'reply-1' };
const destination = {
  provider_id: 'provider-1',
  model_id: 'review-model',
  version_id: 'version-1',
};
const doc = { kind: 'document', id: 'doc-1' } as const;
const schedule = {
  fireAt: '2026-11-01T06:30:00Z',
  display: '服务端冻结标记：第二次当地 01:30（UTC-05:00）',
};
const task: StandingTask = {
  id: 'standing-1',
  revision: 1,
  botName: '核对 Bot',
  status: 'active',
  next: schedule,
  scheduleError: null,
  botId: 'bot-1',
  title: '项目巡检',
  scope: '项目清单',
  output: '核对日期变化',
  sources: [doc],
  cadence: { frequency: 'daily', time: '01:30' },
  timezone: 'America/New_York',
  fold: 'second',
  delivery: 'conversation',
  deliverOnlyOnChange: true,
  destination,
};
const optionPayload = {
  timezone: 'America/New_York',
  timezones: ['America/New_York'],
  destination: { ...destination, providerName: '示例提供方' },
  wechatAvailable: false,
  bots: [{ id: 'bot-1', name: '核对 Bot' }],
  sources: [{ ...doc, label: '项目清单' }],
};
const ok = (data: unknown) =>
  Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'read' });
const foldCandidates = [
  {
    fold_choice: 'first',
    offset_seconds: -14400,
    fire_at_utc: '2026-11-01T05:30:00Z',
    display: '服务端冻结的候选甲（UTC-04:00）',
  },
  {
    fold_choice: 'second',
    offset_seconds: -18000,
    fire_at_utc: '2026-11-01T06:30:00Z',
    display: '服务端冻结的候选乙（UTC-05:00）',
  },
];

test('shows the server-frozen schedule verbatim instead of recalculating a local time', () => {
  const markup = renderToStaticMarkup(createElement(StandingSchedule, { task }));
  const page = new Window();
  try {
    page.document.body.innerHTML = markup;
    expect(page.document.querySelector('time')?.textContent).toBe(schedule.display);
    expect(page.document.querySelector('time')?.getAttribute('datetime')).toBe(schedule.fireAt);
  } finally {
    void page.happyDOM.close();
  }
});

test('renders frozen slot text, local run time and public explanations from the runs API', async () => {
  const run: StandingRun = {
    id: 'run-1',
    trigger: 'scheduled',
    slotAt: schedule.fireAt,
    slotDisplay: schedule.display,
    startedAt: '2026-11-01T06:31:00Z',
    recordedAt: '2026-11-01T06:38:00Z',
    status: 'draft',
    reason: null,
    draftAvailable: true,
    delivery: {
      channel: 'wechat',
      status: 'skipped',
      reason: 'wechat_binding_changed',
      dueAt: '2026-11-01T06:38:00Z',
      permittedAt: null,
      recordedAt: '2026-11-01T06:40:00Z',
    },
  };
  const fetchOriginal = globalThis.fetch;
  const page = new Window();
  try {
    globalThis.fetch = (async () =>
      ok({
        items: [
          run,
          { ...run, id: 'run-2', status: 'blocked', reason: 'authority_changed', delivery: null },
          { ...run, id: 'run-3', delivery: { ...run.delivery, status: 'accepted', reason: null } },
          {
            ...run,
            id: 'run-4',
            delivery: { ...run.delivery, status: 'unknown', reason: 'future_private_code' },
          },
        ],
      })) as unknown as typeof fetch;
    const rows = await getStandingRuns(task.id);
    page.document.body.innerHTML = renderToStaticMarkup(
      createElement(
        'ul',
        null,
        rows.map((item) =>
          createElement(StandingRunRow, {
            key: item.id,
            taskId: task.id,
            run: item,
            selected: item.id === run.id,
          }),
        ),
      ),
    );
    const selected = page.document.querySelector('li[aria-current=true]');
    const [slot, started, recorded, due, deliveryRecorded] =
      selected?.querySelectorAll('time') ?? [];
    expect(slot?.textContent).toBe(schedule.display);
    expect(slot?.dateTime).toBe(schedule.fireAt);
    expect(started?.textContent).toBe(formatLocalTime(run.startedAt)!);
    expect(started?.dateTime).toBe(run.startedAt);
    expect(recorded?.dateTime).toBe(run.recordedAt);
    expect(due?.dateTime).toBe(run.delivery!.dueAt);
    expect(deliveryRecorded?.dateTime).toBe(run.delivery!.recordedAt);
    expect(selected?.textContent).toContain('微信绑定已变更');
    expect(page.document.body.textContent).toContain('来源或模型的授权已变更');
    expect(page.document.body.textContent).toContain('微信已受理（未确认手机实收）');
    expect(page.document.body.textContent).toContain('投递结果未知（不会自动重发）');
    expect(page.document.body.textContent).not.toContain(run.startedAt);
    expect(page.document.body.textContent).not.toMatch(
      /wechat_binding_changed|authority_changed|future_private_code/,
    );
  } finally {
    globalThis.fetch = fetchOriginal;
    await page.happyDOM.close();
  }
});

test('reply prefill is editable, review is read-only, and retry keeps only the unchanged confirmation id', async () => {
  const page = new Window({ url: 'http://standing.test/conversations' });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const submissions: Array<Record<string, unknown>> = [];
  const prefillRequests: unknown[] = [];
  let prefills = 0;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), page.location.href).pathname;
    if (path === '/api/v1/me')
      return ok({
        user: { id: owner, display_name: '本人' },
        csrf_token: 'csrf',
        confirmed_timezone: null,
      });
    if (path === `${base}/options`) return ok(optionPayload);
    if (path === `${base}/prefill`) {
      expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
      prefillRequests.push(JSON.parse(String(init?.body)));
      if (++prefills === 1) throw new TypeError('network failed');
      return ok({ botId: 'bot-1', scope: '项目清单', output: '核对日期变化', sources: [doc] });
    }
    if (path === base && init?.method === 'POST') {
      submissions.push(JSON.parse(String(init.body)));
      if (submissions.length === 1) throw new TypeError('response lost');
      if (submissions.length === 2)
        return Response.json(
          {
            code: 400005,
            data: null,
            msg: '时刻重复',
            request_id: 'fold',
            error: {
              code: 'AMBIGUOUS_LOCAL_TIME',
              message: '请选择第一次或第二次。',
              request_id: 'fold',
              details: { candidates: foldCandidates },
            },
          },
          { status: 400 },
        );
      return ok(task);
    }
    throw new Error(`unexpected request ${path}`);
  }) as typeof fetch;
  const globals = {
    window: page,
    document: page.document,
    navigator: page.navigator,
    Node: page.Node,
    Element: page.Element,
    HTMLElement: page.HTMLElement,
    HTMLButtonElement: page.HTMLButtonElement,
    getComputedStyle: page.getComputedStyle.bind(page),
    ResizeObserver: page.ResizeObserver,
    requestAnimationFrame: page.requestAnimationFrame.bind(page),
    cancelAnimationFrame: page.cancelAnimationFrame.bind(page),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: fetcher,
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  // React detects input-event support at import time, after the test DOM is installed.
  const { createRoot } = await import('react-dom/client');
  const container = page.document.createElement('main');
  page.document.body.append(container);
  const root = createRoot(container as unknown as Element);
  async function click(name: string) {
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.textContent === name,
    );
    if (!button) throw new Error(`missing ${name}`);
    await act(async () => button.click());
  }
  function field(name: string) {
    const label = [...container.querySelectorAll('label')].find(
      (item) => item.textContent === name,
    );
    if (!label?.htmlFor) throw new Error(`missing field ${name}`);
    return page.document.getElementById(label.htmlFor);
  }
  async function fill(name: string, value: string) {
    const input = field(name);
    if (!(input instanceof page.HTMLInputElement) && !(input instanceof page.HTMLTextAreaElement))
      throw new Error(`unsupported field ${name}`);
    const prototype =
      input instanceof page.HTMLInputElement
        ? page.HTMLInputElement.prototype
        : page.HTMLTextAreaElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new page.Event('input', { bubbles: true }));
    });
  }
  try {
    await act(async () => root.render(createElement(ReplyStandingTaskAction, reference)));
    await click('按这个节奏定期办');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('请重试');
    await click('重试读取');
    expect(prefillRequests).toEqual([reference, reference]);
    expect((field('适用范围') as unknown as HTMLTextAreaElement).value).toBe('项目清单');
    expect((field('期望产出') as unknown as HTMLTextAreaElement).value).toBe('核对日期变化');
    expect(field('确认时区')?.textContent).toContain('America/New_York');
    await fill('常事名称', '项目巡检');
    await fill('期望产出', '仅列出日期变化');
    await fill('当地时刻（24 小时）', '01:30');
    await click('审阅委托');
    expect(container.textContent).toContain('仅列出日期变化');
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.textContent).toContain('review-model · 示例提供方');
    const ids = container.querySelector('details');
    expect(ids?.open).toBe(false);
    expect(ids?.textContent).toContain(destination.provider_id);
    expect(ids?.textContent).toContain(destination.version_id);
    expect(submissions).toHaveLength(0);
    await click('确认启用常事');
    expect(container.querySelector('[role=alert]')?.textContent).toContain('请重试');
    await click('确认启用常事');
    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toEqual(submissions[1]);
    expect(submissions[1]).toMatchObject({ output: '仅列出日期变化' });
    expect(submissions[1]?.destination).toEqual(destination);
    expect(container.textContent).toContain(foldCandidates[0]?.display as string);
    expect(container.textContent).toContain(foldCandidates[1]?.display as string);
    await click('返回调整节律');
    const radio = container.querySelectorAll('[role=radio]')[1];
    if (!(radio instanceof page.HTMLElement)) throw new Error('missing fold choice');
    await act(async () => radio.click());
    await click('审阅委托');
    expect(container.querySelector('[role=alert]')).toBeNull();
    await click('确认启用常事');
    expect(submissions[2]?.requestId).not.toBe(submissions[1]?.requestId);
    expect(submissions[2]?.fold).toBe('second');
    expect(container.querySelector('a')?.getAttribute('href')).toBe(
      '/tasks?tab=standing&taskId=standing-1',
    );
  } finally {
    await act(async () => root.unmount());
    await page.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
