import { expect, it } from 'bun:test';
import { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  browserStartUrl,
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

async function mount(
  read: () => BrowserTaskState,
  test: (ui: {
    container: HTMLDivElement;
    render: (node: ReactNode) => Promise<void>;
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
        await test({
          container,
          render: async (node) => {
            await act(async () => root.render(node));
          },
          click: async (label) => {
            const button = [...container.querySelectorAll('button')].find(
              (el) => el.textContent === label,
            );
            expect(button?.disabled).toBe(false);
            await act(async () => button!.click());
          },
          reads,
        });
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
}

type BrowserControls = ComponentProps<typeof BrowserTaskPanel>['task'];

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
    async refresh() {},
    async stop() {},
    ...overrides,
  };
}

it('admits an explicit HTTPS address without normalizing away any request path or query', () => {
  expect(browserStartUrl(' https://example.com/a%2Fb?view=1 ')).toBe(
    'https://example.com/a%2Fb?view=1',
  );
  for (const address of [
    'example.com',
    '//example.com',
    'http://example.com',
    'https://example.com:81',
    'https://@example.com',
    'https://user:password@example.com',
  ]) {
    expect(browserStartUrl(address)).toBeNull();
  }
});

it('records the exact decision without resuming until the owner continues the eligible Run', async () => {
  const commands: unknown[] = [];
  let state: BrowserTaskState = { ...model, pending };
  const task = controls({
    run: {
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
    },
    async controlBrowser(identity, operation) {
      commands.push([identity, operation]);
      state = { ...model, pending: { ...pending, status: 'approved' } };
      return state;
    },
    async resumeBrowser(...args) {
      commands.push(args);
    },
  });
  await mount(
    () => state,
    async ({ container, render, click, reads }) => {
      await render(createElement(BrowserTaskPanel, { runId, task: { ...task, run: null } }));
      const approve = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === '批准此次请求',
      );
      expect(approve?.disabled).toBe(true);
      await act(async () => approve!.click());
      expect(commands).toEqual([]);
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain(pending.body);
      expect(container.textContent).toContain(pending.digest);
      expect(container.textContent).toContain(pending.url);
      await click('批准此次请求');
      expect(commands).toEqual([
        [target, { op: 'decide', requestId, digest: pending.digest, decision: 'approve' }],
      ]);
      await render(
        createElement(BrowserTaskPanel, {
          runId,
          task: { ...task, run: { ...task.run!, can_resume: true } },
        }),
      );
      await click('继续原浏览器任务');
      expect(commands).toEqual([
        [target, { op: 'decide', requestId, digest: pending.digest, decision: 'approve' }],
        [target, checkpointId, requestId],
      ]);
      expect(container.textContent).not.toContain('批准此次请求');
      expect(reads[0]).toBe(path);
    },
  );
});

it('shows the held form to the owner privately and does not resume the Run for a private decision', async () => {
  const commands: BrowserCommand[] = [];
  let state: BrowserTaskState = { ...model, state: 'human', generation: 7, pending };
  const task = controls({
    async controlBrowser(identity, action) {
      expect(identity).toEqual(target);
      commands.push(action);
      state = action.op === 'return' ? model : { ...model, state: 'human', generation: 7 };
      return state;
    },
    async resumeBrowser() {
      throw new Error('Private decisions must not resume the Run');
    },
  });
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain(`可信站点：${origin}`);
      expect(container.textContent).toContain(pending.body);
      expect(container.querySelector('#browser-private-text')).toBeNull();
      await click('批准此次请求');
      await click('交回 Along');
      expect(container.textContent).not.toContain(pending.body);
      expect(commands).toEqual([
        { op: 'decide', requestId, digest: pending.digest, decision: 'approve' },
        { op: 'return', generation: 7 },
      ]);
    },
  );
});

it('sends remote keys and private text only with the confirmed human generation and origin', async () => {
  const commands: BrowserCommand[] = [];
  const state: BrowserTaskState = {
    ...model,
    state: 'human',
    generation: 8,
    image: 'iVBORw0KGgoAA=',
  };
  const task = controls({
    async controlBrowser(_identity, action) {
      commands.push(action);
      return state;
    },
  });
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.querySelector('img')?.getAttribute('src')).toBe(
        `data:image/png;base64,${state.image}`,
      );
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

it('reopens the original assistant reply with a durable owner-scoped attachment link, without a mutation', async () => {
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
      const reply = container.querySelector('[data-message-role="assistant"]');
      expect(reply?.textContent).toContain('Original reply');
      expect(reply?.textContent).toContain('report.csv');
      const link = reply?.querySelector('a[download]');
      expect(link?.getAttribute('href')).toBe(`${path}/files/${fileId}`);
      expect(reads).toEqual([path]);
    },
  );
});

it('groups blocked static resources by host and batch-grants them in one click without manual URL entry', async () => {
  const commands: BrowserCommand[] = [];
  const blockedResources = [
    {
      origin: 'https://cdn.example.com',
      url: 'https://cdn.example.com/app.js',
      type: 'Script' as const,
    },
    {
      origin: 'https://cdn.example.com',
      url: 'https://cdn.example.com/vendor.js',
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
    async controlBrowser(_identity, action) {
      commands.push(action);
      if (action.op === 'grant' && action.scope === 'resources') {
        state = { ...model, blockedOrigin: 'https://other.example' };
      } else if (action.op === 'grant' && action.scope === 'site') {
        state = { ...model };
      }
      return state;
    },
  });
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain('cdn.example.com');
      expect(container.textContent).toContain('脚本 2');
      expect(container.textContent).toContain('样式 1');
      expect(container.textContent).toContain('img.example.org');
      expect(container.textContent).toContain('图片 1');
      expect(container.querySelector('input[name="resourceUrl"]')).toBeNull();
      await click('一键允许加载这些静态资源');
      expect(commands).toEqual([
        {
          op: 'grant',
          scope: 'resources',
          resources: blockedResources.map(({ origin: itemOrigin, url }) => ({
            origin: itemOrigin,
            url,
          })),
        },
      ]);
      expect(container.textContent).not.toContain('一键允许加载这些静态资源');
      await click('允许操作此站点');
      expect(commands).toEqual([
        {
          op: 'grant',
          scope: 'resources',
          resources: blockedResources.map(({ origin: itemOrigin, url }) => ({
            origin: itemOrigin,
            url,
          })),
        },
        { op: 'grant', origin: 'https://other.example', scope: 'site' },
      ]);
    },
  );
});

it('omits the duplicate standalone blockedOrigin block when blockedOrigin is already covered by blockedResources', async () => {
  const commands: BrowserCommand[] = [];
  const blockedResources = [
    {
      origin: 'https://cdn.example.com',
      url: 'https://cdn.example.com/app.js',
      type: 'Script' as const,
    },
  ];
  let state: BrowserTaskState = {
    ...model,
    blockedOrigin: 'https://cdn.example.com',
    blockedResources,
  };
  const task = controls({
    async controlBrowser(_identity, action) {
      commands.push(action);
      state = { ...model };
      return state;
    },
  });
  await mount(
    () => state,
    async ({ container, render, click }) => {
      await render(createElement(BrowserTaskPanel, { runId, task }));
      expect(container.textContent).toContain('此页面需要加载外部静态资源');
      expect(container.textContent).not.toContain('已阻止访问 https://cdn.example.com');
      const details = container.querySelector('details');
      expect(details?.open).toBe(false);
      await click('一键允许加载这些静态资源');
      expect(commands).toEqual([
        {
          op: 'grant',
          scope: 'resources',
          resources: [{ origin: 'https://cdn.example.com', url: 'https://cdn.example.com/app.js' }],
        },
      ]);
    },
  );
});

it('accepts a 1280x800 human takeover screenshot up to 1 MiB (e.g. 800 KiB raw PNG)', async () => {
  // 800 KiB raw PNG base64 starts with PNG header and exceeds the old 700 KiB cap (~1.09M base64 chars).
  const png800KiB = `iVBORw0KGgo${'A'.repeat(4 * Math.ceil((800 * 1024) / 3) - 12)}=`;
  const state: BrowserTaskState = {
    ...model,
    state: 'human',
    generation: 9,
    image: png800KiB,
  };
  await mount(
    () => state,
    async ({ container, render }) => {
      await render(createElement(BrowserTaskPanel, { runId, task: controls() }));
      const img = container.querySelector('img');
      expect(img?.getAttribute('width')).toBe('1280');
      expect(img?.getAttribute('height')).toBe('800');
      expect(img?.getAttribute('src')).toBe(`data:image/png;base64,${png800KiB}`);
    },
  );
});
