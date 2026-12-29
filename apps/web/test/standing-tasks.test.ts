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
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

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

test('renders frozen schedule verbatim and maps standing run reasons without leaking private codes (D2/D10)', async () => {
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
  const origFetch = globalThis.fetch;
  const page = new Window();
  try {
    page.document.body.innerHTML = renderToStaticMarkup(createElement(StandingSchedule, { task }));
    expect([
      page.document.querySelector('time')?.textContent,
      page.document.querySelector('time')?.getAttribute('datetime'),
    ]).toEqual([schedule.display, schedule.fireAt]);

    globalThis.fetch = (async () =>
      okEnvelope({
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
    const [slot, started] = selected?.querySelectorAll('time') ?? [];
    expect([slot?.textContent, slot?.dateTime, started?.textContent]).toEqual([
      schedule.display,
      schedule.fireAt,
      formatLocalTime(run.startedAt)!,
    ]);
    expect(selected?.textContent).toContain('微信绑定已变更');
    expect(page.document.body.textContent).toContain('来源或模型的授权已变更');
    expect(page.document.body.textContent).toContain('微信已受理（未确认手机实收）');
    expect(page.document.body.textContent).toContain('投递结果未知（不会自动重发）');
    expect(page.document.body.textContent).not.toMatch(
      /wechat_binding_changed|authority_changed|future_private_code/,
    );
  } finally {
    globalThis.fetch = origFetch;
    await page.happyDOM.close();
  }
});

test('reply prefill is editable, review is read-only, and retry preserves unchanged requestId while fold change rotates it', async () => {
  const submissions: Array<Record<string, unknown>> = [];
  let prefills = 0;
  await withTestDom(
    {
      url: 'http://standing.test/conversations',
      fetch: async (input, init) => {
        const path = new URL(String(input), window.location.href).pathname;
        if (path === '/api/v1/me') return meEnvelope({ id: owner, csrfToken: 'csrf' });
        if (path === `${base}/options`) {
          return okEnvelope({
            timezone: 'America/New_York',
            timezones: ['America/New_York'],
            destination: { ...destination, providerName: '示例提供方' },
            wechatAvailable: false,
            bots: [{ id: 'bot-1', name: '核对 Bot' }],
            sources: [{ ...doc, label: '项目清单' }],
          });
        }
        if (path === `${base}/prefill`) {
          expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
          if (++prefills === 1) throw new TypeError('network failed');
          return okEnvelope({
            botId: 'bot-1',
            scope: '项目清单',
            output: '核对日期变化',
            sources: [doc],
          });
        }
        if (path === base && init?.method === 'POST') {
          submissions.push(JSON.parse(String(init.body)));
          if (submissions.length === 1) throw new TypeError('response lost');
          if (submissions.length === 2)
            return errorEnvelope(400, 'AMBIGUOUS_LOCAL_TIME', '请选择第一次或第二次。', {
              businessCode: 400005,
              details: { candidates: foldCandidates },
            });
          return okEnvelope(task);
        }
        throw new Error(`unexpected ${path}`);
      },
    },
    async ({ page, dom }) => {
      const { container } = await dom.mount(createElement(ReplyStandingTaskAction, reference));
      const click = (name: string) => clickButtonByText(container, name);
      const fill = async (name: string, value: string) => {
        const label = [...container.querySelectorAll('label')].find((x) => x.textContent === name);
        await setControlValue(
          page,
          page.document.getElementById(label!.htmlFor) as unknown as HTMLInputElement,
          value,
        );
      };

      await click('按这个节奏定期办');
      expect(container.querySelector('[role=alert]')?.textContent).toContain('请重试');
      await click('重试读取');
      await fill('常事名称', '项目巡检');
      await fill('期望产出', '仅列出日期变化');
      await fill('当地时刻（24 小时）', '01:30');
      await click('审阅委托');
      expect([
        container.querySelector('textarea'),
        container.querySelector('details')?.open,
      ]).toEqual([null, false]);
      expect(container.textContent).toContain('review-model · 示例提供方');

      await click('确认启用常事');
      await click('确认启用常事');
      expect(submissions[0]).toEqual(submissions[1]);
      expect(container.textContent).toContain(foldCandidates[0]!.display);
      expect(container.textContent).toContain(foldCandidates[1]!.display);

      await click('返回调整节律');
      await act(async () => (container.querySelectorAll('[role=radio]')[1] as HTMLElement).click());
      await click('审阅委托');
      await click('确认启用常事');
      expect(submissions[2]?.requestId).not.toBe(submissions[1]?.requestId);
      expect(submissions[2]?.fold).toBe('second');
      expect(container.querySelector('a')?.getAttribute('href')).toBe(
        '/tasks?tab=standing&taskId=standing-1',
      );
    },
  );
});
