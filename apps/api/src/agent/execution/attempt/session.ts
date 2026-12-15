import { hasBlockingInvocationFailure } from '../../tools/invocations/run-state.js';
import {
  writeHarnessSnapshotWithinTransaction,
  readLatestAttemptSnapshotId,
  suspendRunWithinTransaction,
  lockRun,
  type LockedRun,
  appendEvent,
  lockPendingPrivateDisclosure,
  releasePrivateDisclosure,
  requirePool,
  verifyAccountMemoryDisclosure,
} from '../../../features/conversations/public.js';
import { createFinishHandlers, type FinishGoalReply } from '../result/finish.js';
import { decodeCurrentSnapshot } from '../../harness/snapshot-codec.js';
import { createModelHandlers, type ModelStartReply } from './model.js';
import { createToolHandlers, type ToolInvokeReply, type ToolReserveReply } from './tools.js';
import type { AttemptState } from './state.js';
import type { PoolClient } from 'pg';
import { lockViewerAccess, type ViewerAuthKind } from '../../../features/identity/public.js';
import {
  HARNESS_R3_PROTOCOL_VERSION,
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  HarnessRequestSchema,
  type HarnessContextMeasurement,
  type HarnessModelStep,
  type HarnessObservation,
  type HarnessRequest,
  type HarnessR3ContextStart,
  type HarnessStart,
} from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { forbidden, stateConflict } from '../../../platform/errors.js';
import { hasRejectedDocumentApproval } from '../../../features/approvals/public.js';
import { readRunContextSource } from '../../tools/invocations/context-query.js';
import { assertContextSourcesAuthorized } from '../../tools/invocations/context-source.js';
import { GOAL_CONTROL_TOOL } from '../../tools/goal-control.js';
import { validateWorkspaceGrant } from '../../../features/workspaces/public.js';
import type { ConversationDeps, EventWriter, RunContext } from '../contracts.js';
import { withRunTransaction } from '../driver/ownership.js';
import { readSnapshot } from './restore-snapshot.js';
import { createPauseHandlers } from './pause.js';
import { guardHarnessStart, loadHarnessSession } from './load.js';
import { createSnapshotValidator } from './snapshot.js';
import { buildHarnessStart } from './context.js';
import { authorizePrivateOutput, persistAttemptOutput } from '../result/private-output.js';

export const sessionAborts = new Map<string, Set<AbortController>>();

type OperationInput<T extends HarnessRequest['type']> = Omit<
  Extract<HarnessRequest, { type: T }>,
  'type' | 'protocol' | 'request_ref'
>;
type OperationControl =
  | { type: Exclude<HarnessRequest['type'], 'finish'> }
  | Pick<Extract<HarnessRequest, { type: 'finish' }>, 'type' | 'outcome'>;
type ReplySource =
  | { type: Exclude<HarnessRequest['type'], 'context_source'> }
  | { type: 'context_source'; invocation_id: string };

/** Transfer the reply synchronously without mutating it or starting the next operation. */
type AcceptReply<T> = (reply: T) => undefined;

export interface HarnessSessionOperations {
  measureContext(input: OperationInput<'measure_context'>): Promise<HarnessContextMeasurement>;
  startModel(
    input: OperationInput<'model'> & { model_ref: string },
    accept: AcceptReply<ModelStartReply>,
  ): Promise<void>;
  nextModel(modelRef: string, accept: AcceptReply<HarnessModelStep>): Promise<void>;
  emitDelta(delta: string): Promise<{ accepted: true }>;
  reserveTool(input: OperationInput<'reserve'>): Promise<ToolReserveReply>;
  invokeTool(input: OperationInput<'invoke'>, accept: AcceptReply<ToolInvokeReply>): Promise<void>;
  readContextSource(
    input: OperationInput<'context_source'>,
    accept: AcceptReply<HarnessObservation>,
  ): Promise<void>;
  pauseProbe(input: OperationInput<'pause_probe'>): Promise<{ pending: boolean }>;
  pausePoint(input: OperationInput<'pause_point'>): Promise<{ paused: boolean }>;
  writeSnapshot(
    snapshot: OperationInput<'snapshot'>['context'],
  ): Promise<{ checkpoint_ref: string }>;
  suspend(input: OperationInput<'suspend'>): Promise<{ suspended: true }>;
  finishGoal(input: OperationInput<'finish_goal'>): Promise<FinishGoalReply>;
  finish(input: OperationInput<'finish'>): Promise<{ accepted: true }>;
}

export interface HarnessSession {
  start: HarnessStart | HarnessR3ContextStart;
  guardStart(accept: AcceptReply<HarnessStart | HarnessR3ContextStart>): Promise<void>;
  operations: HarnessSessionOperations;
  /** Schema-checked in-process requests for fixtures; runtime uses typed operations. */
  handleRequest(request: HarnessRequest): Promise<unknown>;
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
  viewerExtensionTokenId?: string | null,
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
  const tools = context.authorizationRevision ? [...start.tools, GOAL_CONTROL_TOOL] : start.tools;
  const attemptState: AttemptState = {
    stopped: false,
    correctingGoal:
      (initial.snapshot?.version === 3 || initial.snapshot?.version === 4) &&
      initial.snapshot.native_state.closing_goal,
    lastSnapshot: initial.snapshot,
    delivered: new Set(initial.snapshot?.tool_refs ?? []),
    cumulative: { ...(initial.snapshot?.usage ?? { iterations: 0, tokens: 0 }) },
    modelStarted:
      (initial.snapshot?.version === 3 || initial.snapshot?.version === 4) &&
      initial.snapshot.usage.iterations > 0,
    latestModelMessage:
      initial.snapshot?.version === 3 || initial.snapshot?.version === 4
        ? initial.snapshot.native_state.pending_model
        : null,
    modelToolCount: initial.snapshot?.tool_refs.length ?? 0,
    nextPermit: false,
    lastModelInputTokens: null,
    measuredForCompact: false,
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
      if (context.workspaceGrant) validateWorkspaceGrant(context.ownerId, context.workspaceGrant);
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
    const memoryVerified =
      privateOutput &&
      !context.feishuDocx &&
      (await verifyAccountMemoryDisclosure(pool, context.ownerId, context.runId));
    const open = privateOutput
      ? await withRunTransaction(pool, context.ownership, async (client) => {
          // Terminal facts have already committed; a delta still needs a running attempt.
          await lockRun(client, context, event.type === 'message.delta');
          if (
            !(await lockViewerAccess(
              client,
              context.ownerId,
              viewerSessionId ?? null,
              viewerExtensionTokenId,
              viewerAuthKind,
            ))
          )
            throw forbidden('viewer authorization revoked');
          const pending =
            !!context.feishuDocx ||
            !!(await lockPendingPrivateDisclosure(client, context.ownerId, event));
          if (
            pending &&
            ((!context.feishuDocx && !memoryVerified) ||
              !(await authorizePrivateOutput(client, context)))
          )
            throw forbidden('private output authority unavailable');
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
    'auto_compact' in start,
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
  const modelHandlers = createModelHandlers(environment);
  const toolHandlers = createToolHandlers(environment, send);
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
    if (!context.feishuDocx || !potentiallyPrivate || !result) {
      transfer();
      return;
    }
    await guarded(async (client) => {
      if (request.type === 'context_source')
        await assertContextSourcesAuthorized(client, { ...context, signal: sessionSignal }, [
          request.invocation_id,
        ]);
      else await authorizePrivateOutput(client, context);
      sessionSignal.throwIfAborted();
      transfer();
    });
  }

  async function beforeOperation(request: OperationControl): Promise<void> {
    if (
      context.compactControl &&
      request.type !== 'pause_probe' &&
      request.type !== 'pause_point' &&
      request.type !== 'finish'
    )
      throw stateConflict('compact control cannot execute conversational actions');
    if (
      context.compactControl &&
      request.type === 'finish' &&
      request.outcome === 'done' &&
      (!initial.snapshot || !initial.compact)
    )
      throw stateConflict('compact control requires a published successor');
    // Skip redundant empty guarded transactions on hot delta streaming steps:
    // `emitDelta` and terminal `nextModelStep` each enforce full transactional authority.
    if (request.type !== 'model_next' && request.type !== 'answer') {
      await guarded(async () => undefined);
    } else if (attemptState.stopped || sessionSignal.aborted) {
      throw stateConflict('harness attempt stopped');
    }
    if (attemptState.modelStream && request.type === 'finish' && request.outcome !== 'done')
      await modelHandlers.close();
    if (attemptState.modelStream && request.type !== 'model_next' && request.type !== 'answer')
      throw stateConflict('model stream must complete before another action');
    if (
      (request.type === 'pause_probe' || request.type === 'pause_point') &&
      !(
        ((context.executionProfile === 'pause/1' ||
          context.executionProfile === 'pause-memory/1') &&
          start.protocol === HARNESS_R3_PROTOCOL_VERSION) ||
        (context.executionProfile === 'compact-memory/1' &&
          start.protocol === HARNESS_CONTEXT_PROTOCOL_VERSION)
      )
    )
      throw stateConflict('pause protocol not enabled for Run');
  }

  async function readContextSource({ invocation_id, view }: OperationInput<'context_source'>) {
    if (!attemptState.delivered.has(invocation_id))
      throw forbidden('context source outside accepted Run references');
    const observation = await guarded((client) =>
      readRunContextSource(client, context, invocation_id, view),
    );
    await guarded(async () => undefined);
    return observation;
  }

  async function writeSnapshot(snapshotInput: OperationInput<'snapshot'>['context']) {
    const snapshot = decodeCurrentSnapshot(snapshotInput);
    const id = await guarded(async (client) => {
      await validateSnapshot(client, snapshot);
      return writeHarnessSnapshotWithinTransaction(client, context, snapshot, start.protocol);
    });
    attemptState.lastSnapshot = snapshot;
    return { checkpoint_ref: id };
  }

  async function suspend(request: OperationInput<'suspend'>): Promise<{ suspended: true }> {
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
      return persistAttemptOutput(client, context, () =>
        appendEvent(client, context, 'message.delta', { ...eventPayload(context), delta }),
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

  function assertSnapshotVersion(snapshot: { version: number }): void {
    if ((start.protocol === HARNESS_CONTEXT_PROTOCOL_VERSION) !== (snapshot.version === 4))
      throw stateConflict('snapshot version does not match protocol');
  }

  const operations: HarnessSessionOperations = {
    measureContext: ({ messages, remaining_tokens, max_output_tokens }) =>
      runDirect({ type: 'measure_context' }, () =>
        modelHandlers.model({
          type: 'measure_context',
          messages,
          remaining_tokens,
          max_output_tokens,
        }),
      ),
    startModel: (input, accept) =>
      transferDirect(
        { type: 'model' },
        () =>
          modelHandlers.model(
            {
              type: 'model',
              messages: input.messages,
              remaining_tokens: input.remaining_tokens,
              max_output_tokens: input.max_output_tokens,
            },
            input.model_ref,
          ),
        accept,
      ),
    nextModel: (modelRef, accept) =>
      transferDirect({ type: 'model_next' }, () => modelHandlers.next(modelRef), accept),
    emitDelta: (delta) => runDirect({ type: 'answer' }, () => emitDelta(delta)),
    reserveTool: (input) => runDirect({ type: 'reserve' }, () => toolHandlers.reserve(input)),
    invokeTool: (input, accept) =>
      transferDirect({ type: 'invoke' }, () => toolHandlers.invoke(input), accept),
    readContextSource: (input, accept) =>
      transferDirect(
        { type: 'context_source', invocation_id: input.invocation_id },
        () => readContextSource(input),
        accept,
      ),
    pauseProbe: (input) =>
      runDirect({ type: 'pause_probe' }, () => {
        if (input.auto_compact && start.protocol !== HARNESS_CONTEXT_PROTOCOL_VERSION)
          throw stateConflict('automatic compact proposal requires harness/v8');
        return pauseHandlers.pauseProbe(input);
      }),
    pausePoint: (input) =>
      runDirect({ type: 'pause_point' }, () => {
        assertSnapshotVersion(input.context);
        return pauseHandlers.pausePoint(input);
      }),
    writeSnapshot: (snapshot) =>
      runDirect({ type: 'snapshot' }, () => {
        assertSnapshotVersion(snapshot);
        return writeSnapshot(snapshot);
      }),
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
    handleRequest: async (suppliedRequest) => {
      const request = HarnessRequestSchema.parse(suppliedRequest);
      if (request.protocol !== start.protocol)
        throw stateConflict('harness protocol version conflict');
      return await dispatchRequest(request);
    },
  };

  async function dispatchRequest(request: HarnessRequest): Promise<unknown> {
    await beforeOperation(request);
    if (request.type === 'pause_probe') return pauseHandlers.pauseProbe(request);
    if (request.type === 'pause_point') return await pauseHandlers.pausePoint(request);
    if (request.type === 'model_next') return modelHandlers.next(request.model_ref);
    if (request.type === 'context_source') return await readContextSource(request);
    if (request.type === 'measure_context') return await modelHandlers.model(request);
    if (request.type === 'model')
      return await modelHandlers.model(request, request.request_ref, { rawFrames: true });
    if (request.type === 'reserve') return await toolHandlers.reserve(request);
    if (request.type === 'invoke') return await toolHandlers.invoke(request);
    if (request.type === 'snapshot') return await writeSnapshot(request.context);
    if (request.type === 'suspend') return await suspend(request);
    if (request.type === 'answer') return await emitDelta(request.delta);
    if (request.type === 'finish_goal') return await finishHandlers.finishGoal(request);
    if (request.type !== 'finish') throw stateConflict('unsupported terminal control');
    return await finishHandlers.finish(request);
  }
}
