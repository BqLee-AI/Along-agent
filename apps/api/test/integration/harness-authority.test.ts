import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expectApplicationRejection } from '../helpers/application-error.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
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
import { ApplicationError } from '../../src/platform/errors.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { getConversationRuns } from '../../src/features/conversations/history/history-service.js';
import {
  createContextPolicy,
  readRunContextPolicy,
} from '../../src/features/conversations/public.js';
import type {
  ConversationDeps,
  RunContext,
  StartResult,
} from '../../src/agent/execution/contracts.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import {
  cancelConversationRun,
  getRunView,
  inspectReleaseWaiting,
  resumeConversationRun,
} from '../../src/agent/run/run-actions.js';
import { stopReleaseWaiting } from '../../src/agent/run/maintenance/release-stop.js';
import {
  createHarnessSession as createAuthoritySession,
  type HarnessSession,
} from '../../src/agent/runtime/session.js';
import {
  listRunEvents,
  listConversationEvents,
} from '../../src/features/conversations/run/checkpoints.js';
import { lockRun } from '../../src/features/conversations/run/repository.js';
import { rejectApproval } from '../../src/features/approvals/reminder/confirm.js';
import { createTaskApproval } from '../../src/features/approvals/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  confirmDocumentApproval,
  rejectDocumentApproval,
} from '../../src/agent/run/approvals/document-decision.js';
import { readDocumentApprovalDetail } from '../../src/features/approvals/document/document-service.js';
import { readRunDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import {
  deleteProvider,
  isRunSelectionUsable,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import type { SeededSession } from '../../src/features/identity/session/seed.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';
import {
  executeLocalInvocation,
  executeNonTransactionalInvocation,
  reserveInvocation,
  ToolExecutionError,
  executeReadOnlyInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import * as gateway from '../../src/agent/tools/gateway.js';
import { appendEvent } from '../../src/features/conversations/run/run-state.js';
import { readSnapshot } from '../../src/agent/runtime/restore-snapshot.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../../src/features/workspaces/public.js';
import { freezeR3Context } from '../../src/features/conversations/compact/r3-context.js';
import { readRunContextSource } from '../../src/agent/tools/invocations/context-query.js';
import { readWorkspaceFile } from '../../src/features/workspaces/read/files.js';
import { assertToolRunBinding } from '../../src/features/conversations/run/tool-binding.js';
import { DELEGATION_TOOL_IDS } from '../../src/agent/tools/contracts.js';

const maybe = databaseUrl ? describe : describe.skip;
const idReply = z.object({ invocation_id: z.string().uuid() });
const checkpointReply = z.object({ checkpoint_ref: z.string().uuid() });
const documentProposalReply = z.object({
  status: z.literal('ok'),
  result: z.object({
    kind: z.literal('document_approval'),
    approval: DocumentApprovalReceiptSchema,
  }),
});
const timeContext = loadTimeContext('fixture-v1');

type SessionOp =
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

function doneGoal(answer: string, receipt_refs: string[] = []): GoalResult {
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

function startMessages(start: HarnessR3ContextStart) {
  const ctx = startR3Context(start);
  return [
    ...ctx.messages,
    ...(ctx.input.type === 'user'
      ? [{ message_id: ctx.input.message_id, role: 'user' as const, content: ctx.input.content }]
      : []),
  ];
}

function makeV4Snapshot(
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

async function dispatchOperation(authority: HarnessSession, op: SessionOp): Promise<unknown> {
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

interface Fixture {
  actor: SeededSession;
  started: StartResult;
  context: RunContext & { userMessageId: string };
  events: ThreadEvent[];
  session: V8HarnessSession;
  frame(request: SessionOp): Promise<unknown>;
}
interface WaitingFixture extends Fixture {
  root: string;
  summary: WorkspaceSummary;
  readInvocationId: string;
  invocationId: string;
  receipt: z.infer<typeof DocumentApprovalReceiptSchema>;
  approvalId: string;
  snapshot: HarnessR3Snapshot;
  checkpointId: string;
}

type V8HarnessSession = Omit<HarnessSession, 'start'> & {
  start: HarnessR3ContextStart;
  call(request: SessionOp): Promise<unknown>;
};

// Drive each session as the in-process runtime does: obtain a safe-point permit
// immediately before each action that consumes one, then invoke typed operations.
const authoritySessions = new WeakMap<HarnessSession, HarnessSession>();
async function createHarnessSession(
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

async function readUnit(
  pool: IntegrationDatabase['pool'],
  context: RunContext,
  invocationId: string,
): Promise<HarnessR3Snapshot['native_state']['units'][number]> {
  const observation = await withTransaction(pool, (client) =>
    readRunContextSource(client, context, invocationId, 'full'),
  );
  return { entries: [], observation, seen: true, projected: false };
}

async function probe(session: HarnessSession): Promise<void> {
  expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
}

maybe('harness durable authority against PostgreSQL', () => {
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

  function modelDeps(answer: string): ConversationDeps {
    return controlledModelDeps({
      ...deps,
      harness: {
        ...deps.harness!,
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
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'authority-test-model');
    const started = await startConversationRun(
      deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, actor.userId),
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
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'authority-test-model');
    const summary: WorkspaceSummary = {
      workspace_id: 'history',
      label: 'Original managed project',
      readable_paths: ['brief.txt'],
      writable_paths: ['brief.txt'],
    };
    await writeFile(join(root, 'brief.txt'), 'Original brief.\n');
    await configureWorkspaceRegistry([{ ...summary, owner_id: actor.userId, root }]);
    const started = await startConversationRun(
      deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, actor.userId),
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
      deps,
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
      database.pool,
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
      readUnit(database.pool, context, read.invocation_id),
      readUnit(database.pool, context, invoked.invocationId),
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
    await database.pool.query(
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
    await database.pool.query(
      `INSERT INTO conversation_idempotency(owner_id,idempotency_key,request_hash,
        conversation_id,run_id,user_message_id,expires_at)
       SELECT owner_id,$2,request_hash,conversation_id,$3,user_message_id,expires_at
       FROM conversation_idempotency WHERE run_id=$1`,
      [source.context.runId, inboundKey, runId],
    );
    const invocationId = randomUUID();
    const approvalId = await withTransaction(database.pool, async (client) => {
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
    await database.pool.query(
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
    await database.pool.query(
      `UPDATE agent_runs SET status='suspended_approval',waiting_checkpoint_id=$2,
       waiting_invocation_id=$3,waiting_approval_id=$4 WHERE id=$1`,
      [runId, checkpointId, invocationId, approvalId],
    );
    await database.pool.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1", [
      attemptId,
    ]);
    return { actor: source.actor, context, approvalId, checkpointId, inboundKey, snapshot };
  }
  async function scriptedModel(steps: (HarnessModelStep | HarnessModelStep[])[]) {
    const fixture = await fresh();
    let calls = 0;
    const session = await createHarnessSession(
      controlledModelDeps({
        ...deps,
        harness: {
          ...deps.harness!,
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
    key = randomUUID(),
  ) {
    return resumeConversationRun(
      deps,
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

  it('reconstructs trusted input/grant/limits and rejects owner, cross-Run, and unknown-tool references without effects', async () => {
    const first = await fresh();
    const other = await fresh();
    const forged = await createHarnessSession(
      deps,
      {
        ...first.context,
        inputText: 'injected',
        allowlist: ['arbitrary_effect'],
        maxTokens: 999999,
      },
      async () => true,
      new AbortController().signal,
    );
    expect(startMessages(forged.start)[0]?.content).toBe(first.context.inputText);
    expect(forged.start.tools.map((tool) => tool.name)).not.toContain('arbitrary_effect');
    expect(forged.start.budget.max_tokens).toBe(8000);
    await expect(
      createHarnessSession(
        deps,
        { ...first.context, ownerId: other.actor.userId },
        async () => true,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    const reserved = idReply.parse(
      await other.frame(
        request('reserve', { call_key: 'harness/1', tool_id: 'list_tasks', args: {} }),
      ),
    );
    await expect(
      first.frame(
        request('invoke', {
          invocation_id: reserved.invocation_id,
          tool_id: 'list_tasks',
          args: {},
        }),
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      first.frame(
        request('reserve', { call_key: 'harness/1', tool_id: 'arbitrary_effect', args: {} }),
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM approvals WHERE owner_id=$1', [
          first.actor.userId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
    await database.pool.query("UPDATE users SET status='disabled' WHERE id=$1", [
      first.actor.userId,
    ]);
    await expect(
      first.frame(request('answer', { delta: 'not authorized' })),
    ).rejects.toBeInstanceOf(ApplicationError);
    expect(await listRunEvents(database.pool, first.actor.userId, first.context.runId)).toEqual([]);
  });

  it('freezes visible message references when a new Run is accepted, before execution or later backdated messages', async () => {
    const first = await fresh('accepted first answer');
    await acceptModelAnswer(first, 'accepted first answer');
    expect(
      await first.frame(
        request('finish_goal', {
          goal_result: doneGoal('accepted first answer'),
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    const second = await startConversationRun(
      deps,
      first.actor.userId,
      randomUUID(),
      {
        execution: 'harness',
        conversation_id: first.context.conversationId,
        raw_text: 'What did you just say?',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!second.context?.userMessageId) throw new Error('second accepted user context missing');
    const lateId = randomUUID();
    await database.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at)
       VALUES ($1,$2,$3,'assistant','late visible content',now()-interval '1 day')`,
      [lateId, first.actor.userId, first.context.conversationId],
    );
    const session = await createHarnessSession(
      deps,
      second.context,
      async () => true,
      new AbortController().signal,
    );
    expect(startMessages(session.start).map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: first.context.inputText },
      { role: 'assistant', content: 'accepted first answer' },
      { role: 'user', content: second.context.inputText },
    ]);
    const snapshot = makeV4Snapshot(session.start);
    await session.call(request('snapshot', { context: snapshot }));
    const baseCtx = snapshot.context;
    const historyIds = baseCtx.manifest.message_ids;
    for (const tampered of [
      {
        ...snapshot,
        original_manifest: { message_ids: [] },
        context: { ...baseCtx, manifest: { message_ids: [] }, messages: [] },
      },
      {
        ...snapshot,
        original_manifest: { message_ids: [lateId, ...historyIds] },
        context: {
          ...baseCtx,
          manifest: { message_ids: [lateId, ...historyIds] },
          messages: [
            { message_id: lateId, role: 'assistant' as const, content: 'late visible content' },
            ...baseCtx.messages,
          ],
        },
      },
      {
        ...snapshot,
        original_manifest: { message_ids: [...historyIds].reverse() },
        context: {
          ...baseCtx,
          manifest: { message_ids: [...historyIds].reverse() },
          messages: [...baseCtx.messages].reverse(),
        },
      },
    ])
      await expect(
        session.call(
          request('snapshot', {
            context: tampered,
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  });

  it('resumes a bound Run with only its frozen input even after later visible turns', async () => {
    const fixture = await waiting();
    const laterText = 'A later turn must not join the old approval context.';
    await expect(
      startConversationRun(
        deps,
        fixture.actor.userId,
        randomUUID(),
        {
          execution: 'harness',
          conversation_id: fixture.context.conversationId,
          raw_text: laterText,
          idempotency_key: randomUUID(),
        },
        null,
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await database.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content)
       VALUES (gen_random_uuid(),$1,$2,'user',$3)`,
      [fixture.actor.userId, fixture.context.conversationId, laterText],
    );
    await confirmDocumentApproval(deps, fixture.actor.userId, fixture.approvalId, {
      presentation_hash: fixture.receipt.presentation_hash,
      seen_content: fixture.receipt.preview.body,
      idempotency_key: randomUUID(),
    });
    const resumed = await resume(fixture);
    if (!resumed.context) throw new Error('resumed context missing');
    const session = await createHarnessSession(
      deps,
      resumed.context,
      async () => true,
      new AbortController().signal,
    );
    expect(startMessages(session.start)).toEqual([
      {
        message_id: fixture.context.userMessageId,
        role: 'user',
        content: fixture.context.inputText,
      },
    ]);
    expect(session.start.snapshot?.original_manifest.message_ids).toEqual([]);
    expect(session.start.approval).toMatchObject({
      kind: 'document',
      approval_id: fixture.approvalId,
      status: 'approved',
      apply_invocation_id: null,
    });
    expect(session.start.observations.map((observation) => observation.invocation_id)).toEqual([
      fixture.readInvocationId,
      fixture.invocationId,
    ]);
  });

  it('rejects unresolved effects as done and atomically rolls back terminal message/checkpoint/attempt/Run on a real trigger failure', async () => {
    const fixture = await fresh();
    await fixture.frame(
      request('reserve', { call_key: 'harness/1', tool_id: 'list_tasks', args: {} }),
    );
    await expect(
      fixture.frame(request('finish', { outcome: 'done', usage: { iterations: 1, tokens: null } })),
    ).rejects.toBeInstanceOf(ApplicationError);
    await acceptModelAnswer(fixture, 'answer');
    expect(
      await fixture.frame(
        request('finish_goal', {
          goal_result: doneGoal('answer'),
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toMatchObject({ accepted: false, code: 'INVALID_GOAL_RESULT' });
    const pendingRoot = await mkdtemp(join(tmpdir(), 'along-pending-doc-'));
    createdDirs.push(pendingRoot);
    await writeFile(join(pendingRoot, 'brief.txt'), 'Original brief.\n');
    const pendingActor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, pendingActor.userId, 'authority-test-model');
    await configureWorkspaceRegistry([
      {
        workspace_id: 'pending-doc',
        label: 'Pending Doc',
        owner_id: pendingActor.userId,
        root: pendingRoot,
        readable_paths: ['brief.txt'],
        writable_paths: ['brief.txt'],
      },
    ]);
    const pendingStarted = await startConversationRun(
      deps,
      pendingActor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, pendingActor.userId),
        execution: 'harness',
        workspace_ids: ['pending-doc'],
        raw_text: 'Replace Original with Updated.',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!pendingStarted.context?.userMessageId) throw new Error('pending context missing');
    const pendingContext = {
      ...pendingStarted.context,
      userMessageId: pendingStarted.context.userMessageId,
    };
    const pendingSession = await createHarnessSession(
      deps,
      pendingContext,
      async () => true,
      new AbortController().signal,
    );
    const pendingFixture: Fixture = {
      actor: pendingActor,
      started: pendingStarted,
      context: pendingContext,
      events: [],
      session: pendingSession,
      frame: (op) => pendingSession.call(op),
    };
    const pendingReadArgs = { workspace_id: 'pending-doc', path: 'brief.txt' };
    const pendingRead = idReply.parse(
      await pendingFixture.frame(
        request('reserve', {
          call_key: 'harness/1',
          tool_id: 'workspace_read',
          args: pendingReadArgs,
        }),
      ),
    );
    await executeReadOnlyInvocation(
      database.pool,
      { ...pendingContext, workspaceGrant: pendingContext.workspaceGrants![0]! },
      { invocationId: pendingRead.invocation_id, toolId: 'workspace_read', args: pendingReadArgs },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(
            pendingActor.userId,
            pendingContext.workspaceGrants![0]!,
            'brief.txt',
          )),
          workspace_id: 'pending-doc',
        },
      }),
    );
    await invoke(
      pendingFixture,
      'workspace_propose_replace',
      {
        read_invocation_id: pendingRead.invocation_id,
        change: { kind: 'literal', old_text: 'Original', new_text: 'Updated' },
      },
      'harness/2',
    );
    await expect(acceptModelAnswer(pendingFixture, 'answer')).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(
      pendingFixture.frame(
        request('finish_goal', {
          goal_result: doneGoal('answer'),
          usage: { iterations: 0, tokens: 0 },
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    const clean = await fresh('accepted visible delta');
    await acceptModelAnswer(clean, 'accepted visible delta');
    const name = `terminal_fault_${clean.context.runId.replaceAll('-', '')}`;
    await database.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'terminal fixture fault'; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON run_checkpoints FOR EACH ROW
      WHEN (NEW.owner_id='${clean.actor.userId}'::uuid AND NEW.kind='thread.completed') EXECUTE FUNCTION ${name}()`);
    try {
      await expect(
        clean.frame(
          request('finish_goal', {
            goal_result: doneGoal('accepted visible delta'),
            usage: { iterations: 1, tokens: null },
          }),
        ),
      ).rejects.toBeDefined();
      const state = await database.pool.query(
        `SELECT r.status,a.status AS attempt_status,
        (SELECT count(*)::int FROM messages WHERE conversation_id=r.conversation_id AND role='assistant') AS messages,
        (SELECT count(*)::int FROM run_checkpoints WHERE attempt_id=a.id AND kind='thread.completed') AS terminals
        FROM agent_runs r JOIN run_attempts a ON a.run_id=r.id WHERE r.id=$1`,
        [clean.context.runId],
      );
      expect(state.rows).toEqual([
        { status: 'running', attempt_status: 'running', messages: 0, terminals: 0 },
      ]);
    } finally {
      await database.pool.query(`DROP TRIGGER ${name} ON run_checkpoints; DROP FUNCTION ${name}()`);
    }
    expect(
      await clean.frame(
        request('finish_goal', {
          goal_result: doneGoal('accepted visible delta'),
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    expect(
      (
        await database.pool.query(
          "SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'",
          [clean.context.conversationId],
        )
      ).rows,
    ).toEqual([{ content: 'accepted visible delta' }]);
  });

  it('validates actual snapshot references/counters/monotone usage and filters internal snapshots from both event consumers', async () => {
    const fixture = await fresh('read result accepted');
    const invocation = await invoke(fixture);
    const unit = await readUnit(database.pool, fixture.context, invocation.invocationId);
    const snapshot = makeV4Snapshot(fixture.session.start, {
      tool_refs: [invocation.invocationId],
      next_call_no: 2,
      usage: { iterations: 0, tokens: 0 },
      waiting: null,
      native_state: {
        protected_messages: [],
        history_index: 0,
        units: [unit],
        hard_denied: '',
        closing_goal: false,
        pending_model: null,
      },
    });
    await fixture.frame(request('snapshot', { context: snapshot }));
    for (const bad of [
      { ...snapshot, tool_refs: [randomUUID()] },
      { ...snapshot, next_call_no: 1 },
      { ...snapshot, usage: { iterations: 1, tokens: 10 } },
      {
        ...snapshot,
        waiting: { invocation_id: invocation.invocationId, approval_id: randomUUID() },
      },
    ])
      await expect(fixture.frame(request('snapshot', { context: bad }))).rejects.toBeInstanceOf(
        ApplicationError,
      );
    await acceptModelAnswer(fixture, 'read result accepted');
    expect(
      (await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).map(
        (event) => event.type,
      ),
    ).toEqual(['message.delta']);
    expect(
      (
        await listConversationEvents(database.pool, {
          ownerId: fixture.actor.userId,
          conversationId: fixture.context.conversationId,
          afterSeq: null,
          limit: 100,
        })
      ).map((event) => event.type),
    ).toEqual(['message.delta']);
    const stored = await database.pool.query(
      'SELECT count(*)::int n FROM run_checkpoints WHERE attempt_id=$1 AND kind=$2',
      [fixture.context.attemptId, 'harness_snapshot'],
    );
    expect(stored.rows[0]?.n).toBe(1);
  });

  it('rejects historical snapshot v1 with 409 STATE_CONFLICT without rewriting history or exposing it as an event', async () => {
    const fixture = await legacyWaiting(undefined, DELEGATION_TOOL_IDS, true);
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await lockRun(client, fixture.context, false);
      await expect(readSnapshot(client, locked.run, fixture.checkpointId)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
        code: 400010,
      });
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).toEqual(
      [],
    );
    await rejectApproval({ pool: database.pool }, fixture.actor.userId, fixture.approvalId, {
      idempotency_key: randomUUID(),
    });
    const view = await getRunView(
      deps,
      fixture.actor.userId,
      fixture.context.conversationId,
      fixture.context.runId,
    );
    expect(view).toMatchObject({
      status: 'suspended_approval',
      can_resume: false,
      waiting: { checkpoint_id: fixture.checkpointId },
    });
    await expect(resume(fixture)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      code: 400010,
    });
  });

  it('persists suspension without completed, pending resume rejects, GET and same inbound key do not execute or allocate attempts', async () => {
    const fixture = await waiting();
    const view = await getRunView(
      deps,
      fixture.actor.userId,
      fixture.context.conversationId,
      fixture.context.runId,
    );
    expect(view).toMatchObject({
      status: 'suspended_approval',
      attempt_no: 1,
      can_resume: false,
      waiting: {
        checkpoint_id: fixture.checkpointId,
        invocation_id: fixture.invocationId,
        approval_id: fixture.approvalId,
        approval_kind: 'document',
      },
    });
    expect(fixture.events.map((event) => event.type)).toEqual(['approval_required']);
    const inbound = (
      await database.pool.query<{ idempotency_key: string }>(
        'SELECT idempotency_key FROM conversation_idempotency WHERE run_id=$1',
        [fixture.context.runId],
      )
    ).rows[0]!;
    const replay = await startConversationRun(
      deps,
      fixture.actor.userId,
      randomUUID(),
      {
        conversation_id: fixture.context.conversationId,
        execution: 'harness',
        workspace_ids: [fixture.summary.workspace_id],
        raw_text: fixture.context.inputText,
        idempotency_key: inbound.idempotency_key,
      },
      null,
    );
    expect(replay.context).toBeNull();
    expect(replay.replay).toEqual(fixture.events);
    await expect(resume(fixture)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      details: { status: 'pending' },
    });
    await expect(
      getRunView(deps, randomUUID(), fixture.context.conversationId, fixture.context.runId),
    ).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      resumeConversationRun(
        deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { checkpoint_id: randomUUID(), idempotency_key: randomUUID() },
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    const attempts = await database.pool.query(
      'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
      [fixture.context.runId],
    );
    expect(attempts.rows[0]?.n).toBe(1);
  });

  for (const action of ['clear', 'delete'] as const) {
    it(`${action} revokes resume eligibility without changing historical model selection`, async () => {
      const fixture = await waiting();
      await confirmDocumentApproval(deps, fixture.actor.userId, fixture.approvalId, {
        presentation_hash: fixture.receipt.presentation_hash,
        seen_content: fixture.receipt.preview.body,
        idempotency_key: randomUUID(),
      });
      const binding = (
        await database.pool.query<{ provider_id: string; version_id: string }>(
          'SELECT provider_id, version_id FROM model_provider_run_bindings WHERE run_id=$1',
          [fixture.context.runId],
        )
      ).rows[0]!;
      // A read of eligibility must not require a valid ciphertext or encryption key.
      await database.pool.query(
        'UPDATE model_provider_versions SET credential_ciphertext=$1 WHERE id=$2',
        ['not-a-valid-ciphertext', binding.version_id],
      );
      const readView = () =>
        getRunView(
          deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
        );
      const original = await readView();
      expect(original.can_resume).toBe(true);
      const client = await database.pool.connect();
      try {
        expect(await isRunSelectionUsable(client, randomUUID(), fixture.context.runId)).toBe(false);
        expect(await isRunSelectionUsable(client, fixture.actor.userId, randomUUID())).toBe(false);
      } finally {
        client.release();
      }
      // A new current version does not revoke the version frozen by the run.
      await updateProvider(database.pool, fixture.actor.userId, binding.provider_id, {
        name: 'Renamed',
      });
      expect((await readView()).can_resume).toBe(true);
      if (action === 'clear') {
        await updateProvider(database.pool, fixture.actor.userId, binding.provider_id, {
          credential: { action: 'clear' },
        });
      } else {
        await deleteProvider(database.pool, fixture.actor.userId, binding.provider_id);
      }
      const revoked = await readView();
      expect(revoked.can_resume).toBe(false);
      expect(revoked.model_selection).toEqual(original.model_selection);
      const history = await getConversationRuns(
        deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        {},
      );
      expect(
        history.items.find((item) => item.run_id === fixture.context.runId)?.model_selection,
      ).toEqual(original.model_selection);
      await expect(resume(fixture)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
        message: 'model credential revoked',
      });
      const attempts = await database.pool.query(
        'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
        [fixture.context.runId],
      );
      expect(attempts.rows[0]?.n).toBe(1);
    });
  }

  it('approved document resumes once with original decision truth, retaining Run/invocation and rejecting old attempt; rejected cancels atomically', async () => {
    const approved = await waiting();
    await confirmDocumentApproval(deps, approved.actor.userId, approved.approvalId, {
      presentation_hash: approved.receipt.presentation_hash,
      seen_content: approved.receipt.preview.body,
      idempotency_key: randomUUID(),
    });
    const view = await getRunView(
      deps,
      approved.actor.userId,
      approved.context.conversationId,
      approved.context.runId,
    );
    expect(view.can_resume).toBe(true);
    const key = randomUUID();
    const resumed = await resume(approved, key);
    if (!resumed.context?.userMessageId) throw new Error('resume user context missing');
    const resumedContext = { ...resumed.context, userMessageId: resumed.context.userMessageId };
    const resumedEvents: ThreadEvent[] = [];
    const session = await createHarnessSession(
      deps,
      resumed.context,
      async (event) => {
        resumedEvents.push(event);
        return true;
      },
      new AbortController().signal,
    );
    expect(session.start.approval).toMatchObject({
      kind: 'document',
      approval_id: approved.approvalId,
      status: 'approved',
      apply_invocation_id: null,
    });
    expect(session.start.observations.map((o) => o.invocation_id)).toEqual([
      approved.readInvocationId,
      approved.invocationId,
    ]);
    expect(session.start.snapshot?.next_call_no).toBe(3);
    await expect(resume(approved, key)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      details: { status: 'running' },
    });
    await expect(resume(approved, randomUUID())).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      createHarnessSession(deps, approved.context, async () => true, new AbortController().signal),
    ).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      session.call(
        request('invoke', {
          invocation_id: approved.invocationId,
          tool_id: 'workspace_propose_replace',
          args: {},
        }),
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    await acceptModelAnswer(
      { session, context: resumedContext, frame: (frame) => session.call(frame) },
      'answer',
    );
    expect(
      await session.call(
        request('finish_goal', {
          goal_result: {
            status: 'blocked',
            outcomes: [
              { description: '文档已批准但尚未应用', status: 'blocked', receipt_refs: [] },
            ],
            clarification: null,
            answer: 'answer',
          },
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    const replay = await resume(approved, key);
    expect(replay.context).toBeNull();
    expect(replay.replay).toEqual(resumedEvents);
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
          approved.context.runId,
        ])
      ).rows[0]?.n,
    ).toBe(2);
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1', [
          approved.context.runId,
        ])
      ).rows[0]?.n,
    ).toBe(2);

    const rejected = await waiting();
    await rejectDocumentApproval(deps, rejected.actor.userId, rejected.approvalId, {
      idempotency_key: randomUUID(),
    });
    const rejectedView = await getRunView(
      deps,
      rejected.actor.userId,
      rejected.context.conversationId,
      rejected.context.runId,
    );
    expect(rejectedView).toMatchObject({ status: 'cancelled', attempt_no: 1, can_resume: false });
    await expect(resume(rejected)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      code: 400010,
    });
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
          rejected.context.runId,
        ])
      ).rows[0]?.n,
    ).toBe(1);
  });

  for (const kind of ['failed', 'unknown'] as const) {
    it(`accepted ${kind} tool state cannot become a done Run or be retried in a new slot`, async () => {
      const fixture = await fresh();
      const reserved = await reserveInvocation(database.pool, fixture.context, {
        callKey: 'harness/1',
        toolId: 'list_tasks',
        args: {},
        executionKind: kind === 'unknown' ? 'non_transactional' : 'read_only',
      });
      const input = { invocationId: reserved.invocationId, toolId: 'list_tasks', args: {} };
      if (kind === 'unknown') {
        const outcome = await executeNonTransactionalInvocation(
          database.pool,
          fixture.context,
          input,
          {
            execute: async () => {
              throw new Error('lost effect response');
            },
          },
        );
        expect(outcome.status).toBe('unknown');
      } else {
        const outcome = await executeLocalInvocation(
          database.pool,
          fixture.context,
          input,
          async () => {
            throw new ToolExecutionError();
          },
        );
        expect(outcome.status).toBe('failed');
      }
      await expect(
        fixture.frame(
          request('finish', { outcome: 'done', usage: { iterations: 1, tokens: null } }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        fixture.frame(
          request('reserve', { call_key: 'harness/2', tool_id: 'list_tasks', args: {} }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(acceptModelAnswer(fixture, 'answer')).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      await expect(
        fixture.frame(
          request('finish_goal', {
            goal_result: doneGoal('answer'),
            usage: { iterations: 0, tokens: 0 },
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(
        (
          await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
            fixture.context.runId,
          ])
        ).rows[0]?.status,
      ).toBe('running');
      expect(
        (
          await database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [fixture.context.runId],
          )
        ).rows[0]?.n,
      ).toBe(1);
    });
  }

  it('tool commits before cancel through a real audit barrier; its approval survives while late native action is rejected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'along-audit-barrier-'));
    createdDirs.push(root);
    await writeFile(join(root, 'brief.txt'), 'Original brief.\n');
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'authority-test-model');
    await configureWorkspaceRegistry([
      {
        workspace_id: 'barrier-doc',
        label: 'Barrier Doc',
        owner_id: actor.userId,
        root,
        readable_paths: ['brief.txt'],
        writable_paths: ['brief.txt'],
      },
    ]);
    const started = await startConversationRun(
      deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, actor.userId),
        execution: 'harness',
        workspace_ids: ['barrier-doc'],
        raw_text: 'Replace Original with Updated.',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context?.userMessageId) throw new Error('barrier context missing');
    const context = { ...started.context, userMessageId: started.context.userMessageId };
    const session = await createHarnessSession(
      deps,
      context,
      async () => true,
      new AbortController().signal,
    );
    const fixture: Fixture = {
      actor,
      started,
      context,
      events: [],
      session,
      frame: (op) => session.call(op),
    };
    const readArgs = { workspace_id: 'barrier-doc', path: 'brief.txt' };
    const read = idReply.parse(
      await fixture.frame(
        request('reserve', { call_key: 'harness/1', tool_id: 'workspace_read', args: readArgs }),
      ),
    );
    await executeReadOnlyInvocation(
      database.pool,
      { ...context, workspaceGrant: context.workspaceGrants![0]! },
      { invocationId: read.invocation_id, toolId: 'workspace_read', args: readArgs },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(actor.userId, context.workspaceGrants![0]!, 'brief.txt')),
          workspace_id: 'barrier-doc',
        },
      }),
    );
    const args = {
      read_invocation_id: read.invocation_id,
      change: { kind: 'literal', old_text: 'Original', new_text: 'Updated' },
    };
    const reserved = idReply.parse(
      await fixture.frame(
        request('reserve', { call_key: 'harness/2', tool_id: 'workspace_propose_replace', args }),
      ),
    );
    const blocker = await database.pool.connect();
    const key = Number.parseInt(fixture.context.runId.slice(0, 7), 16);
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    const name = `audit_barrier_${fixture.context.runId.replaceAll('-', '')}`;
    await blocker.query('SELECT pg_advisory_lock(46,$1)', [key]);
    await database.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(46,${key}); RETURN NEW; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON tool_calls FOR EACH ROW
      WHEN (NEW.owner_id='${fixture.actor.userId}'::uuid AND NEW.record_kind='accepted') EXECUTE FUNCTION ${name}()`);
    const releaseResponse = Promise.withResolvers<void>();
    const invokeTool = gateway.invokeTool;
    // The real tool commits first; its caller must not receive the response
    // until cancellation has committed, regardless of PostgreSQL lock scheduling.
    const invocation = spyOn(gateway, 'invokeTool').mockImplementation(async (...input) => {
      const outcome = await invokeTool(...input);
      if (input[2].invocationId === reserved.invocation_id) await releaseResponse.promise;
      return outcome;
    });
    try {
      const invoking = fixture.frame(
        request('invoke', {
          invocation_id: reserved.invocation_id,
          tool_id: 'workspace_propose_replace',
          args,
        }),
      );
      const rejected = invoking.then(
        () => null,
        (error: unknown) => error,
      );
      await blocked(database.pool, pid);
      const executing = (
        await database.pool.query<{ pid: number }>(
          'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [pid],
        )
      ).rows[0]!.pid;
      const cancelling = cancelConversationRun(
        deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { idempotency_key: randomUUID() },
      );
      await blocked(database.pool, executing);
      await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
      expect((await cancelling).status).toBe('cancelled');
      releaseResponse.resolve();
      expect(await rejected).toBeInstanceOf(ApplicationError);
      const facts = await database.pool.query(
        `SELECT i.state,i.outcome_kind,a.state AS approval_state
        FROM tool_invocations i JOIN document_approvals a ON a.id=i.approval_id WHERE i.invocation_id=$1`,
        [reserved.invocation_id],
      );
      expect(facts.rows).toEqual([
        { state: 'completed', outcome_kind: 'approval_pending', approval_state: 'pending' },
      ]);
      expect(
        (await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).map(
          (event) => event.type,
        ),
      ).toEqual(['thread.cancelled']);
    } finally {
      await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
      releaseResponse.resolve();
      invocation.mockRestore();
      blocker.release();
      await database.pool.query(`DROP TRIGGER ${name} ON tool_calls; DROP FUNCTION ${name}()`);
    }
  });

  it('cancel relocates to the latest attempt when resume wins the old-attempt lock', async () => {
    const fixture = await waiting();
    await confirmDocumentApproval(deps, fixture.actor.userId, fixture.approvalId, {
      presentation_hash: fixture.receipt.presentation_hash,
      seen_content: fixture.receipt.preview.body,
      idempotency_key: randomUUID(),
    });
    const blocker = await database.pool.connect();
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    await blocker.query('BEGIN');
    try {
      await blocker.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
        fixture.context.attemptId,
      ]);
      const resumed = resume(fixture);
      await blocked(database.pool, pid);
      const cancelled = cancelConversationRun(
        deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { idempotency_key: randomUUID() },
      );
      await blocked(database.pool, pid, 2);
      await blocker.query('COMMIT');
      const newAttempt = await resumed;
      const result = await cancelled;
      expect(result).toMatchObject({
        status: 'cancelled',
        attempt_no: 2,
        attempt_id: newAttempt.context?.attemptId,
      });
      expect(
        (await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).filter(
          (event) => event.type === 'thread.cancelled',
        ),
      ).toHaveLength(1);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  async function seedConcurrentSecondRun(first: Fixture, rawText: string) {
    const runId = randomUUID();
    const attemptId = randomUUID();
    const userMessageId = randomUUID();
    const r3Context = await withTransaction(database.pool, async (client) => {
      await client.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)`,
        [userMessageId, first.actor.userId, first.context.conversationId, rawText],
      );
      await client.query(
        `WITH next_run AS (
           INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
           SELECT $2,owner_id,conversation_id,agent_revision,mode,'running',
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,
             jsonb_set(frozen_context, '{trustedExecutionContext,input_message_id}', to_jsonb($3::text)),
             $3::uuid
           FROM agent_runs WHERE id=$1 RETURNING id,owner_id
         ) INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status)
           SELECT $4,owner_id,id,1,'running' FROM next_run`,
        [first.context.runId, runId, userMessageId, attemptId],
      );
      await client.query(
        `INSERT INTO run_context_policies(run_id,owner_id,policy,policy_hash)
         SELECT $2,owner_id,policy,policy_hash FROM run_context_policies WHERE run_id=$1`,
        [first.context.runId, runId],
      );
      await client.query(
        `INSERT INTO model_provider_run_bindings(run_id,owner_id,version_id,provider_id,provider_name,model_id)
         SELECT $2,owner_id,version_id,provider_id,provider_name,model_id
         FROM model_provider_run_bindings WHERE run_id=$1`,
        [first.context.runId, runId],
      );
      return freezeR3Context(client, {
        ownerId: first.actor.userId,
        conversationId: first.context.conversationId,
        runId,
        userMessageId,
      });
    });
    return {
      ...first.context,
      runId,
      attemptId,
      requestId: randomUUID(),
      userMessageId,
      inputText: rawText,
      r3Context,
      ...(first.context.trustedExecutionContext
        ? {
            trustedExecutionContext: {
              ...first.context.trustedExecutionContext,
              input_message_id: userMessageId,
            },
          }
        : {}),
    };
  }

  it('two terminal writers finish after both assistant inserts hold conversation foreign-key locks', async () => {
    const first = await fresh('first assistant');
    const secondContext = await seedConcurrentSecondRun(first, 'second terminal writer');
    const second = { context: secondContext };
    const secondSession = await createHarnessSession(
      modelDeps('second assistant'),
      second.context,
      async () => true,
      new AbortController().signal,
    );
    await acceptModelAnswer(first, 'first assistant');
    await acceptModelAnswer(
      {
        session: secondSession,
        context: secondContext,
        frame: (frame) => secondSession.call(frame),
      },
      'second assistant',
    );
    const blocker = await database.pool.connect();
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    const key = Math.floor(Math.random() * 1_000_000_000);
    const name = `z_terminal_barrier_${first.context.runId.replaceAll('-', '')}`;
    // AFTER INSERT runs after the immediate RI constraint trigger: both real
    // assistant inserts have acquired their conversation FK KEY SHARE locks.
    await blocker.query('SELECT pg_advisory_lock(46,$1)', [key]);
    await database.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(46,${key}); RETURN NEW; END $$;
      CREATE TRIGGER ${name} AFTER INSERT ON messages FOR EACH ROW
      WHEN (NEW.conversation_id='${first.context.conversationId}'::uuid AND NEW.role='assistant')
      EXECUTE FUNCTION ${name}()`);
    let terminals: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      terminals = Promise.allSettled([
        first.frame(
          request('finish_goal', {
            goal_result: doneGoal('first assistant'),
            usage: { iterations: 1, tokens: null },
          }),
        ),
        secondSession.call(
          request('finish_goal', {
            goal_result: doneGoal('second assistant'),
            usage: { iterations: 1, tokens: null },
          }),
        ),
      ]);
      await blocked(database.pool, pid, 2);
      await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
      const results = await terminals;
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      for (const runId of [first.context.runId, second.context.runId]) {
        const events = await listRunEvents(database.pool, first.actor.userId, runId);
        expect(events.map((event) => event.type)).toEqual(['message.delta', 'thread.completed']);
        expect(
          (await getRunView(deps, first.actor.userId, first.context.conversationId, runId)).status,
        ).toBe('done');
      }
      expect(
        (
          await database.pool.query(
            `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant' ORDER BY content`,
            [first.context.conversationId],
          )
        ).rows,
      ).toEqual([{ content: 'first assistant' }, { content: 'second assistant' }]);
    } finally {
      await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
      await terminals;
      blocker.release();
      await database.pool.query(`DROP TRIGGER ${name} ON messages; DROP FUNCTION ${name}()`);
    }
  });

  it('cancel between native answer deltas persists only accepted bounded batch and prevents all later effects', async () => {
    const previousMaxBytes = process.env.ALONG_DELTA_BATCH_MAX_BYTES;
    process.env.ALONG_DELTA_BATCH_MAX_BYTES = '2048';
    try {
      const fixture = await fresh();
      const session = await createHarnessSession(
        modelDeps('a'.repeat(4000)),
        fixture.context,
        async (event) => {
          if (event.type === 'message.delta')
            await cancelConversationRun(
              deps,
              fixture.actor.userId,
              fixture.context.conversationId,
              fixture.context.runId,
              randomUUID(),
              { idempotency_key: randomUUID() },
            );
          return true;
        },
        new AbortController().signal,
      );
      // Production bounded batching splits the 4000-byte chunk into a 2048-byte first batch
      // and a remaining 1952-byte batch; cancellation after batch 1 must block batch 2 and all effects.
      const firstBatch = 'a'.repeat(2048);
      const modelRef = await beginModelAnswer(session, fixture.context, firstBatch);
      expect(await session.call(request('answer', { delta: firstBatch }))).toEqual({
        accepted: true,
      });
      await expect(
        session.call(request('model_next', { model_ref: modelRef })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(session.call(request('answer', { delta: 'a' }))).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      await expect(
        session.call(
          request('finish', { outcome: 'done', usage: { iterations: 1, tokens: null } }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        session.call(
          request('reserve', { call_key: 'harness/1', tool_id: 'list_tasks', args: {} }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      const events = await listRunEvents(
        database.pool,
        fixture.actor.userId,
        fixture.context.runId,
      );
      expect(events.map((event) => event.type)).toEqual(['message.delta', 'thread.cancelled']);
      expect(events[0]).toMatchObject({ payload: { delta: firstBatch } });
      expect(
        (
          await database.pool.query(
            `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'`,
            [fixture.context.conversationId],
          )
        ).rows,
      ).toEqual([{ content: '本轮执行已中断；已接受的效果不会回滚，刷新或重连不会重做。' }]);
      expect(
        (
          await database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [fixture.context.runId],
          )
        ).rows[0]?.n,
      ).toBe(0);
    } finally {
      if (previousMaxBytes === undefined) delete process.env.ALONG_DELTA_BATCH_MAX_BYTES;
      else process.env.ALONG_DELTA_BATCH_MAX_BYTES = previousMaxBytes;
    }
  });

  it('conversation cursor assignment cannot overtake an uncommitted earlier event', async () => {
    const first = await fresh();
    const second = { context: await seedConcurrentSecondRun(first, 'second') };
    const session = await createHarnessSession(
      modelDeps('second'),
      second.context,
      async () => true,
      new AbortController().signal,
    );
    const modelRef = await beginModelAnswer(session, second.context, 'second');
    const client = await database.pool.connect();
    const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    await client.query('BEGIN');
    try {
      await lockRun(client, first.context);
      const earlier = await appendEvent(client, first.context, 'message.delta', {
        conversation_id: first.context.conversationId,
        run_id: first.context.runId,
        delta: 'first',
      });
      const later = session.call(request('answer', { delta: 'second' }));
      await blocked(database.pool, pid);
      const before = await listConversationEvents(database.pool, {
        ownerId: first.actor.userId,
        conversationId: first.context.conversationId,
        afterSeq: null,
        limit: 100,
      });
      expect(before).toEqual([]);
      await client.query('COMMIT');
      await later;
      expect(await session.call(request('model_next', { model_ref: modelRef }))).toMatchObject({
        type: 'complete',
      });
      const after = await listConversationEvents(database.pool, {
        ownerId: first.actor.userId,
        conversationId: first.context.conversationId,
        afterSeq: earlier.seq,
        limit: 100,
      });
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ type: 'message.delta', payload: { delta: 'second' } });
      expect(after[0]!.seq).toBeGreaterThan(earlier.seq);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('cancel wins real attempt-lock races against reserve, snapshot and finish; no effect and one cancelled event', async () => {
    const fixture = await fresh();
    // Each concurrent action needs its own permit before the attempt lock is held.
    const reserveSession = authoritySessions.get(fixture.session)!;
    const finishSession = await createAuthoritySession(
      deps,
      fixture.context,
      async () => true,
      new AbortController().signal,
    );
    await probe(reserveSession);
    await probe(finishSession);
    const blocker = await database.pool.connect();
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    await blocker.query('BEGIN');
    try {
      await blocker.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
        fixture.context.attemptId,
      ]);
      const key = randomUUID();
      const cancelled = cancelConversationRun(
        deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { idempotency_key: key },
      );
      await blocked(database.pool, pid);
      const reserve = reserveSession.operations.reserveTool({
        call_key: 'harness/1',
        tool_id: 'list_tasks',
        args: {},
      });
      const finishing = finishSession.operations.finish({
        outcome: 'failed',
        usage: { iterations: 0, tokens: null },
      });
      const snapshotting = fixture.frame(
        request('snapshot', {
          context: makeV4Snapshot(fixture.session.start),
        }),
      );
      const actions = Promise.allSettled([reserve, finishing, snapshotting]);
      await blocked(database.pool, pid, 4);
      await blocker.query('COMMIT');
      expect((await cancelled).status).toBe('cancelled');
      for (const action of await actions) {
        expect(action).toMatchObject({
          status: 'rejected',
          reason: { errorCode: 'STATE_CONFLICT' },
        });
      }
      await cancelConversationRun(
        deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { idempotency_key: key },
      );
      await expect(
        fixture.frame(
          request('snapshot', {
            context: makeV4Snapshot(fixture.session.start),
          }),
        ),
      ).rejects.toBeInstanceOf(ApplicationError);
      await expect(
        fixture.frame(
          request('finish', { outcome: 'failed', usage: { iterations: 0, tokens: null } }),
        ),
      ).rejects.toBeInstanceOf(ApplicationError);
      expect(
        (await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).map(
          (event) => event.type,
        ),
      ).toEqual(['thread.cancelled']);
      expect(
        (
          await database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [fixture.context.runId],
          )
        ).rows[0]?.n,
      ).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('model pulls stay correlated and output is accepted once only after native answer', async () => {
    const fixture = await fresh();
    const model = request('model', {
      messages: [{ role: 'user', content: fixture.context.inputText }],
      remaining_tokens: 8000,
      max_output_tokens: 512,
    });
    try {
      expect(await fixture.frame(model)).toEqual({ type: 'delta', delta: 'answer' });
      expect(
        await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId),
      ).toEqual([]);
      await expect(
        fixture.frame(request('model_next', { model_ref: 'wrong-model' })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        fixture.frame(request('model_next', { model_ref: model.model_ref })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        fixture.frame(request('answer', { delta: 'invented text' })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        authoritySessions.get(fixture.session)!.operations.startModel(
          {
            model_ref: randomUUID(),
            messages: [{ role: 'user', content: 'second model' }],
            remaining_tokens: 8000,
            max_output_tokens: 512,
          },
          () => undefined,
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(await fixture.frame(request('answer', { delta: 'answer' }))).toEqual({
        accepted: true,
      });
      expect(
        await fixture.frame(request('model_next', { model_ref: model.model_ref })),
      ).toMatchObject({ type: 'complete', reply: { message: { content: 'answer' } } });
      await expect(
        fixture.frame(request('model_next', { model_ref: model.model_ref })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(fixture.frame(request('answer', { delta: 'answer' }))).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      const events = await listRunEvents(
        database.pool,
        fixture.actor.userId,
        fixture.context.runId,
      );
      expect(events.filter((event) => event.type === 'message.delta')).toHaveLength(1);
    } finally {
      await fixture.session.close();
    }
  });

  it('model waiting holds no database locks and its late response cannot authorize output after durable cancel', async () => {
    const fixture = await fresh();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const modelDeps = controlledModelDeps({
      ...deps,
      harness: {
        ...deps.harness!,
        model: async function* () {
          entered.resolve();
          await release.promise;
          yield {
            type: 'complete',
            reply: { message: { content: 'late model answer', tool_calls: [] }, usage: null },
          };
        },
      } satisfies HarnessServices,
    });
    const session = await createHarnessSession(
      modelDeps,
      fixture.context,
      async () => true,
      new AbortController().signal,
    );
    const response = session.call(
      request('model', {
        messages: [{ role: 'user', content: fixture.context.inputText }],
        remaining_tokens: 8000,
        max_output_tokens: 512,
      }),
    );
    await entered.promise;
    try {
      const cancelled = await cancelConversationRun(
        modelDeps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { idempotency_key: randomUUID() },
      );
      expect(cancelled.status).toBe('cancelled');
    } finally {
      release.resolve();
    }
    await expect(response).rejects.toBeInstanceOf(ApplicationError);
    expect(
      (await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).map(
        (event) => event.type,
      ),
    ).toEqual(['thread.cancelled']);
  });

  it('two concurrent resume keys behind a real lock allocate only one attempt for the waiting point', async () => {
    const fixture = await waiting();
    await confirmDocumentApproval(deps, fixture.actor.userId, fixture.approvalId, {
      presentation_hash: fixture.receipt.presentation_hash,
      seen_content: fixture.receipt.preview.body,
      idempotency_key: randomUUID(),
    });
    const client = await database.pool.connect();
    const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    await client.query('BEGIN');
    try {
      await client.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
        fixture.context.attemptId,
      ]);
      const requests = Promise.allSettled([resume(fixture), resume(fixture)]);
      await blocked(database.pool, pid, 2);
      await client.query('COMMIT');
      const results = await requests;
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((result) => result.status === 'rejected');
      expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      expect(
        (
          await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
            fixture.context.runId,
          ])
        ).rows[0]?.n,
      ).toBe(2);
      expect(
        (
          await database.pool.query(
            'SELECT count(*)::int n FROM harness_resumes WHERE checkpoint_id=$1',
            [fixture.checkpointId],
          )
        ).rows[0]?.n,
      ).toBe(1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  for (const mode of ['removed', 'changed'] as const) {
    it(`retains frozen workspace Run history after registry ${mode}`, async () => {
      const f = await workspaceWaiting();
      try {
        await confirmDocumentApproval(deps, f.actor.userId, f.receipt.approval_id, {
          presentation_hash: f.receipt.presentation_hash,
          seen_content: f.receipt.preview.body,
          idempotency_key: randomUUID(),
        });
        expect(
          await getRunView(deps, f.actor.userId, f.context.conversationId, f.context.runId),
        ).toMatchObject({ can_resume: true, workspaces: [f.summary] });
        await revokeWorkspace(f, mode);
        const view = await getRunView(
          deps,
          f.actor.userId,
          f.context.conversationId,
          f.context.runId,
        );
        expect(view).toMatchObject({
          status: 'suspended_approval',
          workspaces: [f.summary],
          can_resume: false,
          waiting: { approval_id: f.receipt.approval_id, approval_kind: 'document' },
        });
        expect(JSON.stringify(view)).not.toContain(f.root);
        expect(JSON.stringify(view)).not.toContain('registration_digest');
        await expectApplicationRejection(
          createHarnessSession(deps, f.context, async () => true, new AbortController().signal),
          { status: 409 },
        );
        await expectApplicationRejection(
          f.session.call(
            request('reserve', {
              call_key: 'harness/3',
              tool_id: 'workspace_read',
              args: { path: 'brief.txt' },
            }),
          ),
          { status: 409 },
        );
        await expectApplicationRejection(
          resumeConversationRun(
            deps,
            f.actor.userId,
            f.context.conversationId,
            f.context.runId,
            randomUUID(),
            { checkpoint_id: f.checkpoint.checkpoint_ref, idempotency_key: randomUUID() },
          ),
          { status: 403 },
        );
        expect(
          (
            await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
              f.context.runId,
            ])
          ).rows[0]?.n,
        ).toBe(1);
        expect(
          (
            await database.pool.query(
              'SELECT count(*)::int n FROM harness_resumes WHERE run_id=$1',
              [f.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(0);
        expect(
          (
            await database.pool.query(
              'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
              [f.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(2);
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(f.root, { recursive: true, force: true });
      }
    });
    it(`persists cancellation and its receipt after workspace registry ${mode}`, async () => {
      const f = await workspaceWaiting();
      try {
        await revokeWorkspace(f, mode);
        const key = randomUUID();
        const cancel = () =>
          cancelConversationRun(
            deps,
            f.actor.userId,
            f.context.conversationId,
            f.context.runId,
            randomUUID(),
            { idempotency_key: key },
          );
        expect(await cancel()).toMatchObject({
          status: 'cancelled',
          workspaces: [f.summary],
          waiting: null,
        });
        expect(await cancel()).toMatchObject({ status: 'cancelled', workspaces: [f.summary] });
        expect(
          (
            await database.pool.query(
              'SELECT status,waiting_checkpoint_id FROM agent_runs WHERE id=$1',
              [f.context.runId],
            )
          ).rows[0],
        ).toEqual({ status: 'cancelled', waiting_checkpoint_id: null });
        expect(
          (
            await database.pool.query(
              'SELECT count(*)::int n FROM harness_cancellations WHERE run_id=$1 AND idempotency_key=$2',
              [f.context.runId, key],
            )
          ).rows[0]?.n,
        ).toBe(1);
        const events = await listRunEvents(database.pool, f.actor.userId, f.context.runId);
        expect(events.filter((event) => event.type === 'thread.cancelled')).toHaveLength(1);
        await expectApplicationRejection(
          resumeConversationRun(
            deps,
            f.actor.userId,
            f.context.conversationId,
            f.context.runId,
            randomUUID(),
            { checkpoint_id: f.checkpoint.checkpoint_ref, idempotency_key: randomUUID() },
          ),
          { status: 409 },
        );
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(f.root, { recursive: true, force: true });
      }
    });
    it(`reads frozen document detail but denies new authorization after registry ${mode}`, async () => {
      const f = await workspaceWaiting();
      try {
        await revokeWorkspace(f, mode);
        const client = await database.pool.connect();
        try {
          expect(
            await readDocumentApprovalDetail(
              client,
              f.actor.userId,
              f.receipt.approval_id,
              readRunDocumentEvidence,
            ),
          ).toMatchObject({ ...f.receipt, state: 'pending', effect: { status: 'not_started' } });
          const outsider = await seedSession(database.pool, {});
          await expectApplicationRejection(
            readDocumentApprovalDetail(
              client,
              outsider.userId,
              f.receipt.approval_id,
              readRunDocumentEvidence,
            ),
            { status: 403 },
          );
        } finally {
          client.release();
        }
        await expectApplicationRejection(
          confirmDocumentApproval(deps, f.actor.userId, f.receipt.approval_id, {
            presentation_hash: f.receipt.presentation_hash,
            seen_content: f.receipt.preview.body,
            idempotency_key: randomUUID(),
          }),
          { status: 403 },
        );
        expect(
          (
            await database.pool.query(
              'SELECT state,apply_invocation_id FROM document_approvals WHERE id=$1',
              [f.receipt.approval_id],
            )
          ).rows[0],
        ).toEqual({ state: 'pending', apply_invocation_id: null });
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(f.root, { recursive: true, force: true });
      }
    });
  }
  it('binds delegated invocation grants to the complete frozen collection and current registration', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'along-delegated-scope-'));
    const roots = await Promise.all(
      ['first-', 'second-', 'later-'].map((prefix) => mkdtemp(join(directory, prefix))),
    );
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'authority-test-model');
    const registrations = roots.map((root, index) => ({
      workspace_id: ['first', 'second', 'later'][index]!,
      label: `Workspace ${index}`,
      owner_id: actor.userId,
      root,
      readable_paths: ['brief.txt'],
      writable_paths: ['brief.txt'],
    }));
    try {
      await configureWorkspaceRegistry(registrations.slice(0, 2));
      const started = await startConversationRun(
        deps,
        actor.userId,
        randomUUID(),
        {
          conversation_id: await createFixtureConversation(database.pool, actor.userId),
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: 'Read my documents.',
          idempotency_key: randomUUID(),
        },
        null,
      );
      const context = started.context!;
      const first = getWorkspaceGrant(actor.userId, 'first');
      const second = getWorkspaceGrant(actor.userId, 'second');
      expect(context.workspaceGrants).toEqual([first, second]);
      const session = await createHarnessSession(
        deps,
        context,
        async () => true,
        new AbortController().signal,
      );
      expect(session.start.tools.map((tool) => tool.name)).toContain('workspace_read');
      expect(session.start.tools.map((tool) => tool.name)).toContain('workspace_replace');
      expect(
        session.start.trusted_context?.workspaces.map((workspace) => workspace.workspace_id),
      ).toEqual(['first', 'second']);
      expect(JSON.stringify(session.start)).not.toContain(directory);
      await session.close();
      await configureWorkspaceRegistry(registrations);
      const later = getWorkspaceGrant(actor.userId, 'later');
      const client = await database.pool.connect();
      try {
        await assertToolRunBinding(client, { ...context, workspaceGrant: first });
        await assertToolRunBinding(client, { ...context, workspaceGrant: second });
        await expectApplicationRejection(
          assertToolRunBinding(client, { ...context, workspaceGrant: later }),
          { status: 403 },
        );
        await expectApplicationRejection(
          assertToolRunBinding(client, { ...context, workspaceGrants: [first] }),
          { status: 403 },
        );
        await expectApplicationRejection(
          assertToolRunBinding(client, {
            ...context,
            workspaceGrant: { ...first, registration_digest: second.registration_digest },
          }),
          { status: 403 },
        );
        await configureWorkspaceRegistry(registrations.slice(1));
        await expect(
          assertToolRunBinding(client, { ...context, workspaceGrant: first }),
        ).rejects.toThrow();
        await assertToolRunBinding(client, { ...context, workspaceGrant: second });
        await assertToolRunBinding(client, context);
      } finally {
        client.release();
      }
    } finally {
      await configureWorkspaceRegistry([]);
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('rejects an aggregate model frame above1MiB before contacting the provider or reserving a tool', async () => {
    const fixture = await fresh();
    let modelCalls = 0;
    const session = await createHarnessSession(
      controlledModelDeps({
        ...deps,
        harness: {
          ...deps.harness!,
          model: async function* () {
            modelCalls++;
            yield {
              type: 'complete',
              reply: { message: { content: 'unexpected', tool_calls: [] }, usage: null },
            };
          },
        } satisfies HarnessServices,
      }),
      fixture.context,
      async () => true,
      new AbortController().signal,
    );
    await expectApplicationRejection(
      session.call(
        request('model', {
          messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }],
          remaining_tokens: fixture.context.maxTokens,
          max_output_tokens: 512,
        }),
      ),
      { errorCode: 'HARNESS_CONTEXT_LIMIT', status: 422 },
    );
    expect(modelCalls).toBe(0);
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1', [
          fixture.context.runId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
  });
  it('uses accepted provider totals instead of a native frame balance and stops when the real budget is exhausted', async () => {
    const fixture = await scriptedModel([
      {
        type: 'complete',
        reply: { message: { content: 'first', tool_calls: [] }, usage: { total_tokens: 100 } },
      },
      {
        type: 'complete',
        reply: { message: { content: 'second', tool_calls: [] }, usage: { total_tokens: 7900 } },
      },
    ]);
    await expect(fixture.session.call(fixture.frame(8000))).resolves.toMatchObject({
      type: 'complete',
    });
    for (const type of ['model', 'measure_context'] as const) {
      await expect(fixture.session.call(fixture.frame(8000, type))).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      await expect(fixture.session.call(fixture.frame(null, type))).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
    }
    expect(fixture.calls()).toBe(1);
    await expect(fixture.session.call(fixture.frame(7900))).resolves.toMatchObject({
      type: 'complete',
    });
    await expect(fixture.session.call(fixture.frame(0))).rejects.toMatchObject({
      errorCode: 'BUDGET_EXCEEDED',
    });
    expect(fixture.calls()).toBe(2);
    await fixture.session.call(
      request('finish', {
        outcome: 'failed',
        usage: { iterations: 2, tokens: 8000 },
        error: { code: 'BUDGET_EXCEEDED', message: 'budget exhausted' },
      }),
    );
    expect(fixture.events.at(-1)).toMatchObject({
      type: 'thread.failed',
      payload: { error: { code: 'BUDGET_EXCEEDED' } },
    });
  });

  it('a missing later usage makes a known cumulative total unknown and it never becomes a fresh balance', async () => {
    const fixture = await scriptedModel([
      {
        type: 'complete',
        reply: { message: { content: 'known', tool_calls: [] }, usage: { total_tokens: 100 } },
      },
      { type: 'complete', reply: { message: { content: 'unknown', tool_calls: [] }, usage: null } },
      {
        type: 'complete',
        reply: {
          message: { content: 'known step only', tool_calls: [] },
          usage: { total_tokens: 20 },
        },
      },
    ]);
    await fixture.session.call(fixture.frame(8000));
    await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 100) }));
    await fixture.session.call(fixture.frame(7900));
    const unknown = checkpointReply.parse(
      await fixture.session.call(request('snapshot', { context: fixture.snapshot(2, null) })),
    );
    expect(
      (
        await database.pool.query('SELECT payload FROM run_checkpoints WHERE id=$1', [
          unknown.checkpoint_ref,
        ])
      ).rows[0]?.payload.usage,
    ).toEqual({ iterations: 2, tokens: null });
    for (const type of ['model', 'measure_context'] as const) {
      await expect(fixture.session.call(fixture.frame(7900, type))).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      await expect(fixture.session.call(fixture.frame(8000, type))).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
    }
    await fixture.session.call(fixture.frame(null));
    await expect(
      fixture.session.call(request('snapshot', { context: fixture.snapshot(3, 120) })),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await expect(
      fixture.session.call(
        request('finish_goal', {
          goal_result: doneGoal('known step only'),
          usage: { iterations: 3, tokens: 120 },
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(
      await fixture.session.call(
        request('finish_goal', {
          goal_result: doneGoal('known step only'),
          usage: { iterations: 3, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    expect(fixture.calls()).toBe(3);
    expect(fixture.events.at(-1)?.type).toBe('thread.completed');
  });

  for (const failedUsage of [{ total_tokens: 40 }, null]) {
    it(`accounts for a failed model request with ${failedUsage ? 'available' : 'missing'} usage before persisting failure`, async () => {
      const fixture = await scriptedModel([
        {
          type: 'complete',
          reply: { message: { content: 'first', tool_calls: [] }, usage: { total_tokens: 100 } },
        },
        {
          type: 'failed',
          error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
          usage: failedUsage,
        },
      ]);
      await fixture.session.call(fixture.frame(8000));
      await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 100) }));
      await expect(fixture.session.call(fixture.frame(7900))).resolves.toMatchObject({
        type: 'failed',
        usage: failedUsage,
        error: { code: 'HARNESS_CONTEXT_LIMIT' },
      });
      const tokens = failedUsage ? 140 : null;
      const checkpoint = checkpointReply.parse(
        await fixture.session.call(request('snapshot', { context: fixture.snapshot(2, tokens) })),
      );
      expect(
        (
          await database.pool.query('SELECT payload FROM run_checkpoints WHERE id=$1', [
            checkpoint.checkpoint_ref,
          ])
        ).rows[0]?.payload.usage,
      ).toEqual({ iterations: 2, tokens });
      await expect(
        fixture.session.call(
          request('finish', {
            outcome: 'failed',
            usage: { iterations: 1, tokens: 100 },
            error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await fixture.session.call(
        request('finish', {
          outcome: 'failed',
          usage: { iterations: 2, tokens },
          error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
        }),
      );
      expect(fixture.calls()).toBe(2);
      expect(fixture.events.at(-1)).toMatchObject({
        type: 'thread.failed',
        payload: { error: { code: 'HARNESS_CONTEXT_LIMIT' } },
      });
    });
  }

  for (const binding of ['model', 'adapter_revision'] as const) {
    it(`${binding === 'model' ? 'retains the selected model despite deployment changes' : 'rejects a changed adapter before allocating a resumed attempt'}`, async () => {
      const fixture = await waiting();
      await confirmDocumentApproval(deps, fixture.actor.userId, fixture.approvalId, {
        presentation_hash: fixture.receipt.presentation_hash,
        seen_content: fixture.receipt.preview.body,
        idempotency_key: randomUUID(),
      });
      const frozen = await readRunContextPolicy(
        database.pool,
        fixture.actor.userId,
        fixture.context.runId,
      );
      if (!frozen) throw new Error('accepted harness policy missing');
      const changedDeps: ConversationDeps = {
        ...deps,
        harness: {
          ...deps.harness!,
          contextPolicy: {
            ...deps.harness!.contextPolicy,
            model_binding: {
              ...deps.harness!.contextPolicy.model_binding,
              [binding]: 'incompatible-deployment',
            },
          },
        },
      };
      const changedResume = () =>
        resumeConversationRun(
          changedDeps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
          randomUUID(),
          { checkpoint_id: fixture.checkpointId, idempotency_key: randomUUID() },
        );
      if (binding === 'model') {
        const resumed = await changedResume();
        expect(resumed.context?.contextPolicy).toEqual(frozen);
      } else {
        await expect(changedResume()).rejects.toMatchObject({ errorCode: 'HARNESS_UNAVAILABLE' });
      }
      expect(
        (
          await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
            fixture.context.runId,
          ])
        ).rows[0]?.n,
      ).toBe(binding === 'model' ? 2 : 1);
      expect(
        (
          await database.pool.query('SELECT count(*)::int n FROM harness_resumes WHERE run_id=$1', [
            fixture.context.runId,
          ])
        ).rows[0]?.n,
      ).toBe(binding === 'model' ? 1 : 0);
      expect(
        await readRunContextPolicy(database.pool, fixture.actor.userId, fixture.context.runId),
      ).toEqual(frozen);
      if (binding === 'adapter_revision') {
        const resumed = await resume(fixture);
        expect(resumed.context?.contextPolicy).toEqual(frozen);
      }
    });
  }

  it('does not resume a historical waiting point by silently dropping an unsupported frozen tool', async () => {
    const fixture = await legacyWaiting(undefined, [
      ...DELEGATION_TOOL_IDS,
      'historical_unknown_tool',
    ]);
    await rejectApproval({ pool: database.pool }, fixture.actor.userId, fixture.approvalId, {
      idempotency_key: randomUUID(),
    });
    expect(
      (
        await getRunView(
          deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
        )
      ).can_resume,
    ).toBe(false);
    await expect(resume(fixture)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    const result = await database.pool.query(
      `SELECT status, waiting_checkpoint_id,
         (SELECT count(*)::int FROM run_attempts WHERE run_id=agent_runs.id) AS attempts,
         (SELECT count(*)::int FROM harness_resumes WHERE run_id=agent_runs.id) AS resumes
       FROM agent_runs WHERE id=$1`,
      [fixture.context.runId],
    );
    expect(result.rows[0]).toEqual({
      status: 'suspended_approval',
      waiting_checkpoint_id: fixture.checkpointId,
      attempts: 1,
      resumes: 0,
    });
    expect(
      await readRunContextPolicy(database.pool, fixture.actor.userId, fixture.context.runId),
    ).toBeNull();
  });

  it('explicitly stops only the selected incompatible historical wait and preserves its approval', async () => {
    const selected = await legacyWaiting(undefined, [
      ...DELEGATION_TOOL_IDS,
      'historical_unknown_tool',
    ]);
    const untouched = await legacyWaiting(undefined, [
      ...DELEGATION_TOOL_IDS,
      'historical_unknown_tool',
    ]);
    const key = randomUUID();
    const waiting = {
      checkpoint: selected.checkpointId,
      invocation: selected.snapshot.waiting!.invocation_id,
      approval: selected.approvalId,
    };
    await expect(
      stopReleaseWaiting(deps, {
        runId: selected.context.runId,
        idempotencyKey: randomUUID(),
        waiting: { ...waiting, approval: randomUUID() },
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(
      (
        await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
          selected.context.runId,
        ])
      ).rows[0]?.status,
    ).toBe('suspended_approval');
    expect(
      await stopReleaseWaiting(deps, {
        runId: selected.context.runId,
        idempotencyKey: key,
        waiting,
      }),
    ).toEqual({ runId: selected.context.runId, status: 'cancelled', idempotencyKey: key });
    const runs = await database.pool.query(
      'SELECT id,status FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY id',
      [[selected.context.runId, untouched.context.runId]],
    );
    expect(new Map(runs.rows.map((row) => [row.id, row.status]))).toEqual(
      new Map([
        [selected.context.runId, 'cancelled'],
        [untouched.context.runId, 'suspended_approval'],
      ]),
    );
    const approvals = await database.pool.query(
      'SELECT id,state,consumed_task_id FROM approvals WHERE id=ANY($1::uuid[])',
      [[selected.approvalId, untouched.approvalId]],
    );
    expect(approvals.rows).toHaveLength(2);
    expect(
      approvals.rows.every((row) => row.state === 'pending' && row.consumed_task_id === null),
    ).toBe(true);
    // Retired non-v2 Runs stopped explicitly must not fabricate v2 events or goal_result.
    expect(
      await listRunEvents(database.pool, selected.actor.userId, selected.context.runId),
    ).toEqual([]);
    expect(
      (
        await database.pool.query(
          `SELECT status, waiting_checkpoint_id, waiting_invocation_id, waiting_approval_id, goal_result
             FROM agent_runs WHERE id=$1`,
          [selected.context.runId],
        )
      ).rows[0],
    ).toEqual({
      status: 'cancelled',
      waiting_checkpoint_id: null,
      waiting_invocation_id: null,
      waiting_approval_id: null,
      goal_result: null,
    });
    expect(
      (
        await database.pool.query(
          `SELECT c.kind, c.stream_protocol_version
             FROM run_checkpoints c
             JOIN run_attempts a ON a.id = c.attempt_id
            WHERE a.run_id = $1
            ORDER BY c.event_seq ASC`,
          [selected.context.runId],
        )
      ).rows,
    ).toEqual([
      { kind: 'harness_snapshot', stream_protocol_version: 'harness/v2' },
      { kind: 'thread.cancelled', stream_protocol_version: 'retired' },
    ]);
    expect(
      (
        await database.pool.query(
          'SELECT count(*)::int n FROM harness_cancellations WHERE run_id=$1 AND idempotency_key=$2',
          [selected.context.runId, key],
        )
      ).rows[0]?.n,
    ).toBe(1);
    await expect(
      stopReleaseWaiting(deps, {
        runId: selected.context.runId,
        idempotencyKey: randomUUID(),
        waiting,
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  });

  it('inspects pending historical waits without authorizing or changing them', async () => {
    const compatible = await waiting();
    const incompatible = await legacyWaiting(undefined, [
      ...DELEGATION_TOOL_IDS,
      'historical_unknown_tool',
    ]);
    const policies = await Promise.all(
      [compatible, incompatible].map((fixture) =>
        readRunContextPolicy(database.pool, fixture.actor.userId, fixture.context.runId),
      ),
    );
    const report = await inspectReleaseWaiting(deps);
    expect(report).toContainEqual({ runId: compatible.context.runId, status: 'compatible' });
    expect(report).toContainEqual({
      runId: incompatible.context.runId,
      status: 'blocked',
      reason: 'STATE_CONFLICT',
    });
    for (const [index, fixture] of [compatible, incompatible].entries()) {
      expect(
        await readRunContextPolicy(database.pool, fixture.actor.userId, fixture.context.runId),
      ).toEqual(policies[index]);
      const row = await database.pool.query(
        `SELECT status, (SELECT count(*)::int FROM run_attempts WHERE run_id=agent_runs.id) AS attempts,
         (SELECT count(*)::int FROM harness_resumes WHERE run_id=agent_runs.id) AS resumes
         FROM agent_runs WHERE id=$1`,
        [fixture.context.runId],
      );
      expect(row.rows[0]).toEqual({ status: 'suspended_approval', attempts: 1, resumes: 0 });
    }
  });

  it('reports unbound historical waits as blocked before the model binding migration', async () => {
    const fixture = await legacyWaiting();
    await database.pool.query(
      'ALTER TABLE model_provider_run_bindings RENAME TO model_provider_run_bindings_saved',
    );
    try {
      expect(await inspectReleaseWaiting(deps)).toContainEqual({
        runId: fixture.context.runId,
        status: 'blocked',
        reason: 'STATE_CONFLICT',
      });
    } finally {
      await database.pool.query(
        'ALTER TABLE model_provider_run_bindings_saved RENAME TO model_provider_run_bindings',
      );
    }
  });

  it('projects the old installation administrator without persisting an admission during inspection', async () => {
    const fixture = await waiting();
    const before = await database.pool.query(
      'SELECT * FROM identity_account_admissions ORDER BY user_id',
    );
    await database.pool.query('INSERT INTO installation_admin(user_id) VALUES($1)', [
      fixture.actor.userId,
    ]);
    await database.pool.query(
      'ALTER TABLE identity_account_admissions RENAME TO identity_account_admissions_saved',
    );
    try {
      const report = await inspectReleaseWaiting(deps);
      expect(report).toContainEqual({ runId: fixture.context.runId, status: 'compatible' });
      expect(
        (
          await database.pool.query(
            'SELECT * FROM identity_account_admissions_saved ORDER BY user_id',
          )
        ).rows,
      ).toEqual(before.rows);
    } finally {
      await database.pool.query(
        'ALTER TABLE identity_account_admissions_saved RENAME TO identity_account_admissions',
      );
      await database.pool.query('DELETE FROM installation_admin WHERE user_id=$1', [
        fixture.actor.userId,
      ]);
    }
  });

  it('keeps a historical waiting point readable when its snapshot cannot be adapted', async () => {
    const fixture = await legacyWaiting(undefined, DELEGATION_TOOL_IDS, true);
    await rejectApproval({ pool: database.pool }, fixture.actor.userId, fixture.approvalId, {
      idempotency_key: randomUUID(),
    });
    const view = await getRunView(
      deps,
      fixture.actor.userId,
      fixture.context.conversationId,
      fixture.context.runId,
    );
    expect(view).toMatchObject({
      status: 'suspended_approval',
      can_resume: false,
      waiting: { checkpoint_id: fixture.checkpointId },
    });
    await expect(resume(fixture)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  });

  it('safely ignores retired propose_task/request_cancel_task stored on an existing Bot row during admission', async () => {
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'authority-test-model');
    const conversationId = await createFixtureConversation(database.pool, actor.userId);
    await database.pool.query(
      `UPDATE personal_bots b
          SET config = jsonb_set(
                b.config,
                '{tool_ids}',
                '["list_tasks","create_reminder","propose_task","request_cancel_task"]'::jsonb
              )
         FROM conversations c
        WHERE c.id = $1 AND c.bot_id = b.id`,
      [conversationId],
    );
    const started = await startConversationRun(
      deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: conversationId,
        raw_text: '查看提醒',
        idempotency_key: randomUUID(),
      },
      null,
    );
    expect(started.context?.allowlist).toContain('list_tasks');
    expect(started.context?.allowlist).toContain('create_reminder');
    expect(started.context?.allowlist).not.toContain('propose_task');
    expect(started.context?.allowlist).not.toContain('request_cancel_task');
  });

  it('permits terminal unknown usage after a known checkpoint when a later actual request has no usage', async () => {
    const fixture = await scriptedModel([
      {
        type: 'complete',
        reply: { message: { content: 'known', tool_calls: [] }, usage: { total_tokens: 100 } },
      },
      {
        type: 'complete',
        reply: { message: { content: 'missing usage', tool_calls: [] }, usage: null },
      },
    ]);
    await fixture.session.call(fixture.frame(8000));
    await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 100) }));
    await fixture.session.call(fixture.frame(7900));
    expect(
      await fixture.session.call(
        request('finish_goal', {
          goal_result: doneGoal('missing usage'),
          usage: { iterations: 2, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    expect(fixture.events.at(-1)?.type).toBe('thread.completed');
    expect(fixture.calls()).toBe(2);
  });
  it('retains only acknowledged provider deltas when a streamed request fails and counts that request once', async () => {
    const fixture = await scriptedModel([
      [
        { type: 'delta', delta: 'accepted prefix 😀' },
        {
          type: 'failed',
          error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
          usage: { total_tokens: 37 },
        },
      ],
    ]);
    const model = fixture.frame(8000);
    if (model.type !== 'model') throw new Error('expected model operation');
    await expect(fixture.session.call(model)).resolves.toEqual({
      type: 'delta',
      delta: 'accepted prefix 😀',
    });
    const next = request('model_next', { model_ref: model.model_ref });
    await expect(fixture.session.call(next)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(
      fixture.session.call(request('answer', { delta: 'fabricated output' })),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(fixture.events).toEqual([]);
    await fixture.session.call(request('answer', { delta: 'accepted prefix 😀' }));
    await expect(fixture.session.call(next)).resolves.toMatchObject({
      type: 'failed',
      error: { code: 'HARNESS_CONTEXT_LIMIT' },
      usage: { total_tokens: 37 },
    });
    await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 37) }));
    await fixture.session.call(
      request('finish', {
        outcome: 'failed',
        usage: { iterations: 1, tokens: 37 },
        error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
      }),
    );
    expect(fixture.calls()).toBe(1);
    expect(fixture.events.map((event) => event.type)).toEqual(['message.delta', 'thread.failed']);
    expect(fixture.events[0]).toMatchObject({ payload: { delta: 'accepted prefix 😀' } });
    expect(await listRunEvents(database.pool, fixture.actor.userId, fixture.context.runId)).toEqual(
      fixture.events,
    );
  });
});
