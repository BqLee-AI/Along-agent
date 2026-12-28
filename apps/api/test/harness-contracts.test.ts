import { describe, expect, it } from 'bun:test';
import { RunViewSchema } from '@along/contracts';
import {
  HarnessApprovalDecisionSchema,
  HarnessModelStepSchema,
  HarnessR3ContextStartSchema,
  HarnessR3SnapshotSchema,
  HarnessToolPayloadSchema,
} from '../src/platform/harness-contracts';

it('accepts a bounded frozen skill body as a strict full tool payload', () => {
  const result = {
    kind: 'skill_loaded' as const,
    skill: {
      id: '00000000-0000-4000-8000-000000000001',
      revision: 1,
      name: 'recipe',
      body: 'steps',
    },
  };
  expect(HarnessToolPayloadSchema.parse(result)).toEqual(result);
  expect(
    HarnessToolPayloadSchema.safeParse({
      ...result,
      skill: { ...result.skill, body: '界'.repeat(6000) },
    }).success,
  ).toBe(false);
  expect(
    HarnessToolPayloadSchema.safeParse({ ...result, skill: { ...result.skill, allowed_tools: [] } })
      .success,
  ).toBe(false);
});

const approvalId = '00000000-0000-4000-8000-000000000001';
const taskId = '00000000-0000-4000-8000-000000000002';
const invocationId = '00000000-0000-4000-8000-000000000003';
const messageId = '00000000-0000-4000-8000-000000000004';
const trustedContext = {
  version: 1,
  authorization_revision: 'delegation/1',
  execution_lifecycle: 'request-bound',
  input_message_id: messageId,
  received_at_utc: '2026-11-02T12:00:00Z',
  request_anchor_utc: '2026-11-02T12:00:00Z',
  continuation: null,
  timezone: null,
  time_capabilities: { elapsed_revision: null, wall_rules: null },
  workspaces: [],
};
const userR3Context = {
  manifest: { message_ids: [] },
  summary: null,
  messages: [],
  input: { type: 'user', message_id: messageId, content: 'Read the registered workspace.' },
};
const v4Snapshot = {
  version: 4,
  original_manifest: userR3Context.manifest,
  original_summary: null,
  context: userR3Context,
  tool_refs: [invocationId],
  next_call_no: 2,
  usage: { iterations: 1, tokens: null },
  waiting: { invocation_id: invocationId, approval_id: approvalId },
  native_state: {
    protected_messages: [],
    history_index: 0,
    units: [
      {
        entries: [{ role: 'user', content: 'Accepted proposal observation' }],
        observation: {
          view: 'full',
          invocation_id: invocationId,
          tool_id: 'workspace_read',
          result: {
            status: 'ok',
            result: {
              kind: 'read',
              path: 'doc.md',
              version: 'a'.repeat(64),
              content: 'text',
              byte_length: 4,
            },
          },
        },
        seen: true,
        projected: false,
      },
    ],
    hard_denied: '',
    closing_goal: false,
    pending_model: null,
  },
};
const start = {
  protocol: 'harness/v8',
  type: 'start',
  trusted_context: trustedContext,
  r3_context: userR3Context,
  tools: [],
  budget: { max_iterations: 8, max_tokens: 8000 },
  context_policy: {
    revision: 'r2a/1',
    completion_cap: 256,
    model_window_tokens: null,
    input_meter: 'unavailable',
    meter_revision: 'unavailable/1',
    reserve_tokens: 0,
    model_binding: { model: 'fixture', adapter_revision: 'openai-chat/v1' },
  },
  snapshot: null,
  observations: [],
  approval: null,
};
const workspace = {
  workspace_id: 'documents',
  label: 'My documents',
  readable_paths: ['sources', 'brief.md'],
  writable_paths: ['brief.md'],
};

function acceptsDecision(decision: unknown) {
  expect<unknown>(HarnessApprovalDecisionSchema.parse(decision)).toEqual(decision);
  expect<unknown>(
    HarnessR3ContextStartSchema.parse({ ...start, approval: decision }).approval,
  ).toEqual(decision);
}

function rejectsDecision(decision: unknown) {
  expect(HarnessApprovalDecisionSchema.safeParse(decision).success).toBe(false);
  expect(HarnessR3ContextStartSchema.safeParse({ ...start, approval: decision }).success).toBe(
    false,
  );
}

describe('harness/v8 executable contract', () => {
  it('retains all five typed task decision states and their real references', () => {
    for (const status of ['pending', 'consumed', 'rejected', 'expired', 'superseded'] as const) {
      acceptsDecision({
        kind: 'task',
        approval_id: approvalId,
        status,
        task_id: status === 'consumed' ? taskId : null,
        successor_id: status === 'superseded' ? taskId : null,
      });
    }
  });

  it('requires a real task_id for consumed task decisions', () => {
    const consumed = {
      kind: 'task',
      approval_id: approvalId,
      status: 'consumed',
      successor_id: null,
    };
    for (const task_id of [undefined, null, '', 'not-a-uuid'])
      rejectsDecision({ ...consumed, task_id });
    acceptsDecision({ ...consumed, task_id: taskId });
  });

  it('types document authorization separately with a nullable apply invocation', () => {
    for (const status of ['pending', 'approved', 'rejected'] as const) {
      for (const apply_invocation_id of [null, invocationId]) {
        acceptsDecision({
          kind: 'document',
          approval_id: approvalId,
          status,
          apply_invocation_id,
        });
      }
    }
  });

  it('rejects fake task results and cross-kind states or fields on document decisions', () => {
    const document = {
      kind: 'document',
      approval_id: approvalId,
      status: 'approved',
      apply_invocation_id: null,
    };
    rejectsDecision({ ...document, task_id: taskId });
    rejectsDecision({ ...document, task_id: null });
    rejectsDecision({ ...document, successor_id: null });
    for (const status of ['consumed', 'expired', 'superseded'])
      rejectsDecision({ ...document, status });
    rejectsDecision({ ...document, apply_invocation_id: 'not-a-uuid' });
    rejectsDecision({ kind: 'document', approval_id: approvalId, status: 'approved' });
    rejectsDecision({
      kind: 'task',
      approval_id: approvalId,
      status: 'approved',
      task_id: taskId,
      successor_id: null,
    });
    rejectsDecision({
      approval_id: approvalId,
      status: 'consumed',
      task_id: taskId,
      successor_id: null,
    });
  });

  it('accepts omitted, null or strict safe workspace summaries without exposing a root', () => {
    expect<unknown>(HarnessR3ContextStartSchema.parse(start)).toEqual(start);
    expect(HarnessR3ContextStartSchema.parse({ ...start, workspace: null }).workspace).toBeNull();
    expect(HarnessR3ContextStartSchema.parse({ ...start, workspace }).workspace).toEqual(workspace);
    for (const extra of [
      { root: '/private/documents' },
      { owner_id: approvalId },
      { allowlist: ['workspace_apply_replace'] },
      { unexpected: true },
    ]) {
      expect(
        HarnessR3ContextStartSchema.safeParse({ ...start, workspace: { ...workspace, ...extra } })
          .success,
      ).toBe(false);
    }
    for (const malformed of [
      { ...workspace, workspace_id: 1 },
      { ...workspace, label: null },
      { ...workspace, readable_paths: 'sources' },
      { ...workspace, writable_paths: [1] },
      { workspace_id: workspace.workspace_id, label: workspace.label },
    ])
      expect(
        HarnessR3ContextStartSchema.safeParse({ ...start, workspace: malformed }).success,
      ).toBe(false);
  });

  it('accepts v4 snapshots and rejects retired protocol/snapshot versions and approval kinds', () => {
    expect<unknown>(HarnessR3SnapshotSchema.parse(v4Snapshot)).toEqual(v4Snapshot);
    expect<unknown>(
      HarnessR3ContextStartSchema.parse({ ...start, snapshot: v4Snapshot }).snapshot,
    ).toEqual(v4Snapshot);
    expect(
      HarnessR3SnapshotSchema.safeParse({
        ...v4Snapshot,
        waiting: { ...v4Snapshot.waiting, kind: 'document' },
      }).success,
    ).toBe(false);
    for (const version of [1, 2, 3]) {
      expect(HarnessR3SnapshotSchema.safeParse({ ...v4Snapshot, version }).success).toBe(false);
    }
    for (const protocol of [
      'harness/v1',
      'harness/v2',
      'harness/v3',
      'harness/v4',
      'harness/v5',
      'harness/v6',
      'harness/v7',
    ]) {
      expect(HarnessR3ContextStartSchema.safeParse({ ...start, protocol }).success).toBe(false);
    }
  });

  it('accepts bounded delta-or-complete-or-failed model steps only', () => {
    expect(HarnessModelStepSchema.parse({ type: 'delta', delta: '中文😀' })).toEqual({
      type: 'delta',
      delta: '中文😀',
    });
    for (const delta of ['', 'x'.repeat(4001)]) {
      expect(HarnessModelStepSchema.safeParse({ type: 'delta', delta }).success).toBe(false);
    }
    expect(
      HarnessModelStepSchema.parse({
        type: 'complete',
        reply: { message: { content: '中文😀', tool_calls: [] }, usage: null },
      }),
    ).toMatchObject({ type: 'complete' });
    expect(
      HarnessModelStepSchema.parse({
        type: 'failed',
        error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'capacity exhausted' },
        usage: null,
      }),
    ).toMatchObject({ type: 'failed', usage: null });
    expect(
      HarnessModelStepSchema.safeParse({
        message: { content: 'old complete reply', tool_calls: [] },
        usage: null,
      }).success,
    ).toBe(false);
  });

  it('allows trusted_context: null only for zero-tool compact_control across start, preview, and summary continuation', () => {
    const controlContext = {
      manifest: { message_ids: [] },
      summary: null,
      messages: [],
      input: { type: 'compact_control' as const },
    };
    const controlSnapshot = {
      ...v4Snapshot,
      original_manifest: controlContext.manifest,
      context: controlContext,
      tool_refs: [],
      next_call_no: 1,
      waiting: null,
      native_state: { ...v4Snapshot.native_state, units: [] },
    };
    const summary = { id: invocationId, revision: '1', text: 'summary', message_ids: [] };
    // Stage 1: initial idle compact start
    const initialControl = {
      ...start,
      trusted_context: null,
      r3_context: controlContext,
      tools: [],
      approval: null,
    };
    expect(HarnessR3ContextStartSchema.safeParse(initialControl).success).toBe(true);
    // Stage 2: compact preview (r3_context: null, context derived from snapshot)
    expect(
      HarnessR3ContextStartSchema.safeParse({
        ...initialControl,
        mode: 'measure_only',
        r3_context: null,
        snapshot: controlSnapshot,
        compact_preview: { summary, used_tokens: 12 },
      }).success,
    ).toBe(true);
    // Stage 3: summary continuation
    expect(
      HarnessR3ContextStartSchema.safeParse({
        ...initialControl,
        r3_context: { compact_summary: summary },
        snapshot: controlSnapshot,
      }).success,
    ).toBe(true);
    // User input start with trusted_context: null must be rejected
    expect(HarnessR3ContextStartSchema.safeParse({ ...start, trusted_context: null }).success).toBe(
      false,
    );
    // compact_control with tools or trusted_context must be rejected
    expect(
      HarnessR3ContextStartSchema.safeParse({
        ...initialControl,
        tools: [{ name: 'list_tasks', description: 'list', parameters: {}, risk: 'low' }],
      }).success,
    ).toBe(false);
    expect(
      HarnessR3ContextStartSchema.safeParse({
        ...initialControl,
        trusted_context: trustedContext,
      }).success,
    ).toBe(false);
  });

  it('exposes pause state on RunViewSchema while rejecting unknown fields', () => {
    const view = {
      run_id: messageId,
      conversation_id: messageId,
      execution: 'harness',
      model_selection: { state: 'legacy_unavailable' },
      status: 'paused',
      attempt_id: invocationId,
      attempt_no: 1,
      waiting: null,
      can_resume: false,
    };
    const pause = {
      pause_id: approvalId,
      reason: 'user',
      purpose: 'none',
      status: 'paused',
    } as const;
    expect(RunViewSchema.safeParse(view).success).toBe(true);
    expect(RunViewSchema.parse({ ...view, pause, can_pause: false }).pause).toEqual(pause);
    expect(RunViewSchema.safeParse({ ...view, pause: null }).success).toBe(true);
    expect(
      RunViewSchema.safeParse({ ...view, pause: { ...pause, reason: 'runtime' } }).success,
    ).toBe(true);
    expect(
      RunViewSchema.safeParse({ ...view, pause: { ...pause, unexpected: true } }).success,
    ).toBe(false);
    expect(
      RunViewSchema.safeParse({ ...view, pause: { ...pause, status: 'consumed' } }).success,
    ).toBe(false);
  });
});

describe('literal memory and v8 memory source contract', () => {
  const item = {
    memory_id: taskId,
    content: 'historical fact',
    conversation_id: approvalId,
    message_ids: [messageId],
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
  };
  const payload = { kind: 'memory_recall', items: [item], completeness: 'degraded' };
  const source = {
    kind: 'memory_source',
    recall_invocation_id: invocationId,
    memory_id: taskId,
    conversation_id: approvalId,
    message_id: messageId,
    role: 'user',
    content: 'fact',
    offset: 0,
    end: 4,
    total: 4,
    has_more: false,
  };
  const sourceObservation = {
    view: 'full',
    invocation_id: invocationId,
    tool_id: 'read_memory_source',
    result: { status: 'ok', result: source },
  };
  const sourceTool = {
    name: 'read_memory_source',
    description: 'read',
    parameters: {},
    risk: 'low',
  };

  it('accepts a manual memory without a conversation and rejects mixed provenance', () => {
    const manual = { ...item, conversation_id: null, message_ids: [] };
    expect(HarnessToolPayloadSchema.safeParse({ ...payload, items: [manual] }).success).toBe(true);
    expect(
      HarnessToolPayloadSchema.safeParse({
        ...payload,
        items: [{ ...manual, message_ids: [messageId] }],
      }).success,
    ).toBe(false);
    expect(
      HarnessToolPayloadSchema.safeParse({ ...payload, items: [{ ...item, message_ids: [] }] })
        .success,
    ).toBe(false);
  });

  it('bounds and validates memory sources and match kinds', () => {
    for (const message_ids of [
      [],
      [messageId, messageId],
      ['invalid'],
      Array(129).fill(messageId),
    ]) {
      expect(
        HarnessToolPayloadSchema.safeParse({ ...payload, items: [{ ...item, message_ids }] })
          .success,
      ).toBe(false);
    }
    expect(
      HarnessToolPayloadSchema.safeParse({ ...payload, items: [{ ...item, match: 'semantic' }] })
        .success,
    ).toBe(true);
    expect(
      HarnessToolPayloadSchema.safeParse({ ...payload, items: [{ ...item, match: 'invalid' }] })
        .success,
    ).toBe(false);
    expect(
      HarnessToolPayloadSchema.safeParse({ ...payload, items: [{ ...item, extra: true }] }).success,
    ).toBe(false);
    expect(HarnessToolPayloadSchema.safeParse({ kind: 'memory_source' }).success).toBe(false);
  });

  it('permits memory source tools and derives user input from a v4 resume snapshot', () => {
    expect(
      HarnessR3ContextStartSchema.safeParse({
        ...start,
        tools: [sourceTool],
        observations: [sourceObservation],
      }).success,
    ).toBe(true);
    const resume = {
      ...start,
      r3_context: null,
      snapshot: {
        ...v4Snapshot,
        tool_refs: [],
        next_call_no: 1,
        usage: { iterations: 1, tokens: 42 },
        waiting: null,
        native_state: { ...v4Snapshot.native_state, units: [] },
      },
      auto_compact: {
        window_tokens: 1024,
        trigger_ratio: 0.8,
        input_reserve: 32,
        output_reserve: 32,
        continuation_tokens: 64,
        continuation_iterations: 1,
      },
    };
    expect(HarnessR3ContextStartSchema.safeParse(resume).success).toBe(true);
    expect(HarnessR3ContextStartSchema.safeParse({ ...resume, snapshot: null }).success).toBe(
      false,
    );
    const compact = {
      ...resume,
      r3_context: {
        compact_summary: { id: invocationId, revision: '1', text: 'summary', message_ids: [] },
      },
    };
    expect(HarnessR3ContextStartSchema.safeParse(compact).success).toBe(true);
    expect(
      HarnessR3ContextStartSchema.safeParse({ ...compact, mode: 'measure_only' }).success,
    ).toBe(false);
  });
});
