import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Pool } from 'pg';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  DocumentApprovalReceiptSchema,
  type GoalResult,
  type HarnessModelInput,
  type HarnessModelStep,
  type HarnessR3ContextStart,
  type HarnessR3Snapshot,
  type HarnessUsage,
  type WorkspaceSummary,
} from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { withTransaction } from '../../src/db/transaction.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import type {
  ConversationDeps,
  RunContext,
  StartResult,
} from '../../src/agent/execution/contracts.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { resumeConversationRun } from '../../src/agent/run/run-actions.js';
import {
  createHarnessSession as createAuthoritySession,
  type HarnessSession,
} from '../../src/agent/runtime/session.js';
export { createAuthoritySession };
import { createTaskApproval } from '../../src/features/approvals/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import type { SeededSession } from '../../src/features/identity/session/seed.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';
import { executeReadOnlyInvocation } from '../../src/agent/tools/invocations/invocations.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { readRunContextSource } from '../../src/agent/tools/invocations/context-query.js';
import { readWorkspaceFile } from '../../src/features/workspaces/read/files.js';
import { DELEGATION_TOOL_IDS } from '../../src/agent/tools/contracts.js';

const maybe = databaseUrl ? describe : describe.skip;
export const idReply = z.object({ invocation_id: z.string().uuid() });
export const checkpointReply = z.object({ checkpoint_ref: z.string().uuid() });
export const documentProposalReply = z.object({
  status: z.literal('ok'),
  result: z.object({
    kind: z.literal('document_approval'),
    approval: DocumentApprovalReceiptSchema,
  }),
});
export const timeContext = loadTimeContext('fixture-v1');

export type SessionOp =
  | ({ type: 'model'; model_ref: string } & HarnessModelInput)
  | ({ type: 'measure_context' } & HarnessModelInput)
  | { type: 'model_next'; model_ref: string }
  | { type: 'reserve'; call_key: string; tool_id: string; args: Record<string, unknown> }
  | { type: 'invoke'; invocation_id: string; tool_id: string; args: Record<string, unknown> }
  | { type: 'snapshot'; context: HarnessR3Snapshot }
  | { type: 'suspend'; checkpoint_ref: string; invocation_id: string; approval_id: string }
  | { type: 'answer'; delta: string }
  | { type: 'finish_goal'; goal_result: GoalResult; usage: HarnessUsage }
  | {
      type: 'finish';
      outcome: 'done' | 'failed' | 'cancelled';
      usage: HarnessUsage;
      error?: { code: string; message: string };
    };

export function doneGoal(answer: string, receipt_refs: string[] = []): GoalResult {
  return {
    status: 'completed',
    outcomes: [{ description: '完成回复', status: 'achieved', receipt_refs }],
    clarification: null,
    answer,
  };
}

function startR3Context(start: HarnessR3ContextStart) {
  if (start.r3_context && 'manifest' in start.r3_context) return start.r3_context;
  if (start.snapshot) return start.snapshot.context;
  throw new Error('harness/v8 start context missing');
}

export function startMessages(start: HarnessR3ContextStart) {
  const ctx = startR3Context(start);
  return [
    ...ctx.messages,
    ...(ctx.input.type === 'user'
      ? [{ message_id: ctx.input.message_id, role: 'user' as const, content: ctx.input.content }]
      : []),
  ];
}

export function makeV4Snapshot(
  start: HarnessR3ContextStart,
  overrides: Partial<HarnessR3Snapshot> = {},
): HarnessR3Snapshot {
  const ctx = startR3Context(start);
  return {
    version: 4,
    original_manifest: ctx.manifest,
    original_summary: ctx.summary ? { id: ctx.summary.id, revision: ctx.summary.revision } : null,
    context: ctx,
    tool_refs: [],
    next_call_no: 1,
    usage: { iterations: 0, tokens: 0 },
    waiting: null,
    native_state: {
      protected_messages: [],
      history_index: 0,
      units: [],
      hard_denied: '',
      closing_goal: false,
      pending_model: null,
    },
    ...overrides,
  };
}

async function captureReply<T>(
  run: (accept: (reply: T) => undefined) => Promise<void>,
): Promise<T> {
  let received!: T;
  await run((reply) => {
    received = reply;
    return undefined;
  });
  return received;
}

export async function dispatchOperation(
  authority: HarnessSession,
  op: SessionOp,
): Promise<unknown> {
  switch (op.type) {
    case 'model':
      return captureReply((accept) =>
        authority.operations.startModel(
          {
            model_ref: op.model_ref,
            messages: op.messages,
            remaining_tokens: op.remaining_tokens,
            max_output_tokens: op.max_output_tokens,
          },
          accept,
        ),
      );
    case 'measure_context':
      return authority.operations.measureContext({
        messages: op.messages,
        remaining_tokens: op.remaining_tokens,
        max_output_tokens: op.max_output_tokens,
      });
    case 'model_next':
      return captureReply((accept) => authority.operations.nextModel(op.model_ref, accept));
    case 'reserve':
      return authority.operations.reserveTool({
        call_key: op.call_key,
        tool_id: op.tool_id,
        args: op.args,
      });
    case 'invoke':
      return captureReply((accept) =>
        authority.operations.invokeTool(
          { invocation_id: op.invocation_id, tool_id: op.tool_id, args: op.args },
          accept,
        ),
      );
    case 'snapshot':
      return authority.operations.writeSnapshot(op.context);
    case 'suspend':
      return authority.operations.suspend({
        checkpoint_ref: op.checkpoint_ref,
        invocation_id: op.invocation_id,
        approval_id: op.approval_id,
      });
    case 'answer':
      return authority.operations.emitDelta(op.delta);
    case 'finish_goal':
      return authority.operations.finishGoal({
        goal_result: op.goal_result,
        usage: op.usage,
      });
    case 'finish':
      return authority.operations.finish({
        outcome: op.outcome,
        usage: op.usage,
        error: op.error,
      });
  }
}

export interface Fixture {
  actor: SeededSession;
  started: StartResult;
  context: RunContext & { userMessageId: string };
  events: ThreadEvent[];
  session: V8HarnessSession;
  frame(request: SessionOp): Promise<unknown>;
}
export interface WaitingFixture extends Fixture {
  root: string;
  summary: WorkspaceSummary;
  readInvocationId: string;
  invocationId: string;
  receipt: z.infer<typeof DocumentApprovalReceiptSchema>;
  approvalId: string;
  snapshot: HarnessR3Snapshot;
  checkpointId: string;
}

export type V8HarnessSession = Omit<HarnessSession, 'start'> & {
  start: HarnessR3ContextStart;
  call(request: SessionOp): Promise<unknown>;
};

// Drive each session as the in-process runtime does: obtain a safe-point permit
// immediately before each action that consumes one, then invoke typed operations.
export const authoritySessions = new WeakMap<HarnessSession, HarnessSession>();
export async function createHarnessSession(
  ...args: Parameters<typeof createAuthoritySession>
): Promise<V8HarnessSession> {
  const authority = await createAuthoritySession(...args);
  if (authority.start.protocol !== HARNESS_CONTEXT_PROTOCOL_VERSION)
    throw new Error('harness/v8 protocol expected');
  const session: V8HarnessSession = {
    ...authority,
    start: authority.start,
    async call(request) {
      if (
        request.type === 'model' ||
        request.type === 'reserve' ||
        request.type === 'finish_goal' ||
        (request.type === 'finish' && request.outcome === 'done')
      ) {
        await probe(authority);
      }
      return dispatchOperation(authority, request);
    },
  };
  authoritySessions.set(session, authority);
  return session;
}

export async function readUnit(
  pool: IntegrationDatabase['pool'],
  context: RunContext,
  invocationId: string,
): Promise<HarnessR3Snapshot['native_state']['units'][number]> {
  const observation = await withTransaction(pool, (client) =>
    readRunContextSource(client, context, invocationId, 'full'),
  );
  return { entries: [], observation, seen: true, projected: false };
}

export async function probe(session: HarnessSession): Promise<void> {
  expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
}

function buildAuthorityHelpers(state: {
  get database(): IntegrationDatabase;
  get deps(): ConversationDeps;
  createdDirs: string[];
}) {
  const { createdDirs } = state;
  function modelDeps(answer: string): ConversationDeps {
    return controlledModelDeps({
      ...state.deps,
      harness: {
        ...state.deps.harness!,
        model: async function* () {
          yield { type: 'delta', delta: answer };
          yield {
            type: 'complete',
            reply: { message: { content: answer, tool_calls: [] }, usage: null },
          };
        },
      } satisfies HarnessServices,
    });
  }
  async function fresh(modelAnswer = 'answer'): Promise<Fixture> {
    const actor = await seedSession(state.database.pool, {});
    await configureTestModel(state.database.pool, actor.userId, 'authority-test-model');
    const started = await startConversationRun(
      state.deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(state.database.pool, actor.userId),
        execution: 'harness',
        raw_text: '2027-11-02 09:20 提醒我喝水',
        confirmed_timezone: 'Asia/Shanghai',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context?.userMessageId) throw new Error('fresh user context missing');
    const context = { ...started.context, userMessageId: started.context.userMessageId };
    const events: ThreadEvent[] = [];
    const session = await createHarnessSession(
      modelDeps(modelAnswer),
      context,
      async (event) => {
        events.push(event);
        return true;
      },
      new AbortController().signal,
    );
    function frame(request: SessionOp): Promise<unknown> {
      return session.call(request);
    }
    return { actor, started, context, events, session, frame };
  }
  function request<T extends SessionOp['type']>(
    type: T,
    value: T extends 'model' ? HarnessModelInput : Omit<Extract<SessionOp, { type: T }>, 'type'>,
  ): Extract<SessionOp, { type: T }> {
    return (type === 'model'
      ? { type, model_ref: randomUUID(), ...value }
      : { type, ...value }) as unknown as Extract<SessionOp, { type: T }>;
  }
  async function beginModelAnswer(
    session: V8HarnessSession,
    context: RunContext,
    delta: string,
  ): Promise<string> {
    const previousTokens = session.start.snapshot?.usage.tokens;
    const model = request('model', {
      messages: startMessages(session.start).map(({ role, content }) => ({ role, content })),
      remaining_tokens: previousTokens === null ? null : context.maxTokens - (previousTokens ?? 0),
      max_output_tokens: context.contextPolicy!.completion_cap,
    });
    expect(await session.call(model)).toEqual({ type: 'delta', delta });
    return model.model_ref;
  }
  async function acceptModelAnswer(
    fixture: Pick<Fixture, 'session' | 'context' | 'frame'>,
    delta: string,
  ): Promise<void> {
    const modelRef = await beginModelAnswer(fixture.session, fixture.context, delta);
    await fixture.frame(request('answer', { delta }));
    expect(await fixture.frame(request('model_next', { model_ref: modelRef }))).toMatchObject({
      type: 'complete',
      reply: { message: { content: delta, tool_calls: [] }, usage: null },
    });
  }
  async function invoke(
    fixture: Fixture,
    toolId = 'list_tasks',
    args: Record<string, unknown> = {},
    callKey = 'harness/1',
  ) {
    const reserved = idReply.parse(
      await fixture.frame(request('reserve', { call_key: callKey, tool_id: toolId, args })),
    );
    const outcome = await fixture.frame(
      request('invoke', { invocation_id: reserved.invocation_id, tool_id: toolId, args }),
    );
    return { invocationId: reserved.invocation_id, outcome };
  }
  async function waiting(): Promise<WaitingFixture> {
    const root = await mkdtemp(join(tmpdir(), 'along-run-waiting-'));
    createdDirs.push(root);
    const actor = await seedSession(state.database.pool, {});
    await configureTestModel(state.database.pool, actor.userId, 'authority-test-model');
    const summary: WorkspaceSummary = {
      workspace_id: 'history',
      label: 'Original managed project',
      readable_paths: ['brief.txt'],
      writable_paths: ['brief.txt'],
    };
    await writeFile(join(root, 'brief.txt'), 'Original brief.\n');
    await configureWorkspaceRegistry([{ ...summary, owner_id: actor.userId, root }]);
    const started = await startConversationRun(
      state.deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(state.database.pool, actor.userId),
        execution: 'harness',
        workspace_ids: [summary.workspace_id],
        raw_text: 'Replace Original with Updated in the brief.',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context?.userMessageId) throw new Error('waiting user context missing');
    const context = { ...started.context, userMessageId: started.context.userMessageId };
    const events: ThreadEvent[] = [];
    const session = await createHarnessSession(
      state.deps,
      context,
      async (event) => {
        events.push(event);
        return true;
      },
      new AbortController().signal,
    );
    function frame(op: SessionOp): Promise<unknown> {
      return session.call(op);
    }
    const fixture: Fixture = { actor, started, context, events, session, frame };
    const readArgs = { workspace_id: summary.workspace_id, path: 'brief.txt' };
    const read = idReply.parse(
      await frame(
        request('reserve', { call_key: 'harness/1', tool_id: 'workspace_read', args: readArgs }),
      ),
    );
    const grant = context.workspaceGrants![0]!;
    await executeReadOnlyInvocation(
      state.database.pool,
      { ...context, workspaceGrant: grant },
      { invocationId: read.invocation_id, toolId: 'workspace_read', args: readArgs },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(actor.userId, grant, 'brief.txt')),
          workspace_id: grant.workspace_id,
        },
      }),
    );
    const proposeArgs = {
      read_invocation_id: read.invocation_id,
      change: { kind: 'literal', old_text: 'Original', new_text: 'Updated' },
    };
    const invoked = await invoke(fixture, 'workspace_propose_replace', proposeArgs, 'harness/2');
    const receipt = documentProposalReply.parse(invoked.outcome).result.approval;
    const approvalId = receipt.approval_id;
    const units = await Promise.all([
      readUnit(state.database.pool, context, read.invocation_id),
      readUnit(state.database.pool, context, invoked.invocationId),
    ]);
    const snapshot = makeV4Snapshot(session.start, {
      tool_refs: [read.invocation_id, invoked.invocationId],
      next_call_no: 3,
      usage: { iterations: 0, tokens: 0 },
      waiting: { invocation_id: invoked.invocationId, approval_id: approvalId },
      native_state: {
        protected_messages: [],
        history_index: 0,
        units,
        hard_denied: '',
        closing_goal: false,
        pending_model: null,
      },
    });
    const checkpoint = checkpointReply.parse(
      await frame(request('snapshot', { context: snapshot })),
    );
    await frame(
      request('suspend', {
        checkpoint_ref: checkpoint.checkpoint_ref,
        invocation_id: invoked.invocationId,
        approval_id: approvalId,
      }),
    );
    return {
      ...fixture,
      root,
      summary,
      readInvocationId: read.invocation_id,
      invocationId: invoked.invocationId,
      receipt,
      approvalId,
      snapshot,
      checkpointId: checkpoint.checkpoint_ref,
    };
  }
  async function legacyWaiting(
    usage: HarnessUsage = { iterations: 1, tokens: null },
    allowlist: readonly string[] = [...DELEGATION_TOOL_IDS, 'historical_unknown_tool'],
    invalidHistoricalReference = false,
  ) {
    const source = await fresh();
    const runId = randomUUID();
    const attemptId = randomUUID();
    // Insert pre-policy storage directly; immutable authority is never rewritten.
    await state.database.pool.query(
      `WITH legacy AS (
        INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
          budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
        SELECT $2,owner_id,conversation_id,agent_revision,mode,'running',
          budget_max_iterations,budget_max_tokens,execution,$4::jsonb,frozen_context-'execution_profile'-'authorization_revision'-'trustedExecutionContext',input_message_id
        FROM agent_runs WHERE id=$1 RETURNING id,owner_id
      ) INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status)
        SELECT $3,owner_id,id,1,'running' FROM legacy`,
      [source.context.runId, runId, attemptId, JSON.stringify(allowlist)],
    );
    const {
      executionProfile: _executionProfile,
      authorizationRevision: _authorizationRevision,
      ...legacyContext
    } = source.context;
    void _executionProfile;
    void _authorizationRevision;
    const context = { ...legacyContext, runId, attemptId, allowlist: [...allowlist] };
    const inboundKey = randomUUID();
    await state.database.pool.query(
      `INSERT INTO conversation_idempotency(owner_id,idempotency_key,request_hash,
        conversation_id,run_id,user_message_id,expires_at)
       SELECT owner_id,$2,request_hash,conversation_id,$3,user_message_id,expires_at
       FROM conversation_idempotency WHERE run_id=$1`,
      [source.context.runId, inboundKey, runId],
    );
    const invocationId = randomUUID();
    const approvalId = await withTransaction(state.database.pool, async (client) => {
      const approval = await createTaskApproval(client, {
        ownerId: context.ownerId,
        conversationId: context.conversationId,
        originalText: context.inputText,
        wallTime: '2027-11-02T09:20:00',
        timezoneId: 'Asia/Shanghai',
        fold: 0,
        foldChoice: 'none',
        offsetSeconds: 28800,
        fireAtUtc: '2027-11-02T01:20:00Z',
        tzdbVersion: timeContext.tzdb_version,
      });
      const acceptedResult = {
        status: 'ok',
        result: { kind: 'approval', approval: { approvalId: approval.approvalId } },
      };
      await client.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
          first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
          frozen_context,state,outcome_kind,result_version,approval_id,accepted_result,
          accepted_attempt_id,accepted_request_id,accepted_at)
         VALUES($1,$2,$3,$4,'harness/1',$5,$6,'propose_task',repeat('0',64),2,'local',
          '{}'::jsonb,'completed','approval_pending',1,$7,$8::jsonb,$5,$6,now())`,
        [
          invocationId,
          context.ownerId,
          context.conversationId,
          runId,
          attemptId,
          context.requestId,
          approval.approvalId,
          JSON.stringify(acceptedResult),
        ],
      );
      return approval.approvalId;
    });
    const snapshot = {
      version: 2 as const,
      message_refs: [context.userMessageId],
      tool_refs: [invocationId],
      next_call_no: 2,
      usage,
      waiting: { invocation_id: invocationId, approval_id: approvalId },
    };
    const checkpointId = randomUUID();
    await state.database.pool.query(
      `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,payload,stream_protocol_version)
       VALUES($1,$2,$3,1,'harness_snapshot',$4::jsonb,'harness/v2')`,
      [
        checkpointId,
        context.ownerId,
        attemptId,
        JSON.stringify(
          invalidHistoricalReference
            ? { ...snapshot, version: 1, tool_refs: [randomUUID()] }
            : snapshot,
        ),
      ],
    );
    await state.database.pool.query(
      `UPDATE agent_runs SET status='suspended_approval',waiting_checkpoint_id=$2,
       waiting_invocation_id=$3,waiting_approval_id=$4 WHERE id=$1`,
      [runId, checkpointId, invocationId, approvalId],
    );
    await state.database.pool.query(
      "UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1",
      [attemptId],
    );
    return { actor: source.actor, context, approvalId, checkpointId, inboundKey, snapshot };
  }
  async function scriptedModel(steps: (HarnessModelStep | HarnessModelStep[])[]) {
    const fixture = await fresh();
    let calls = 0;
    const session = await createHarnessSession(
      controlledModelDeps({
        ...state.deps,
        harness: {
          ...state.deps.harness!,
          model: async function* () {
            const step = steps[calls++];
            if (!step) throw new Error('unexpected extra provider request');
            if (Array.isArray(step)) yield* step;
            else yield step;
          },
        } satisfies HarnessServices,
      }),
      fixture.context,
      async (event) => {
        fixture.events.push(event);
        return true;
      },
      new AbortController().signal,
    );
    const frame = (remaining_tokens: number | null, type: 'model' | 'measure_context' = 'model') =>
      request(type, {
        messages: [{ role: 'user', content: fixture.context.inputText }],
        remaining_tokens,
        max_output_tokens: 512,
      });
    const snapshot = (iterations: number, tokens: number | null): HarnessR3Snapshot =>
      makeV4Snapshot(session.start, { usage: { iterations, tokens } });
    return { ...fixture, session, frame, snapshot, calls: () => calls };
  }
  async function workspaceWaiting() {
    const f = await waiting();
    return {
      actor: f.actor,
      root: f.root,
      summary: f.summary,
      context: f.context,
      session: f.session,
      receipt: f.receipt,
      checkpoint: { checkpoint_ref: f.checkpointId },
    };
  }
  async function revokeWorkspace(
    fixture: { actor: SeededSession; root: string; summary: WorkspaceSummary },
    mode: 'removed' | 'changed',
  ) {
    await configureWorkspaceRegistry(
      mode === 'removed'
        ? []
        : [
            {
              ...fixture.summary,
              label: 'Replacement registration, not historical authority',
              readable_paths: ['replacement.txt'],
              writable_paths: [],
              owner_id: fixture.actor.userId,
              root: fixture.root,
            },
          ],
    );
  }
  async function resume(
    fixture: Pick<WaitingFixture, 'actor' | 'context' | 'checkpointId'>,
    key: string = randomUUID(),
  ) {
    return resumeConversationRun(
      state.deps,
      fixture.actor.userId,
      fixture.context.conversationId,
      fixture.context.runId,
      randomUUID(),
      { checkpoint_id: fixture.checkpointId, idempotency_key: key },
    );
  }
  async function blocked(pool: Pool, blockerPid: number, count = 1) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const result = await pool.query<{ n: number }>(
        `WITH RECURSIVE blocked AS (
          SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
          UNION SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid=ANY(pg_blocking_pids(a.pid))
        ) SELECT count(DISTINCT pid)::int AS n FROM blocked`,
        [blockerPid],
      );
      if ((result.rows[0]?.n ?? 0) >= count) return;
    }
    throw new Error('expected real PostgreSQL lock wait was not observed');
  }
  return {
    get database() {
      return state.database;
    },
    get deps() {
      return state.deps;
    },
    createdDirs,
    modelDeps,
    fresh,
    request,
    beginModelAnswer,
    acceptModelAnswer,
    invoke,
    waiting,
    legacyWaiting,
    scriptedModel,
    workspaceWaiting,
    revokeWorkspace,
    resume,
    blocked,
  };
}

export type AuthoritySuiteContext = ReturnType<typeof buildAuthorityHelpers>;

export function defineAuthoritySuite(
  title: string,
  register: (ctx: AuthoritySuiteContext) => void,
) {
  maybe(title, () => {
    let database: IntegrationDatabase;
    let deps: ConversationDeps;
    beforeAll(async () => {
      database = await createIntegrationDatabase();
      deps = controlledModelDeps({
        pool: database.pool,
        timeContext,
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'authority-test-model' }),
          model: async function* () {
            yield { type: 'delta', delta: 'answer' };
            yield {
              type: 'complete',
              reply: { message: { content: 'answer', tool_calls: [] }, usage: null },
            };
          },
        } satisfies HarnessServices,
      });
    });
    const createdDirs: string[] = [];
    afterAll(async () => {
      await configureWorkspaceRegistry([]);
      await Promise.all(createdDirs.map((dir) => rm(dir, { recursive: true, force: true })));
      await database?.close();
    });

    register(
      buildAuthorityHelpers({
        get database() {
          return database;
        },
        get deps() {
          return deps;
        },
        createdDirs,
      }),
    );
  });
}
