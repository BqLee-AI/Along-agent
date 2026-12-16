import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import {
  useConversationTask,
  type ConversationTask,
} from '../src/features/conversations/viewmodel/use-conversation-task';
import type { TaskIntent } from '../src/features/conversations/model/task';

const base = 'https://along.example';
const botId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const conversationId = '33333333-3333-4333-8333-333333333333';
const runId = '44444444-4444-4444-8444-444444444444';
const secondRunId = '55555555-5555-4555-8555-555555555555';
const skillId = '66666666-6666-4666-8666-666666666666';

const ok = (data: unknown) =>
  Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'web-delegation' });

function sseComplete(targetRunId: string) {
  const frames = [
    {
      type: 'thread.started',
      payload: {
        stream_protocol_version: 'v2',
        ruleset_id: 'rules-v1',
        tzdb_version: '2026a',
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
      },
    },
    {
      type: 'thread.completed',
      payload: {
        approval_id: null,
        goal_result: {
          status: 'completed',
          outcomes: [{ description: '完成任务', status: 'achieved', receipt_refs: [] }],
          clarification: null,
          answer: '已完成',
        },
      },
    },
  ]
    .map(
      ({ type, payload }, index) =>
        `data: ${JSON.stringify({
          protocol_version: 'v2',
          seq: index + 1,
          type,
          payload: { conversation_id: conversationId, run_id: targetRunId, ...payload },
          request_id: 'web-delegation',
        })}\n\n`,
    )
    .join('');
  return new Response(frames, { headers: { 'content-type': 'text/event-stream' } });
}

interface HarnessOptions {
  initialIntent?: TaskIntent | null;
  toolIds?: readonly string[];
  workspaceIds?: readonly string[];
  skillIds?: readonly string[];
  pendingSendRecord?: unknown;
  runs?: Record<string, unknown>[];
  runDetails?: Record<string, Record<string, unknown>>;
  workspaces?: Record<string, unknown>[];
  confirmedTimezone?: string | null;
  onPostMessage?: (body: Record<string, unknown>, count: number) => Response;
}

async function withTaskHarness(
  options: HarnessOptions,
  fn: (ctx: {
    getTask: () => ConversationTask;
    submitted: Record<string, unknown>[];
    sessionStorage: Storage;
  }) => Promise<void>,
) {
  const browser = new Window({ url: `${base}/bots/${botId}/conversations/${conversationId}` });
  const globals = {
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    location: browser.location,
    sessionStorage: browser.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const original = new Map(
    Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  for (const [k, v] of Object.entries(globals))
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  if (options.pendingSendRecord !== undefined) {
    browser.sessionStorage.setItem(
      `conversation-send:${conversationId}`,
      JSON.stringify(options.pendingSendRecord),
    );
  }
  const oldFetch = globalThis.fetch;
  const submitted: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input), base);
    if (init?.method === 'POST' && url.pathname === '/api/v1/conversations/messages') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      submitted.push(body);
      if (options.onPostMessage) return options.onPostMessage(body, submitted.length);
      return sseComplete(secondRunId);
    }
    if (url.pathname === '/api/v1/me') {
      return ok({
        user: { id: userId, display_name: 'Owner' },
        csrf_token: 'csrf',
        confirmed_timezone: options.confirmedTimezone ?? 'Asia/Shanghai',
      });
    }
    if (url.pathname === '/api/v1/workspaces') {
      return ok({ items: options.workspaces ?? [] });
    }
    if (url.pathname === `/api/v1/bots/${botId}/skills`) {
      return ok({
        items: [
          {
            id: skillId,
            name: 'weekly-report',
            description: 'Organize notes',
            revision: 1,
            disabled_at: null,
          },
        ],
      });
    }
    if (url.pathname === `/api/v1/conversations/${conversationId}/runs`) {
      return ok({ items: options.runs ?? [], next_cursor: null });
    }
    if (url.pathname === `/api/v1/conversations/${conversationId}/messages`) {
      return ok({ items: [], next_cursor: null });
    }
    const runMatch = url.pathname.match(
      new RegExp(`^/api/v1/conversations/${conversationId}/runs/([^/]+)$`),
    );
    if (runMatch) {
      const targetId = runMatch[1]!;
      const detail = options.runDetails?.[targetId] ?? {
        run_id: targetId,
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        model_selection: { state: 'legacy_unavailable' },
        status: 'done',
        attempt_id: userId,
        attempt_no: 1,
        waiting: null,
        can_resume: false,
      };
      return ok(detail);
    }
    if (
      url.pathname === `/api/v1/conversations/${conversationId}` &&
      url.searchParams.has('run_id')
    ) {
      return ok({
        conversation_id: conversationId,
        status: 'open',
        confirmed_timezone_id: null,
        anchor_received_at_utc: null,
        events: [],
        next_after_seq: null,
      });
    }
    throw new Error(`unexpected fetch: ${url.pathname}`);
  }) as typeof fetch;

  const root = createRoot(document.createElement('div'));
  let task!: ConversationTask;
  function Consumer() {
    task = useConversationTask({
      botId,
      conversationId,
      initialIntent: options.initialIntent ?? 'chat',
      toolIds: options.toolIds ?? [],
      workspaceIds: options.workspaceIds ?? [],
      skillIds: options.skillIds ?? [],
    });
    return null;
  }
  try {
    await act(async () => {
      root.render(createElement(Consumer));
    });
    await fn({
      getTask: () => task,
      submitted,
      sessionStorage: browser.sessionStorage,
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.fetch = oldFetch;
    for (const [k, desc] of original) {
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    await browser.happyDOM.close();
  }
}

describe('Web delegation/1 admission migration', () => {
  it.each([
    { label: 'only create_reminder', toolIds: ['create_reminder'], allowed: true },
    { label: 'only legacy propose_task', toolIds: ['propose_task'], allowed: false },
    { label: 'both tools', toolIds: ['create_reminder', 'propose_task'], allowed: true },
    { label: 'neither tool', toolIds: [], allowed: false },
  ])(
    'enforces reminder shortcut eligibility consistently ($label)',
    async ({ toolIds, allowed }) => {
      await withTaskHarness(
        {
          initialIntent: 'reminder',
          toolIds,
          skillIds: [skillId],
          confirmedTimezone: 'Asia/Shanghai',
        },
        async ({ getTask, submitted }) => {
          expect(getTask().reminderAllowed).toBe(allowed);
          await act(async () => {
            getTask().setInput('明天上午九点提醒我交报告');
            if (getTask().availableSkills[0]) {
              const { id, name, revision } = getTask().availableSkills[0]!;
              getTask().setSkill({ id, name, revision });
            }
          });
          expect(getTask().eligibility.allowed).toBe(allowed);
          if (!allowed) {
            expect(getTask().eligibility.reason).toBe('此 Bot 未获准创建提醒。');
            await act(async () => {
              await getTask().send();
            });
            expect(submitted).toEqual([]);
            return;
          }
          await act(async () => {
            await getTask().send();
          });
          expect(submitted).toHaveLength(1);
          expect(submitted[0]).toMatchObject({
            execution: 'harness',
            authorization_revision: 'delegation/1',
            raw_text: '明天上午九点提醒我交报告',
            skill: { id: skillId, revision: 1 },
          });
          expect(submitted[0]).not.toHaveProperty('confirmed_timezone');
          expect(submitted[0]?.execution).not.toBe('business');
        },
      );
    },
  );

  it('submits document shortcut with workspace_ids under delegation/1 and blocks local file attachment', async () => {
    await withTaskHarness(
      {
        initialIntent: 'document',
        toolIds: ['workspace_read', 'workspace_write'],
        workspaceIds: ['managed-copy'],
        workspaces: [
          {
            workspace_id: 'managed-copy',
            label: '受管资料',
            readable_paths: ['notes/a.md'],
            writable_paths: [],
            output_directories: ['outputs'],
          },
        ],
        confirmedTimezone: 'Asia/Shanghai',
      },
      async ({ getTask, submitted }) => {
        expect(getTask().documentAllowed).toBe(true);
        // Never auto-select the first workspace registration.
        expect(getTask().workspaceId).toBe('');
        expect(getTask().eligibility.allowed).toBe(false);

        await act(async () => {
          await getTask().addFiles([new File(['local content'], 'note.txt')]);
        });
        expect(getTask().files).toEqual([]);
        expect(getTask().fileError?.message).toContain('使用已登记资料时不能添加本地文件');

        await act(async () => {
          getTask().setWorkspaceId('managed-copy');
          getTask().setInput('在 outputs 目录生成周报草稿');
        });
        expect(getTask().eligibility.allowed).toBe(true);
        await act(async () => {
          await getTask().send();
        });
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toMatchObject({
          execution: 'harness',
          authorization_revision: 'delegation/1',
          workspace_ids: ['managed-copy'],
          raw_text: '在 outputs 目录生成周报草稿',
        });
        expect(submitted[0]).not.toHaveProperty('workspace_id');
        expect(submitted[0]).not.toHaveProperty('confirmed_timezone');
      },
    );
  });

  it('links ordinary timezone clarification only on explicit user opt-in and keeps independent requests unlinked', async () => {
    const blockedRun = {
      run_id: runId,
      conversation_id: conversationId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      model_selection: { state: 'legacy_unavailable' },
      status: 'done',
      attempt_id: userId,
      attempt_no: 1,
      waiting: null,
      can_resume: false,
      goal_result: {
        status: 'blocked',
        outcomes: [{ description: '创建提醒', status: 'blocked', receipt_refs: [] }],
        clarification: { kind: 'timezone', question: '请提供你所在的时区' },
        answer: '请提供你所在的时区以便确认提醒时刻。',
      },
    };
    const historyItem = {
      run_id: runId,
      conversation_id: conversationId,
      execution: 'harness',
      model_selection: { state: 'legacy_unavailable' },
      status: 'done',
      created_at: '2026-12-15T01:00:00.000000Z',
      ended_at: '2026-12-15T01:00:01.000000Z',
      original: {
        state: 'available',
        source: 'input_message',
        message: {
          message_id: userId,
          content: '明天下午三点提醒我交报告',
          created_at: '2026-12-15T01:00:00.000000Z',
        },
      },
    };
    await withTaskHarness(
      {
        initialIntent: 'reminder',
        toolIds: ['create_reminder'],
        runs: [historyItem],
        runDetails: { [runId]: blockedRun },
      },
      async ({ getTask, submitted }) => {
        expect(getTask().readError).toBeNull();
        expect(getTask().clarificationSourceId).toBe(runId);
        expect(getTask().clarificationReply).toBe(false);

        // Independent new request stays unlinked by default.
        await act(async () => {
          getTask().setInput('下周一上午十点北京时区提醒我开会');
        });
        await act(async () => {
          await getTask().send();
        });
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).not.toHaveProperty('clarification_of_run_id');
      },
    );

    await withTaskHarness(
      {
        initialIntent: 'reminder',
        toolIds: ['create_reminder'],
        runs: [historyItem],
        runDetails: { [runId]: blockedRun },
      },
      async ({ getTask, submitted }) => {
        expect(getTask().readError).toBeNull();
        expect(getTask().clarificationSourceId).toBe(runId);
        await act(async () => {
          getTask().setClarificationReply(true);
          getTask().setInput('北京时间');
        });
        expect(getTask().clarificationReply).toBe(true);
        await act(async () => {
          await getTask().send();
        });
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toMatchObject({
          raw_text: '北京时间',
          clarification_of_run_id: runId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
        });
        expect(submitted[0]).not.toHaveProperty('confirmed_timezone');
      },
    );
  });

  it('preserves full original text, candidate timezone_id, fold_choice, and clarification_of_run_id on DST fold resubmission', async () => {
    const originalText = '2026-11-01 01:30 提醒我交季度复盘';
    const dstRun = {
      run_id: runId,
      conversation_id: conversationId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      model_selection: { state: 'legacy_unavailable' },
      status: 'done',
      attempt_id: userId,
      attempt_no: 1,
      waiting: null,
      can_resume: false,
      goal_result: {
        status: 'blocked',
        outcomes: [{ description: '创建提醒', status: 'blocked', receipt_refs: [] }],
        clarification: { kind: 'time', question: '请选择重复时刻' },
        answer: '该本地时间出现两次，请选择第一次或第二次。',
      },
      reminder_time_errors: [
        {
          invocation_id: skillId,
          error: {
            code: 'AMBIGUOUS_LOCAL_TIME',
            message: '此时刻出现两次',
            http_status: 422,
            details: {
              wall_time: '2026-11-01T01:30:00',
              timezone_id: 'America/New_York',
              ruleset_id: 'RULESET_V1',
              candidates: [
                {
                  fold_choice: 'first',
                  offset_seconds: -14400,
                  fire_at_utc: '2026-11-01T05:30:00Z',
                },
                {
                  fold_choice: 'second',
                  offset_seconds: -18000,
                  fire_at_utc: '2026-11-01T06:30:00Z',
                },
              ],
            },
          },
        },
      ],
    };
    await withTaskHarness(
      {
        initialIntent: 'reminder',
        toolIds: ['create_reminder'],
        confirmedTimezone: 'Asia/Shanghai',
        runs: [
          {
            run_id: runId,
            conversation_id: conversationId,
            execution: 'harness',
            model_selection: { state: 'legacy_unavailable' },
            status: 'done',
            created_at: '2026-11-01T01:00:00.000000Z',
            ended_at: '2026-11-01T01:00:01.000000Z',
            original: {
              state: 'available',
              source: 'input_message',
              message: {
                message_id: userId,
                content: originalText,
                created_at: '2026-11-01T01:00:00.000000Z',
              },
            },
          },
        ],
        runDetails: { [runId]: dstRun },
      },
      async ({ getTask, submitted }) => {
        expect(getTask().ambiguousProposal?.timezone_id).toBe('America/New_York');
        expect(getTask().ambiguousProposal?.raw_text).toBe(originalText);
        // Must not send until user chooses first/second.
        await act(async () => {
          await getTask().send();
        });
        expect(submitted).toEqual([]);

        await act(async () => {
          getTask().setFoldChoice('second');
        });
        await act(async () => {
          await getTask().send();
        });
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toMatchObject({
          raw_text: originalText,
          confirmed_timezone: 'America/New_York',
          fold_choice: 'second',
          clarification_of_run_id: runId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
        });
      },
    );
  });

  it.each([
    {
      label: 'legacy business pending send',
      body: {
        conversation_id: conversationId,
        raw_text: '明天九点提醒我',
        execution: 'business',
        idempotency_key: skillId,
      },
    },
    {
      label: 'legacy harness without delegation revision',
      body: {
        conversation_id: conversationId,
        raw_text: '整理资料',
        execution: 'harness',
        idempotency_key: skillId,
      },
    },
    {
      label: 'legacy singular workspace_id',
      body: {
        conversation_id: conversationId,
        raw_text: '整理资料',
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_id: 'managed-copy',
        idempotency_key: skillId,
      },
    },
  ])(
    'blocks cross-version legacy pending-send retry and stays read-only ($label)',
    async ({ body }) => {
      await withTaskHarness(
        {
          toolIds: ['create_reminder'],
          pendingSendRecord: { text: body.raw_text, body },
        },
        async ({ getTask, submitted }) => {
          expect(getTask().sendUncertain).toBe(true);
          expect(getTask().sendRetryEligible).toBe(false);
          expect(getTask().error).toContain('旧版本遗留的待确认发送记录');
          expect(getTask().eligibility.allowed).toBe(false);
          // Even invoking send(true) directly must not resend, rewrite scope, or re-key.
          await act(async () => {
            await getTask().send(true);
          });
          expect(submitted).toEqual([]);
        },
      );
    },
  );

  it('keeps exact same-key retry for restored delegation/1 pending-send records', async () => {
    const delegatedBody = {
      conversation_id: conversationId,
      raw_text: '整理周报并输出到 outputs',
      execution: 'harness',
      authorization_revision: 'delegation/1',
      workspace_ids: ['managed-copy'],
      idempotency_key: skillId,
    };
    await withTaskHarness(
      {
        toolIds: ['workspace_read'],
        workspaceIds: ['managed-copy'],
        pendingSendRecord: { text: delegatedBody.raw_text, body: delegatedBody },
      },
      async ({ getTask, submitted }) => {
        expect(getTask().sendUncertain).toBe(true);
        expect(getTask().sendRetryEligible).toBe(true);
        await act(async () => {
          await getTask().send(true);
        });
        expect(submitted).toEqual([delegatedBody]);
      },
    );
  });
});
