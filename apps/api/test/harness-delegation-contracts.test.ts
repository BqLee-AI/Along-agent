import { expect, test } from 'bun:test';
import {
  HarnessR3ContextStartSchema,
  HarnessToolPayloadSchema,
} from '../src/platform/harness-contracts';

const id = '00000000-0000-4000-8000-000000000001';
const trusted = {
  version: 1,
  authorization_revision: 'delegation/1',
  execution_lifecycle: 'request-bound',
  input_message_id: id,
  received_at_utc: '2026-11-02T12:00:00Z',
  request_anchor_utc: '2026-11-02T12:00:00Z',
  continuation: null,
  timezone: null,
  time_capabilities: { elapsed_revision: null, wall_rules: null },
  workspaces: [],
};
const start = {
  protocol: 'harness/v8',
  type: 'start',
  trusted_context: trusted,
  r3_context: {
    manifest: { message_ids: [] },
    summary: null,
    messages: [],
    input: { type: 'user', message_id: id, content: '记住上海时区' },
  },
  tools: [],
  context_policy: {
    revision: 'r2a/1',
    completion_cap: 256,
    model_window_tokens: null,
    input_meter: 'unavailable',
    meter_revision: 'unavailable/1',
    reserve_tokens: 0,
    model_binding: { model: 'fixture', adapter_revision: 'openai-chat/v1' },
  },
  budget: { max_iterations: 8, max_tokens: 8000 },
  snapshot: null,
  observations: [],
  approval: null,
};

test('v8 accepts trusted request-bound facts and rejects retired protocols, invented elapsed and resources', () => {
  expect(HarnessR3ContextStartSchema.safeParse(start).success).toBe(true);
  for (const protocol of ['harness/v5', 'harness/v6', 'harness/v7']) {
    expect(HarnessR3ContextStartSchema.safeParse({ ...start, protocol }).success).toBe(false);
  }
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: {
        ...trusted,
        time_capabilities: { elapsed_revision: 'future/1', wall_rules: null },
      },
    }).success,
  ).toBe(false);
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: { ...trusted, workspaces: [{ root: '/' }] },
    }).success,
  ).toBe(false);
});

test('trusted starts preserve both lifecycle values and reject unknown values', () => {
  for (const lifecycle of ['request-bound', 'server-owned'] as const) {
    expect(
      HarnessR3ContextStartSchema.parse({
        ...start,
        trusted_context: { ...trusted, execution_lifecycle: lifecycle },
      }).trusted_context?.execution_lifecycle,
    ).toBe(lifecycle);
  }
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: { ...trusted, execution_lifecycle: 'unknown' },
    }).success,
  ).toBe(false);
});

test('v8 accepts the delivered elapsed and create-resolution revisions without granting unknown revisions', () => {
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: {
        ...trusted,
        time_capabilities: { elapsed_revision: 'elapsed/1', wall_rules: null },
      },
    }).success,
  ).toBe(true);
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: { ...trusted, create_resolution_revision: 'create-resolution/1' },
    }).success,
  ).toBe(true);
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: { ...trusted, create_resolution_revision: 'future/1' },
    }).success,
  ).toBe(false);
});

test('task observations preserve complete pagination and actual cancellation state', () => {
  expect(
    HarnessToolPayloadSchema.safeParse({
      kind: 'list_tasks',
      tasks: [],
      has_more: true,
      next_cursor: id,
    }).success,
  ).toBe(true);
  expect(
    HarnessToolPayloadSchema.safeParse({
      kind: 'task_detail',
      task: {
        task_id: id,
        note: '完整提醒',
        fire_at_local_text: '2035-01-01 09:00',
        timezone_id: 'Asia/Shanghai',
        state: 'scheduled',
      },
    }).success,
  ).toBe(true);
  expect(
    HarnessToolPayloadSchema.safeParse({
      kind: 'reminder_cancelled',
      task_id: id,
      state: 'cancel_pending',
      duplicate: false,
    }).success,
  ).toBe(true);
  expect(
    HarnessToolPayloadSchema.safeParse({
      kind: 'reminder_cancelled',
      task_id: id,
      state: 'scheduled',
      duplicate: false,
    }).success,
  ).toBe(false);
});

test('trusted continuation retains a structured unresolved goal without fabricating an invocation', () => {
  const continuation = {
    run_id: id,
    invocation_id: null,
    original_input_message_id: id,
    original_text: '取消喝水提醒',
    goal_result: {
      status: 'blocked',
      outcomes: [{ description: '取消提醒', status: 'not_done', receipt_refs: [] }],
      clarification: { kind: 'target_selection', question: '请选择提醒' },
      answer: '需要确认目标。',
    },
    receipts: [],
    source_result: null,
  };
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: { ...trusted, continuation },
    }).success,
  ).toBe(true);
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: {
        ...trusted,
        continuation: {
          ...continuation,
          invocation_id: id,
          goal_result: null,
          receipts: [],
          source_result: {
            invocation_id: id,
            tool_id: 'list_tasks',
            result: {
              status: 'ok',
              result: { kind: 'clarify', reason: 'TARGET', phrase_key: 'TARGET', text: '请选择' },
            },
          },
        },
      },
    }).success,
  ).toBe(true);
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      trusted_context: { ...trusted, continuation: { ...continuation, original_text: undefined } },
    }).success,
  ).toBe(false);
});
