import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  HarnessR3SnapshotSchema,
  type ContextPolicy,
  type HarnessObservation,
  type HarnessR3ContextStart,
} from '../src/platform/harness-contracts';
import { ESTIMATED_METER_REVISION } from '../src/features/model-providers/inference/model-transport.js';
import { selectDelegationToolDefinitions } from '../src/agent/tools/catalog.js';
import { DELEGATION_TOOL_IDS } from '../src/agent/tools/contracts.js';
import { bootstrapPrompts } from '../src/agent/runtime/runtime-prompts.js';
import { RuntimeState } from '../src/agent/runtime/runtime-state.js';
import { executeRuntimeLoop } from '../src/agent/runtime/runtime-loop.js';
import type { HarnessSessionOperations } from '../src/agent/runtime/session.js';

const policy: ContextPolicy = {
  revision: 'r2a/1',
  model_binding: {
    model: 'browser-test-model',
    adapter_revision: 'openai-compatible/1',
  },
  model_window_tokens: 128_000,
  reserve_tokens: 4096,
  completion_cap: 2048,
  input_meter: 'estimated',
  meter_revision: ESTIMATED_METER_REVISION,
};

function makeBrowserApprovalResumeStart(
  options: {
    approvalStatus?: 'approved' | 'rejected';
    includeBrowserTool?: boolean;
  } = {},
): {
  start: HarnessR3ContextStart;
  approvalId: string;
  clickInvocationId: string;
} {
  const approvalStatus = options.approvalStatus ?? 'approved';
  const includeBrowserTool = options.includeBrowserTool ?? true;
  const msgId = randomUUID();
  const clickInvocationId = randomUUID();
  const approvalId = randomUUID();
  const digest = 'a'.repeat(64);
  const browserTool = selectDelegationToolDefinitions(['browser_use'], [])[0]!;
  const pendingObs: HarnessObservation = {
    view: 'full',
    invocation_id: clickInvocationId,
    tool_id: 'browser_use',
    result: {
      status: 'ok',
      result: {
        kind: 'browser_approval',
        approval: {
          approval_id: approvalId,
          presentation_hash: digest,
        },
      },
    },
  };
  const clickEntries = [
    {
      role: 'assistant' as const,
      content: '',
      tool_calls: [
        {
          id: 'call-click',
          type: 'function' as const,
          function: { name: 'browser_use', arguments: '{"type":"click","ref":"v1:1"}' },
        },
      ],
    },
    {
      role: 'tool' as const,
      tool_call_id: 'call-click',
      content: JSON.stringify(pendingObs),
    },
  ];
  const snapshot = HarnessR3SnapshotSchema.parse({
    version: 4,
    original_manifest: { message_ids: [] },
    original_summary: null,
    context: {
      manifest: { message_ids: [] },
      summary: null,
      messages: [],
      input: { type: 'user', message_id: msgId, content: 'Submit the form' },
    },
    tool_refs: [clickInvocationId],
    next_call_no: 2,
    usage: { iterations: 1, tokens: 50 },
    waiting: {
      invocation_id: clickInvocationId,
      approval_id: approvalId,
    },
    native_state: {
      protected_messages: [{ role: 'user', content: 'Submit the form' }],
      history_index: 1,
      units: [
        {
          observation: pendingObs,
          entries: clickEntries,
          seen: true,
          projected: false,
        },
      ],
      hard_denied: '',
      closing_goal: false,
      pending_model: null,
    },
  });
  const start: HarnessR3ContextStart = {
    protocol: 'harness/v8',
    type: 'start',
    trusted_context: {
      version: 1,
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'server-owned',
      input_message_id: msgId,
      received_at_utc: '2026-12-24T00:00:00Z',
      request_anchor_utc: '2026-12-24T00:00:00Z',
      continuation: null,
      timezone: null,
      time_capabilities: { elapsed_revision: null, wall_rules: null },
      workspaces: [],
    },
    r3_context: null,
    tools: includeBrowserTool ? [browserTool] : [],
    context_policy: policy,
    budget: { max_iterations: 40, max_tokens: 64000 },
    snapshot,
    observations: [pendingObs],
    approval: {
      kind: 'browser',
      approval_id: approvalId,
      presentation_hash: digest,
      status: approvalStatus,
    },
  };
  return { start, approvalId, clickInvocationId };
}

function makeBaseOps(overrides: Partial<HarnessSessionOperations> = {}): HarnessSessionOperations {
  return {
    permitsBatch: async () => false,
    measureContext: async () => ({
      wire_bytes: 500,
      http_bytes: 500,
      input_meter: {
        quality: 'estimated',
        input_tokens: 100,
        meter_revision: ESTIMATED_METER_REVISION,
      },
      output_ceiling: 1024,
      limit_reason: null,
    }),
    startModel: async () => {
      throw new Error('unexpected startModel');
    },
    nextModel: async () => {
      throw new Error('unexpected nextModel');
    },
    emitDelta: async () => ({ accepted: true }),
    reserveTool: async () => {
      throw new Error('unexpected reserveTool');
    },
    reserveToolBatch: async () => {
      throw new Error('unexpected reserveToolBatch');
    },
    invokeTool: async () => {
      throw new Error('unexpected invokeTool');
    },
    readContextSource: async () => {
      throw new Error('unexpected readContextSource');
    },
    pauseProbe: async () => ({ pending: false }),
    pausePoint: async () => ({ paused: false }),
    writeSnapshot: async () => ({ checkpoint_ref: randomUUID() }),
    suspend: async () => ({ suspended: true }),
    finishGoal: async () => ({ accepted: true }),
    finish: async () => ({ accepted: true }),
    ...overrides,
  };
}

describe('P1-3 trusted runtime direct browser release', () => {
  it('executes bound release directly on approved resume with 0 extra model turns and valid snapshot v4', async () => {
    const { start, approvalId } = makeBrowserApprovalResumeStart();
    const releaseInvocationId = randomUUID();
    const order: string[] = [];
    let modelTurns = 0;
    let modelMessages: Array<{ role: string; content: string; tool_calls?: unknown[] }> = [];
    let finishGoalPayload: unknown = null;

    const ops = makeBaseOps({
      reserveTool: async (input) => {
        order.push(`reserve:${input.call_key}:${input.tool_id}:${JSON.stringify(input.args)}`);
        return { invocation_id: releaseInvocationId };
      },
      invokeTool: async (input, accept) => {
        order.push(`invoke:${input.invocation_id}:${input.tool_id}:${JSON.stringify(input.args)}`);
        accept({
          status: 'ok',
          invocationId: input.invocation_id,
          replayed: false,
          result: {
            kind: 'browser_use',
            released_approval_id: approvalId,
            result: { kind: 'released', status: 200 },
          },
        });
      },
      startModel: async (input, accept) => {
        order.push('model');
        modelTurns++;
        modelMessages = input.messages;
        accept({
          type: 'complete',
          reply: {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'finish-1',
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'completed',
                      outcomes: [
                        {
                          description: 'Submitted approved request',
                          status: 'achieved',
                          receipt_refs: [releaseInvocationId],
                        },
                      ],
                      clarification: null,
                      answer: '已放行并完成核实。',
                    }),
                  },
                },
              ],
            },
            usage: { total_tokens: 15 },
          },
        });
      },
      finishGoal: async (input) => {
        order.push('finish_goal');
        finishGoalPayload = input;
        return { accepted: true };
      },
    });

    const state = new RuntimeState(start);
    await executeRuntimeLoop(state, start, ops);

    expect(order).toEqual([
      'reserve:harness/2:browser_use:{"type":"release"}',
      `invoke:${releaseInvocationId}:browser_use:{"type":"release"}`,
      'model',
      'finish_goal',
    ]);
    expect(modelTurns).toBe(1);
    expect(finishGoalPayload).not.toBeNull();

    // Release receipt must be delivered as a standard user observationEntry (no synthetic tool_calls pair).
    const releaseObsMessage = modelMessages.find(
      (msg) => msg.role === 'user' && msg.content.includes(releaseInvocationId),
    );
    expect(releaseObsMessage).toBeDefined();
    expect(releaseObsMessage?.content).toContain('"kind":"released"');
    expect(
      modelMessages.some(
        (msg) =>
          msg.role === 'assistant' &&
          Array.isArray(msg.tool_calls) &&
          JSON.stringify(msg.tool_calls).includes('"release"'),
      ),
    ).toBe(false);

    // State snapshot after direct release must strictly pass v4 schema validation.
    const parsedSnapshot = HarnessR3SnapshotSchema.parse(state.snapshot());
    expect(parsedSnapshot.tool_refs).toHaveLength(2);
    expect(parsedSnapshot.tool_refs[1]).toBe(releaseInvocationId);
    expect(parsedSnapshot.next_call_no).toBe(3);
    expect(parsedSnapshot.waiting).toBeNull();
  });

  it('finishes immediately with TOOL_EFFECT_UNKNOWN when direct release outcome is unknown', async () => {
    const { start } = makeBrowserApprovalResumeStart();
    const releaseInvocationId = randomUUID();
    const finishes: unknown[] = [];
    let snapshots = 0;

    const ops = makeBaseOps({
      reserveTool: async () => ({ invocation_id: releaseInvocationId }),
      invokeTool: async (input, accept) => {
        accept({
          status: 'unknown',
          invocationId: input.invocation_id,
          replayed: false,
          error: { code: 'TOOL_EFFECT_UNKNOWN', message: 'release uncertain' },
        });
      },
      writeSnapshot: async () => {
        snapshots++;
        return { checkpoint_ref: randomUUID() };
      },
      finish: async (input) => {
        finishes.push(input);
        return { accepted: true };
      },
    });

    const state = new RuntimeState(start);
    await executeRuntimeLoop(state, start, ops);

    expect(snapshots).toBe(0);
    expect(finishes).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        error: expect.objectContaining({ code: 'TOOL_EFFECT_UNKNOWN' }),
      }),
    ]);
  });

  it('checkpoints failed direct releases and finishes denied audit-mode releases without checkpointing', async () => {
    for (const outcome of [
      { status: 'denied' as const, code: 'TOOL_FORBIDDEN', expectSnapshot: 0 },
      { status: 'failed' as const, code: 'BROWSER_ACTION_FAILED', expectSnapshot: 1 },
    ]) {
      const { start } = makeBrowserApprovalResumeStart();
      const releaseInvocationId = randomUUID();
      const writtenSnapshots: unknown[] = [];
      const finishes: unknown[] = [];

      const ops = makeBaseOps({
        reserveTool: async () => ({ invocation_id: releaseInvocationId }),
        invokeTool: async (input, accept) => {
          accept({
            status: outcome.status,
            invocationId: input.invocation_id,
            replayed: false,
            error: { code: outcome.code, message: 'blocked' },
          });
        },
        writeSnapshot: async (snapshot) => {
          writtenSnapshots.push(HarnessR3SnapshotSchema.parse(snapshot));
          return { checkpoint_ref: randomUUID() };
        },
        finish: async (input) => {
          finishes.push(input);
          return { accepted: true };
        },
      });

      const state = new RuntimeState(start);
      await executeRuntimeLoop(state, start, ops);

      expect(writtenSnapshots).toHaveLength(outcome.expectSnapshot);
      expect(finishes).toEqual([
        expect.objectContaining({
          outcome: 'failed',
          error: expect.objectContaining({ code: outcome.code }),
        }),
      ]);
    }
  });

  it('pauses safely without invoking release when reserveTool returns pause_requested', async () => {
    const { start } = makeBrowserApprovalResumeStart();
    let probes = 0;
    let reserveCalls = 0;
    const pausedSnapshots: unknown[] = [];
    let invokeCalls = 0;

    const ops = makeBaseOps({
      pauseProbe: async () => {
        probes++;
        return { pending: probes >= 2 };
      },
      pausePoint: async (input) => {
        pausedSnapshots.push(HarnessR3SnapshotSchema.parse(input.context));
        return { paused: true };
      },
      reserveTool: async () => {
        reserveCalls++;
        return { pause_requested: true };
      },
      invokeTool: async () => {
        invokeCalls++;
      },
    });

    const state = new RuntimeState(start);
    await executeRuntimeLoop(state, start, ops);

    expect(reserveCalls).toBe(1);
    expect(invokeCalls).toBe(0);
    expect(pausedSnapshots).toHaveLength(1);
    const pausedSnapshot = HarnessR3SnapshotSchema.parse(pausedSnapshots[0]);
    expect(
      pausedSnapshot.native_state.protected_messages.some((msg) =>
        msg.content.includes('paused before the approved browser release was dispatched'),
      ),
    ).toBe(true);
  });

  it('stops with TOOL_DENIED before reserving when browser_use is missing or permitsTool denies', async () => {
    for (const mode of ['missing-tool', 'revoked-permit'] as const) {
      const { start } = makeBrowserApprovalResumeStart({
        includeBrowserTool: mode !== 'missing-tool',
      });
      const finishes: unknown[] = [];
      let reserveCalls = 0;

      const ops = makeBaseOps({
        ...(mode === 'revoked-permit' ? { permitsTool: async () => false } : {}),
        reserveTool: async () => {
          reserveCalls++;
          return { invocation_id: randomUUID() };
        },
        finish: async (input) => {
          finishes.push(input);
          return { accepted: true };
        },
      });

      const state = new RuntimeState(start);
      await executeRuntimeLoop(state, start, ops);

      expect(reserveCalls).toBe(0);
      expect(finishes).toEqual([
        expect.objectContaining({
          outcome: 'failed',
          error: expect.objectContaining({ code: 'TOOL_DENIED' }),
        }),
      ]);
    }
  });

  it('finishes with APPROVAL_rejected and makes 0 reserve/invoke/model calls on rejected approval', async () => {
    const { start } = makeBrowserApprovalResumeStart({ approvalStatus: 'rejected' });
    const finishes: unknown[] = [];

    const ops = makeBaseOps({
      finish: async (input) => {
        finishes.push(input);
        return { accepted: true };
      },
    });

    const state = new RuntimeState(start);
    await executeRuntimeLoop(state, start, ops);

    expect(finishes).toEqual([
      expect.objectContaining({
        outcome: 'failed',
        error: expect.objectContaining({ code: 'APPROVAL_rejected' }),
      }),
    ]);
  });

  it('updates browser_use tool catalog & prompts to stop instructing model to call release while keeping ordinary chat unchanged', () => {
    const browserTool = selectDelegationToolDefinitions(['browser_use'], [])[0]!;
    expect(browserTool.description).not.toContain('next call is exactly {"type":"release"}');
    expect(browserTool.description).toContain('trusted runtime');

    const { start } = makeBrowserApprovalResumeStart();
    const browserPrompts = bootstrapPrompts(start, new Set(['browser_use']))
      .map((m) => m.content)
      .join('\n');
    expect(browserPrompts).toContain('trusted runtime');

    const ordinaryPrompts = bootstrapPrompts(start, new Set(DELEGATION_TOOL_IDS))
      .map((m) => m.content)
      .join('\n');
    expect(ordinaryPrompts).not.toContain('browser_use');
    expect(ordinaryPrompts).not.toContain('held action');
  });
});
