import { expect, it } from 'bun:test';
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  browserStartUrl,
  summarizePendingBrowserRequest,
  type BrowserCommand,
  type BrowserTaskState,
} from '../src/features/conversations/model/browser-task';
import { BrowserTaskPanel } from '../src/features/conversations/view/browser-task-panel';
import { ConversationReplies } from '../src/features/conversations/view/conversation-messages';
import { withTestDom } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

const conversationId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const requestId = '33333333-3333-4333-8333-333333333333';
const checkpointId = '44444444-4444-4444-8444-444444444444';
const fileId = '55555555-5555-4555-8555-555555555555';
const origin = 'https://example.com';
const path = `/api/v1/conversations/runs/${runId}/browser`;
const target = { conversationId, runId };
const pending = {
  requestId,
  digest: 'a'.repeat(64),
  method: 'POST' as const,
  url: `${origin}/send`,
  body: 'text=estimated',
};
const model: BrowserTaskState = { state: 'model', origin, files: [] };

type BrowserControls = ComponentProps<typeof BrowserTaskPanel>['task'];
const waitingRun: NonNullable<BrowserControls['run']> = {
  browser_use: true,
  run_id: runId,
  conversation_id: conversationId,
  execution: 'harness',
  model_selection: { state: 'legacy_unavailable' },
  status: 'suspended_approval',
  attempt_id: fileId,
  attempt_no: 1,
  can_resume: false,
  waiting: {
    approval_kind: 'browser',
    approval_id: requestId,
    checkpoint_id: checkpointId,
    invocation_id: fileId,
  },
};

function controls(overrides: Partial<BrowserControls> = {}): BrowserControls {
  return {
    selected: target,
    run: null,
    streaming: false,
    busy: false,
    reading: false,
    readError: null,
    effectsUnknown: false,
    stopping: false,
    controlBrowser: async () => model,
    resumeBrowser: async () => {},
    refresh: async () => {},
    stop: async () => {},
    ...overrides,
  };
}

async function mount(
  read: () => BrowserTaskState,
  run: (ui: {
    container: HTMLDivElement;
    render: (n: ReactNode) => Promise<void>;
    click: (label: string) => Promise<void>;
    reads: string[];
  }) => Promise<void>,
) {
  const reads: string[] = [];
  await withTestDom(
    {
      url: 'https://along.example/conversations',
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        reads.push(String(input));
        expect(init?.method ?? 'GET').toBe('GET');
        expect(init?.cache).toBe('no-store');
        return okEnvelope(read());
      }) as typeof fetch,
    },
    async () => {
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      try {
        await run({
          container,
          render: async (n) => {
            await act(async () => root.render(n));
          },
          click: async (label) => {
            const btn = [...container.querySelectorAll('button')].find(
              (el) => el.textContent === label,
            );
            expect(btn?.disabled).toBe(false);
            await act(async () => btn!.click());
          },
          reads,
        });
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
}

it('validates explicit HTTPS start URLs and summarizes/sanitizes pending browser requests deterministically', () => {
  expect(browserStartUrl(' https://example.com/a%2Fb?view=1 ')).toBe(
    'https://example.com/a%2Fb?view=1',
  );
  for (const bad of [
    'example.com',
    '//example.com',
    'http://example.com',
    'https://example.com:81',
    'https://@example.com',
    'https://u:p@example.com',
  ]) {
    expect(browserStartUrl(bad)).toBeNull();
  }

  const jsonPost = summarizePendingBrowserRequest({
    method: 'POST',
    url: 'https://example.com/api/orders',
    body: JSON.stringify({
      item: 'Keyboard',
      quantity: 2,
      nested: { express: true },
      note: 'hello\u202eworld\u0007\nline2',
    }),
  });
  expect(jsonPost).toMatchObject({
    title: '向 example.com 提交数据（POST /api/orders）',
    bodyKind: 'json',
    fields: [
      { key: 'item', value: 'Keyboard', truncated: false },
      { key: 'quantity', value: '2', truncated: false },
      { key: 'nested', value: '{"express":true}', truncated: false },
      { key: 'note', value: 'hello world line2', truncated: false },
    ],
  });

  expect(
    summarizePendingBrowserRequest({
      method: 'POST',
      url: 'https://shop.example.org/submit',
      body: JSON.stringify([['recipient', 'Alice']]),
    }),
  ).toMatchObject({
    bodyKind: 'form',
    fields: [{ key: 'recipient', value: 'Alice', truncated: false }],
  });
  expect(
    summarizePendingBrowserRequest({
      method: 'DELETE',
      url: 'https://example.com/api/items/1',
      body: '',
    }),
  ).toMatchObject({
    title: '向 example.com 发起删除请求（DELETE /api/items/1）',
    bodyKind: 'empty',
    fields: [],
  });
  expect(
    summarizePendingBrowserRequest({
      method: 'GET',
      url: 'https://example.com/checkout?item=book&qty=1',
      body: '',
    }),
  ).toMatchObject({
    bodyKind: 'query',
    fields: [
      { key: 'item', value: 'book', truncated: false },
      { key: 'qty', value: '1', truncated: false },
    ],
  });
  const longText = summarizePendingBrowserRequest({
    method: 'POST',
    url: 'https://example.com/raw',
    body: `<b>raw</b> ${'x'.repeat(300)}`,
  });
  expect(longText.bodyKind).toBe('text');
  expect(longText.truncated).toBe(true);
  expect(longText.textPreview).toContain('<b>raw</b>');
  expect(longText.textPreview!.length).toBeLessThan(260);
});

it('renders collapsed summary, executes one-click decide+resume, handles resume/decide failures, and never auto-resumes on reload', async () => {
  const commands: unknown[] = [];
  const formPending = {
    ...pending,
    url: `${origin}/api/orders`,
    body: JSON.stringify({ item: 'Notebook', quantity: 3 }),
  };
  let state: BrowserTaskState = { ...model, pending: formPending };
  let failResume = false;
  const task = controls({
    run: waitingRun,
    async controlBrowser(identity, op) {
      commands.push(['decide', identity, op]);
      state = { ...model, pending: { ...formPending, status: 'approved' } };
      return state;
    },
    async resumeBrowser(...args) {
      commands.push(['resume', ...args]);
      if (failResume) throw new Error('resume network failed');
    },
  });

  await mount(
    () => state,
    async ({ container, render, click, reads }) => {
      await render(createElement(BrowserTaskPanel, { runId, task: { ...task, run: null } }));
      const disabledApprove = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === '批准并继续',
      );
      expect(disabledApprove?.disabled).toBe(true);

      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain('向 example.com 提交数据（POST /api/orders）');
      expect(container.textContent).toContain('Notebook');
      expect(container.querySelector('details')?.open).toBe(false);

      await click('批准并继续');
      expect(commands).toEqual([
        [
          'decide',
          target,
          { op: 'decide', requestId, digest: formPending.digest, decision: 'approve' },
        ],
        ['resume', target, checkpointId, requestId],
      ]);
      expect(reads[0]).toBe(path);
    },
  );

  // Step 2 failure -> manual retry; reload of already-approved -> no auto-dispatch
  commands.length = 0;
  failResume = true;
  state = { ...model, pending: formPending };
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      await click('批准并继续');
      expect(container.textContent).toContain('已批准，尚未继续');
      failResume = false;
      await click('继续原浏览器任务');
      expect(commands).toHaveLength(3);
    },
  );

  const reloadCalls: unknown[] = [];
  const approvedState: BrowserTaskState = { ...model, pending: { ...pending, status: 'approved' } };
  await mount(
    () => approvedState,
    async ({ container, render }) => {
      await render(
        createElement(BrowserTaskPanel, {
          runId,
          task: controls({
            run: { ...waitingRun, can_resume: true },
            async controlBrowser(...args) {
              reloadCalls.push(args);
              return approvedState;
            },
            async resumeBrowser(...args) {
              reloadCalls.push(args);
            },
          }),
        }),
      );
      expect(container.textContent).toContain('继续原浏览器任务');
      expect(reloadCalls).toEqual([]);
    },
  );

  // Step 1 failure -> never calls resumeBrowser
  const step1Calls: string[] = [];
  await mount(
    () => ({ ...model, pending }),
    async ({ container, render, click }) => {
      await render(
        createElement(BrowserTaskPanel, {
          runId,
          task: controls({
            run: waitingRun,
            async controlBrowser() {
              step1Calls.push('decide');
              throw new Error('decide failed');
            },
            async resumeBrowser() {
              step1Calls.push('resume');
            },
          }),
        }),
      );
      await click('批准并继续');
      expect(step1Calls).toEqual(['decide']);
      expect(container.textContent).toContain('没有确认此次浏览器操作');
    },
  );
});

it('handles private human decisions, remote key/password input, and 800 KiB 1280x800 takeover screenshots', async () => {
  const commands: BrowserCommand[] = [];
  let state: BrowserTaskState = { ...model, state: 'human', generation: 7, pending };
  const task = controls({
    async controlBrowser(_id, action) {
      commands.push(action);
      state = action.op === 'return' ? model : { ...model, state: 'human', generation: 7 };
      return state;
    },
    async resumeBrowser() {
      throw new Error('must not resume');
    },
  });
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain(`可信站点：${origin}`);
      expect(container.querySelector('#browser-private-text')).toBeNull();
      await click('批准此次请求');
      await click('交回 Along');
      expect(commands).toEqual([
        { op: 'decide', requestId, digest: pending.digest, decision: 'approve' },
        { op: 'return', generation: 7 },
      ]);
    },
  );

  commands.length = 0;
  const png800KiB = `iVBORw0KGgo${'A'.repeat(4 * Math.ceil((800 * 1024) / 3) - 12)}=`;
  const humanState: BrowserTaskState = {
    ...model,
    state: 'human',
    generation: 8,
    image: png800KiB,
  };
  await mount(
    () => humanState,
    async ({ container, render, click }) => {
      await render(
        createElement(BrowserTaskPanel, {
          runId,
          task: controls({
            async controlBrowser(_id, a) {
              commands.push(a);
              return humanState;
            },
          }),
        }),
      );
      const img = container.querySelector('img');
      expect(img?.getAttribute('width')).toBe('1280');
      expect(img?.getAttribute('height')).toBe('800');
      expect(img?.getAttribute('src')).toBe(`data:image/png;base64,${png800KiB}`);
      await click('发送按键');
      const input = container.querySelector<HTMLInputElement>('#browser-private-text')!;
      expect(input.type).toBe('password');
      input.value = 'private text';
      await act(async () => {
        input.form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(input.value).toBe('');
      expect(commands).toEqual([
        { op: 'human', generation: 8, origin, input: { type: 'key', key: 'Tab' } },
        { op: 'human', generation: 8, origin, input: { type: 'text', text: 'private text' } },
      ]);
    },
  );
});

it('groups blocked static resources, omits duplicate blockedOrigin, and renders reopened attachment links', async () => {
  const commands: BrowserCommand[] = [];
  const blockedResources = [
    {
      origin: 'https://cdn.example.com',
      url: 'https://cdn.example.com/app.js',
      type: 'Script' as const,
    },
    {
      origin: 'https://cdn.example.com',
      url: 'https://cdn.example.com/site.css',
      type: 'Stylesheet' as const,
    },
    {
      origin: 'https://img.example.org',
      url: 'https://img.example.org/hero.png',
      type: 'Image' as const,
    },
  ];
  let state: BrowserTaskState = {
    ...model,
    blockedOrigin: 'https://other.example',
    blockedResources,
  };
  const task = controls({
    async controlBrowser(_id, a) {
      commands.push(a);
      state =
        a.op === 'grant' && a.scope === 'resources'
          ? { ...model, blockedOrigin: 'https://other.example' }
          : { ...model };
      return state;
    },
  });
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain('cdn.example.com');
      expect(container.textContent).toContain('脚本 1');
      expect(container.textContent).toContain('样式 1');
      expect(container.textContent).toContain('图片 1');
      await click('一键允许加载这些静态资源');
      await click('允许操作此站点');
      expect(commands).toEqual([
        {
          op: 'grant',
          scope: 'resources',
          resources: blockedResources.map(({ origin: o, url }) => ({ origin: o, url })),
        },
        { op: 'grant', origin: 'https://other.example', scope: 'site' },
      ]);
    },
  );

  // Duplicate blockedOrigin covered by blockedResources is omitted
  await mount(
    () => ({
      ...model,
      blockedOrigin: 'https://cdn.example.com',
      blockedResources: [blockedResources[0]!],
    }),
    async ({ container, render }) => {
      await render(createElement(BrowserTaskPanel, { runId, task: controls() }));
      expect(container.textContent).toContain('此页面需要加载外部静态资源');
      expect(container.textContent).not.toContain('已阻止访问 https://cdn.example.com');
    },
  );

  // Reopened assistant reply with owner-scoped attachment link
  await mount(
    () => ({ state: 'unavailable', origin: null, files: [{ id: fileId, name: 'report.csv' }] }),
    async ({ container, render, reads }) => {
      const created = '2026-12-08T01:00:00.000Z';
      await render(
        createElement(ConversationReplies, {
          botId: 'bot',
          replyRuns: new Map([[requestId, runId]]),
          task: {
            messages: [
              {
                message_id: requestId,
                role: 'assistant',
                content: 'Original reply',
                created_at: created,
                source_run_id: runId,
              },
            ],
            runs: [
              {
                run_id: runId,
                conversation_id: conversationId,
                status: 'done',
                execution: 'harness',
                browser_use: true,
                created_at: created,
                ended_at: created,
                model_selection: { state: 'legacy_unavailable' },
                original: { state: 'legacy_unavailable' },
              },
            ],
            run: null,
            selected: null,
            transcript: new Map(),
            liveReply: false,
            liveOriginal: null,
            liveSkill: null,
            streaming: false,
            reading: false,
            wechatReceipts: new Map(),
          },
        }),
      );
      expect(
        container
          .querySelector('[data-message-role="assistant"] a[download]')
          ?.getAttribute('href'),
      ).toBe(`${path}/files/${fileId}`);
      expect(reads).toEqual([path]);
    },
  );
});
