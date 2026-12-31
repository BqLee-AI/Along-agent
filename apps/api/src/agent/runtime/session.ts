import { hasBlockingInvocationFailure } from '../tools/invocations/run-state.js';
import {
  writeHarnessSnapshotWithinTransaction,
  readLatestAttemptSnapshotId,
  suspendRunWithinTransaction,
  lockRun,
  type LockedRun,
  appendEvent,
  assertLocalEmailReadDisclosure,
  lockPendingPrivateDisclosure,
  readRunDurableDisclosureSources,
  releasePrivateDisclosure,
  requirePool,
  runRequiresAccountMemoryDisclosure,
  runRequiresEmailDisclosure,
  verifyAccountMemoryDisclosure,
  verifyEmailReadDisclosure,
} from '../../features/conversations/public.js';
import { createFinishHandlers, type FinishGoalReply } from '../execution/result/finish.js';
import { createModelHandlers, type ModelStartReply } from './model.js';
import {
  createToolHandlers,
  type ToolInvokeReply,
  type ToolReserveReply,
  type ToolReservation,
  type ToolBatchReply,
} from './tools.js';
import type { AttemptState } from './state.js';
import type { PoolClient } from 'pg';
import { lockViewerAccess, type ViewerAuthKind } from '../../features/identity/public.js';
import { lockOwner } from '../../features/model-providers/public.js';
import { type GoalResult } from '@along/contracts';
import {
  HarnessModelInputSchema,
  HarnessR3SnapshotSchema,
  type HarnessContextMeasurement,
  type HarnessModelInput,
  type HarnessModelStep,
  type HarnessObservation,
  type HarnessR3ContextStart,
  type HarnessR3Snapshot,
  type HarnessUsage,
} from '../../platform/harness-contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { ApplicationError, forbidden, stateConflict } from '../../platform/errors.js';
import { rejection, reportContext, type ContextStep } from '../execution/context-diagnostics.js';
import { hasRejectedDocumentApproval } from '../../features/approvals/public.js';
import { readRunContextSource } from '../tools/invocations/context-query.js';
import { assertContextSourcesAuthorized } from '../tools/invocations/context-source.js';
import { readRunSkillScope } from '../tools/skill-scope.js';
import { lockRunBotScope } from '../../features/bots/public.js';
import { assertAccountMemoryScopeForRun } from '../../features/memory/public.js';
import { GOAL_CONTROL_TOOL } from '../tools/goal-control.js';
import type { ConversationDeps, EventWriter, RunContext } from '../execution/contracts.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { readSnapshot } from './restore-snapshot.js';
import { createPauseHandlers } from './pause.js';
import { guardHarnessStart, loadHarnessSession } from './load.js';
import { createSnapshotValidator } from './snapshot.js';
import { buildHarnessStart } from './context.js';
import { authorizePrivateOutput, stageAttemptOutput } from '../execution/result/private-output.js';

export const sessionAborts = new Map<string, Set<AbortController>>();

type SessionOperationKind =
  | 'measure_context'
  | 'model'
  | 'model_next'
  | 'answer'
  | 'reserve'
  | 'invoke'
  | 'context_source'
  | 'pause_probe'
  | 'pause_point'
  | 'snapshot'
  | 'suspend'
  | 'finish_goal'
  | 'finish';
type OperationControl =
  | { type: Exclude<SessionOperationKind, 'finish'> }
  | { type: 'finish'; outcome: 'done' | 'failed' | 'cancelled' };
type ReplySource =
  | { type: Exclude<SessionOperationKind, 'context_source' | 'invoke'> }
  | { type: 'invoke'; invocation_id: string; tool_id: string }
  | { type: 'context_source'; invocation_id: string };

/** Transfer the reply synchronously without mutating it or starting the next operation. */
type AcceptReply<T> = (reply: T) => undefined;

export interface HarnessSessionOperations {
  observeContext?: ((event: ContextStep) => void) | undefined;
  permitsTool?(name: string): Promise<boolean>;
  permitsBatch(names: readonly string[]): Promise<boolean>;
  measureContext(
    input: HarnessModelInput,
    currentInputIndex?: number,
  ): Promise<HarnessContextMeasurement>;
  startModel(
    input: HarnessModelInput & { model_ref: string },
    accept: AcceptReply<ModelStartReply>,
    currentInputIndex?: number,
  ): Promise<void>;
  nextModel(modelRef: string, accept: AcceptReply<HarnessModelStep>): Promise<void>;
  emitDelta(delta: string): Promise<{ accepted: true }>;
  reserveTool(input: ToolReservation): Promise<ToolReserveReply>;
  reserveToolBatch(inputs: readonly ToolReservation[]): Promise<ToolBatchReply>;
  invokeTool(
    input: { invocation_id: string; tool_id: string; args: Record<string, unknown> },
    accept: AcceptReply<ToolInvokeReply>,
    batchSignal?: AbortSignal,
  ): Promise<void>;
  readContextSource(
    input: { invocation_id: string; view: 'full' | 'projected' },
    accept: AcceptReply<HarnessObservation>,
  ): Promise<void>;
  pauseProbe(input?: Record<string, never>): Promise<{ pending: boolean }>;
  pausePoint(input: { context: HarnessR3Snapshot }): Promise<{ paused: boolean }>;
  writeSnapshot(snapshot: HarnessR3Snapshot): Promise<{ checkpoint_ref: string }>;
  suspend(input: {
    checkpoint_ref: string;
    invocation_id: string;
    approval_id: string;
  }): Promise<{ suspended: true }>;
  finishGoal(input: { goal_result: GoalResult; usage: HarnessUsage }): Promise<FinishGoalReply>;
  finish(input: {
    outcome: 'done' | 'failed' | 'cancelled';
    usage: HarnessUsage;
    error?: { code: string; message: string };
  }): Promise<{ accepted: true }>;
}

export interface HarnessSession {
  start: HarnessR3ContextStart;
  guardStart(accept: AcceptReply<HarnessR3ContextStart>): Promise<void>;
  operations: HarnessSessionOperations;
  close(): Promise<void>;
}

function eventPayload(context: RunContext) {
  return { conversation_id: context.conversationId, run_id: context.runId };
}

export async function createHarnessSession(
  deps: ConversationDeps,
  supplied: RunContext,
  write: EventWriter,
  signal: AbortSignal,
  privateDelivery: 'inline' | 'subscription' = 'inline',
  beforeDirectOperation?: () => Promise<void>,
  viewerSessionId?: string | null,
  viewerAuthKind?: ViewerAuthKind,
): Promise<HarnessSession> {
  const pool = requirePool(deps);
  const initial = await loadHarnessSession(pool, deps, supplied);
  const { context } = initial;
  const start = buildHarnessStart(
    context,
    initial.snapshot,
    initial.observations,
    initial.approval,
  );
  const tools = [...start.tools, GOAL_CONTROL_TOOL];
  const attemptState: AttemptState = {
    stopped: false,
    correctingGoal: initial.snapshot?.native_state.closing_goal ?? false,
    lastSnapshot: initial.snapshot,
    delivered: new Set(initial.snapshot?.tool_refs ?? []),
    cumulative: { ...(initial.snapshot?.usage ?? { iterations: 0, tokens: 0 }) },
    modelStarted: (initial.snapshot?.usage.iterations ?? 0) > 0,
    latestModelMessage: initial.snapshot?.native_state.pending_model ?? null,
    modelToolCount: initial.snapshot?.tool_refs.length ?? 0,
    nextPermit: false,
    lastModelInputTokens: null,
    ephemeralBrowserImage: null,
    modelStream: null,
  };
  const sessionController = new AbortController();
  const sessionSignal = AbortSignal.any([signal, sessionController.signal]);
  const modelController = new AbortController();
  const modelSignal = AbortSignal.any([sessionSignal, modelController.signal]);
  const controllers = sessionAborts.get(context.runId) ?? new Set<AbortController>();
  controllers.add(sessionController);
  sessionAborts.set(context.runId, controllers);
  async function guarded<T>(
    action: (client: PoolClient, locked: LockedRun) => Promise<T>,
  ): Promise<T> {
    if (attemptState.stopped || sessionSignal.aborted)
      throw stateConflict('harness attempt stopped');
    return withRunTransaction(pool, context.ownership, async (client) => {
      const locked = await lockRun(client, context);
      if (attemptState.stopped || sessionSignal.aborted)
        throw stateConflict('harness attempt stopped');
      return action(client, locked);
    });
  }
  async function assertActionAuthority(client: PoolClient): Promise<void> {
    if (
      context.authorizationRevision === 'delegation/1' &&
      (await hasRejectedDocumentApproval(client, context))
    )
      throw forbidden('rejected document approval cannot authorize another action');
  }
  async function send(event: ThreadEvent, privateOutput = false): Promise<void> {
    if (privateOutput && privateDelivery === 'subscription') return;
    if (privateOutput && write.ready && !(await write.ready()))
      throw stateConflict('client disconnected');
    // Check actual durable source set outside PG locks so email-only and email+feishu
    // (no memory) Runs are NOT rejected for memoryVerified=false, and revoked email
    // sources ALWAYS block inline disclosure even if memory/feishu remain valid (P0-04).
    const needsMemory =
      privateOutput &&
      (await runRequiresAccountMemoryDisclosure(pool, context.ownerId, context.runId));
    const needsEmail =
      privateOutput && (await runRequiresEmailDisclosure(pool, context.ownerId, context.runId));
    const memoryVerified = needsMemory
      ? await verifyAccountMemoryDisclosure(pool, context.ownerId, context.runId)
      : true;
    const emailVerified = needsEmail
      ? await verifyEmailReadDisclosure(pool, context.ownerId, context.runId, context.emailStanding)
      : true;
    const open = privateOutput
      ? await withRunTransaction(pool, context.ownership, async (client) => {
          // Terminal facts have already committed; a delta still needs a running attempt.
          await lockRun(client, context, event.type === 'message.delta');
          if (
            !(await lockViewerAccess(
              client,
              context.ownerId,
              viewerSessionId ?? null,
              viewerAuthKind,
            ))
          )
            throw forbidden('viewer authorization revoked');
          const pending =
            !!context.feishuDocx ||
            !!(await lockPendingPrivateDisclosure(client, context.ownerId, event));
          const durable = await readRunDurableDisclosureSources(
            client,
            context.ownerId,
            context.runId,
          );
          if (pending || durable.emailRead || durable.feishuDocx || durable.accountMemory) {
            // Establish users FOR SHARE (via lockViewerAccess) -> lockOwner BEFORE locking
            // email connection/folder rows or Bot/memory rows so inline disclosure never
            // forms a lockOwner <-> email_connections deadlock against concurrent revoke.
            await lockOwner(client, context.ownerId);
            if (durable.accountMemory && !memoryVerified)
              throw forbidden('private output authority unavailable');
            if (durable.emailRead && !emailVerified)
              throw forbidden('email disclosure authority unavailable');
            if (
              durable.emailRead &&
              !(await assertLocalEmailReadDisclosure(client, context.ownerId, context.runId))
            )
              throw forbidden('email disclosure authority unavailable');
            if (!(await authorizePrivateOutput(client, context)).privateOutput)
              throw forbidden('private output authority unavailable');
          }
          if (sessionSignal.aborted) throw stateConflict('harness attempt stopped');
          // Hand off to the sink before releasing the local authorization locks.
          const open = await write(event, 'held');
          if (open && pending) await releasePrivateDisclosure(client, event);
          return open;
        })
      : await write(event);
    if (!open) throw stateConflict('client disconnected');
  }
  const validateSnapshot = createSnapshotValidator(context, attemptState);
  const pauseHandlers = createPauseHandlers(
    context,
    attemptState,
    guarded,
    assertActionAuthority,
    validateSnapshot,
  );
  const environment = {
    pool,
    deps,
    context,
    initial,
    state: attemptState,
    tools,
    guarded,
    assertActionAuthority,
    sessionSignal,
    modelSignal,
    modelController,
  };
  const observer = deps.onContextDiagnostic;
  let dispatchedStep = 0;
  const observeContext = observer
    ? (event: ContextStep, failureCode?: string) => {
        const step = attemptState.cumulative.iterations + 1;
        if (event.phase === 'dispatched') dispatchedStep = step;
        // A failed SDK step only represents provider usage after the request was queued.
        const detail = failureCode && dispatchedStep !== step ? rejection(failureCode) : event;
        reportContext(observer, {
          runId: context.runId,
          attemptId: context.attemptId,
          step,
          ...detail,
        });
      }
    : undefined;
  const modelHandlers = createModelHandlers(environment, observeContext);
  const toolHandlers = createToolHandlers(environment, send, modelHandlers.permitsBatch);
  const finishHandlers = createFinishHandlers(environment, send);
  const guardStart: HarnessSession['guardStart'] = (accept) =>
    guardHarnessStart(pool, context, initial.snapshot, sessionSignal, () => accept(start));
  async function guardTransferredReply(
    request: ReplySource,
    result: unknown,
    transfer: () => undefined,
  ): Promise<void> {
    const potentiallyPrivate =
      request.type === 'invoke' ||
      request.type === 'context_source' ||
      request.type === 'model' ||
      request.type === 'model_next';
    const skillAuthority =
      context.executionProfile === 'compact-memory/skills/1' && potentiallyPrivate;
    if ((!context.feishuDocx && !skillAuthority) || !potentiallyPrivate || !result) {
      transfer();
      return;
    }
    await guarded(async (client) => {
      if (
        request.type === 'context_source' ||
        (request.type === 'invoke' &&
          request.tool_id === 'load_skill' &&
          typeof result === 'object' &&
          result !== null &&
          'status' in result &&
          result.status === 'ok')
      ) {
        // Source authorization already checks memory, Bot and active skills.
        // Keep its owner check before those locks rather than acquiring it last.
        await assertContextSourcesAuthorized(client, { ...context, signal: sessionSignal }, [
          request.invocation_id,
        ]);
      } else if (context.feishuDocx) {
        await authorizePrivateOutput(client, context);
      } else if (skillAuthority) {
        await assertAccountMemoryScopeForRun(client, context);
        await readRunSkillScope(client, context, await lockRunBotScope(client, context));
      }
      sessionSignal.throwIfAborted();
      transfer();
    });
  }

  async function beforeOperation(request: OperationControl): Promise<void> {
    if (attemptState.stopped || sessionSignal.aborted)
      throw stateConflict('harness attempt stopped');
    // Only preflight when local work precedes the first locked action. In particular,
    // stale attempts must fail before consuming tool permits or closing a live stream.
    if (
      request.type !== 'model_next' &&
      request.type !== 'answer' &&
      (attemptState.modelStream || request.type === 'reserve' || request.type === 'invoke')
    )
      await guarded(async () => undefined);
    if (attemptState.modelStream && request.type === 'finish' && request.outcome !== 'done')
      await modelHandlers.close();
    if (attemptState.modelStream && request.type !== 'model_next' && request.type !== 'answer')
      throw stateConflict('model stream must complete before another action');
  }

  async function readContextSource({
    invocation_id,
    view,
  }: {
    invocation_id: string;
    view: 'full' | 'projected';
  }) {
    const observation = await guarded((client) => {
      if (!attemptState.delivered.has(invocation_id))
        throw forbidden('context source outside accepted Run references');
      return readRunContextSource(client, context, invocation_id, view);
    });
    await guarded(async () => undefined);
    return observation;
  }

  async function writeSnapshot(snapshot: HarnessR3Snapshot) {
    const id = await guarded(async (client) => {
      snapshot = HarnessR3SnapshotSchema.parse(snapshot);
      await validateSnapshot(client, snapshot);
      return writeHarnessSnapshotWithinTransaction(client, context, snapshot, start.protocol);
    });
    attemptState.lastSnapshot = snapshot;
    return { checkpoint_ref: id };
  }

  async function suspend(request: {
    checkpoint_ref: string;
    invocation_id: string;
    approval_id: string;
  }): Promise<{ suspended: true }> {
    await guarded(async (client, locked) => {
      await assertActionAuthority(client);
      const latest = await readLatestAttemptSnapshotId(client, context.attemptId);
      if (latest !== request.checkpoint_ref)
        throw stateConflict('suspend requires latest attempt checkpoint');
      const snapshot = await readSnapshot(client, locked.run, request.checkpoint_ref);
      const { states } = await validateSnapshot(client, snapshot);
      if (
        snapshot.waiting?.invocation_id !== request.invocation_id ||
        snapshot.waiting.approval_id !== request.approval_id
      )
        throw stateConflict('suspend waiting reference conflict');
      if (initial.snapshot?.tool_refs.includes(request.invocation_id))
        throw stateConflict('original approval waiting point cannot suspend again');
      if (states.some((row) => row.state !== 'completed' || hasBlockingInvocationFailure(row)))
        throw stateConflict('cannot suspend unresolved tool effects');
      await suspendRunWithinTransaction(client, context, {
        checkpointId: request.checkpoint_ref,
        invocationId: request.invocation_id,
        approvalId: request.approval_id,
      });
    });
    attemptState.stopped = true;
    return { suspended: true };
  }

  async function emitDelta(delta: string): Promise<{ accepted: true }> {
    if (
      !attemptState.modelStream ||
      attemptState.modelStream.pendingDelta === null ||
      delta !== attemptState.modelStream.pendingDelta
    )
      throw stateConflict('native answer must match the accepted model delta');
    if (context.followup) {
      attemptState.modelStream.pendingDelta = null;
      return { accepted: true };
    }
    const { event, privateOutput } = await guarded(async (client) => {
      await assertActionAuthority(client);
      const { disclosureSource } = await authorizePrivateOutput(client, context);
      return stageAttemptOutput(
        client,
        disclosureSource,
        await appendEvent(client, context, 'message.delta', { ...eventPayload(context), delta }),
      );
    });
    await send(event, privateOutput);
    if (attemptState.modelStream) attemptState.modelStream.pendingDelta = null;
    return { accepted: true };
  }

  async function runDirect<T>(request: OperationControl, action: () => Promise<T>): Promise<T> {
    await beforeDirectOperation?.();
    await beforeOperation(request);
    return await action();
  }

  // Accept only transfers the reply; the runner continues outside the locks.
  function transferDirect<T>(
    request: OperationControl & ReplySource,
    action: () => Promise<T>,
    accept: AcceptReply<T>,
  ): Promise<void> {
    return runDirect(request, async () => {
      const reply = await action();
      await guardTransferredReply(request, reply, () => accept(reply));
    });
  }

  const validateModelInput = (input: HarnessModelInput) =>
    HarnessModelInputSchema.parse({
      messages: input.messages,
      remaining_tokens: input.remaining_tokens,
      max_output_tokens: input.max_output_tokens,
    });

  const operations: HarnessSessionOperations = {
    observeContext,
    permitsTool: modelHandlers.permitsTool,
    permitsBatch: modelHandlers.permitsBatch,
    measureContext: async (input, currentInputIndex) => {
      // Validate model input bounds before entering runDirect/DB transactions or row locks.
      const validated = validateModelInput(input);
      return runDirect({ type: 'measure_context' }, () =>
        modelHandlers.model(
          { type: 'measure_context', ...validated },
          undefined,
          currentInputIndex,
        ),
      );
    },
    startModel: async (input, accept, currentInputIndex) => {
      const step = attemptState.cumulative.iterations + 1;
      try {
        const validated = validateModelInput(input);
        return await transferDirect(
          { type: 'model' },
          () =>
            modelHandlers.model(
              { type: 'model', ...validated },
              input.model_ref,
              currentInputIndex,
            ),
          accept,
        );
      } catch (error) {
        if (dispatchedStep !== step && error instanceof ApplicationError)
          observeContext?.(rejection(error.errorCode));
        throw error;
      }
    },
    nextModel: (modelRef, accept) =>
      transferDirect({ type: 'model_next' }, () => modelHandlers.next(modelRef), accept),
    emitDelta: (delta) => runDirect({ type: 'answer' }, () => emitDelta(delta)),
    reserveTool: (input) => runDirect({ type: 'reserve' }, () => toolHandlers.reserve(input)),
    reserveToolBatch: (inputs) =>
      runDirect({ type: 'reserve' }, () => toolHandlers.reserveBatch(inputs)),
    invokeTool: (input, accept, batchSignal) =>
      transferDirect(
        { type: 'invoke', invocation_id: input.invocation_id, tool_id: input.tool_id },
        () => toolHandlers.invoke(input, batchSignal),
        accept,
      ),
    readContextSource: (input, accept) =>
      transferDirect(
        { type: 'context_source', invocation_id: input.invocation_id },
        () => readContextSource(input),
        accept,
      ),
    pauseProbe: () => runDirect({ type: 'pause_probe' }, () => pauseHandlers.pauseProbe()),
    pausePoint: (input) =>
      runDirect({ type: 'pause_point' }, () => pauseHandlers.pausePoint(input)),
    writeSnapshot: (snapshot) => runDirect({ type: 'snapshot' }, () => writeSnapshot(snapshot)),
    suspend: (input) => runDirect({ type: 'suspend' }, () => suspend(input)),
    finishGoal: (input) =>
      runDirect({ type: 'finish_goal' }, () => finishHandlers.finishGoal(input)),
    finish: (input) =>
      runDirect({ type: 'finish', outcome: input.outcome }, () => finishHandlers.finish(input)),
  };

  return {
    start,
    guardStart,
    operations,
    close: async () => {
      attemptState.stopped = true;
      sessionController.abort();
      controllers.delete(sessionController);
      if (!controllers.size && sessionAborts.get(context.runId) === controllers)
        sessionAborts.delete(context.runId);
      await modelHandlers.close();
    },
  };
}
