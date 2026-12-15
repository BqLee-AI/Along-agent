import {
  hasBlockingInvocationFailure,
  readRunInvocationIdentities,
  readRunInvocationStates,
} from '../../tools/invocations/run-state.js';
import {
  listPendingApprovalRuns,
  hasPendingPauseWithinTransaction,
  writeHarnessSnapshotWithinTransaction,
  readLatestAttemptSnapshotId,
  suspendRunWithinTransaction,
  lockRun,
  type LockedRun,
  appendEvent,
  lockPendingPrivateDisclosure,
  releasePrivateDisclosure,
  requirePool,
  stagePrivateDisclosure,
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
  HARNESS_MAX_FRAME_BYTES,
  HarnessRequestSchema,
  type HarnessContextMeasurement,
  type HarnessModelStep,
  type HarnessObservation,
  type HarnessRequest,
  type HarnessR3ContextStart,
  type HarnessStart,
  RoutingEmbeddingSchema,
} from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { ApplicationError, forbidden, stateConflict } from '../../../platform/errors.js';
import { hasRejectedDocumentApproval } from '../../../features/approvals/public.js';
import { readInvocationSnapshots } from '../../tools/invocations/invocations.js';
import { readRunContextSource } from '../../tools/invocations/context-query.js';
import { assertContextSourcesAuthorized } from '../../tools/invocations/context-source.js';
import { GOAL_CONTROL_TOOL } from '../../tools/goal-control.js';
import { validateWorkspaceGrant } from '../../../features/workspaces/public.js';
import type { ConversationDeps, EventWriter, RunContext } from '../contracts.js';
import { routingRuntimeOf } from '../../routing/runtime-policy.js';
import { withRunTransaction } from '../driver/ownership.js';
import {
  readRoutingRecord,
  acceptRoutingDecision,
  decisionPayload,
  routingDecisionReply,
  insertRoutingRender,
  routingHash,
  type RoutingDecisionPayload,
  type RoutingRenderPayload,
} from '../../routing/routing-checkpoints.js';
import { readSnapshot } from './restore-snapshot.js';
import { readRunApprovalDecision } from '../load-approval-decision.js';
import { createPauseHandlers } from './pause.js';
import { guardHarnessStart, loadHarnessSession } from './load.js';
import { validateRoutingFacts } from './routing.js';
import { createSnapshotValidator } from './snapshot.js';
import { buildHarnessStart } from './context.js';
import { authorizePrivateOutput, persistAttemptOutput } from '../result/private-output.js';

export const sessionAborts = new Map<string, Set<AbortController>>();

type OperationInput<T extends HarnessRequest['type']> = Omit<
  Extract<HarnessRequest, { type: T }>,
  'type' | 'protocol' | 'request_ref'
>;
type RoutingOperation =
  | (OperationInput<'route_probe'> & { type: 'route_probe' })
  | (OperationInput<'route_decide'> & { type: 'route_decide' })
  | (OperationInput<'render_route_result'> & { type: 'render_route_result' });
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
  route(request: RoutingOperation): Promise<unknown>;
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
    initial.policy?.payload.policy ?? null,
    initial.eligible ? 'fresh_first_step' : 'disabled',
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
    facts: null,
    embedding: null,
    encodingCount: 0,
    encodingPending: false,
    routingDecision: initial.decision,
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
  const routing = routingRuntimeOf(deps);
  const policy = initial.policy?.payload.policy ?? null;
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
  async function routingEligible(client: PoolClient, locked: LockedRun): Promise<void> {
    if (
      !initial.eligible ||
      !policy ||
      policy.mode === 'off' ||
      locked.attempt.attempt_no !== 1 ||
      attemptState.modelStarted ||
      attemptState.lastSnapshot ||
      attemptState.cumulative.iterations !== 0 ||
      attemptState.cumulative.tokens !== 0 ||
      attemptState.routingDecision
    )
      throw stateConflict('routing requires fresh first step');
    if ((await readRunInvocationStates(client, context)).length)
      throw stateConflict('routing must precede tool reservation');
  }
  async function directInvocation(client: PoolClient, invocationId: string): Promise<void> {
    const decision = attemptState.routingDecision?.payload;
    if (!decision || decision.decision !== 'direct')
      throw stateConflict('routing direct decision missing');
    const rows = await readRunInvocationIdentities(client, context);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.invocation_id !== invocationId ||
      row.first_attempt_id !== context.attemptId ||
      row.call_key !== 'harness/1' ||
      row.execution_kind !== 'read_only' ||
      row.tool_id !== decision.tool_id ||
      row.args_hash !== decision.args_hash
    )
      throw stateConflict('routing direct requires unique original invocation');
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
  const toolHandlers = createToolHandlers(environment, directInvocation, send);
  const finishHandlers = createFinishHandlers(environment, send, directInvocation);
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
    const isDeltaStep =
      (request.type === 'model' || request.type === 'model_next') &&
      typeof result === 'object' &&
      result !== null &&
      'type' in result &&
      (result as { type?: unknown }).type === 'delta';
    if (!context.feishuDocx || !potentiallyPrivate || !result || isDeltaStep) {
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
    if (
      attemptState.routingDecision?.payload.decision === 'direct' &&
      (request.type === 'model' ||
        request.type === 'measure_context' ||
        request.type === 'model_next' ||
        request.type === 'suspend' ||
        request.type === 'answer')
    )
      throw forbidden('routing direct cannot call model or accept native answer');
    if (
      initial.eligible &&
      !attemptState.routingDecision &&
      (request.type === 'model' ||
        request.type === 'measure_context' ||
        request.type === 'reserve' ||
        request.type === 'invoke')
    )
      throw stateConflict('routing requires terminal decision before original path');
  }

  function stopOnRoutingError(type: HarnessRequest['type']): void {
    if (
      type === 'route_probe' ||
      type === 'route_decide' ||
      type === 'render_route_result' ||
      attemptState.routingDecision?.payload.decision === 'direct'
    ) {
      attemptState.stopped = true;
      sessionController.abort();
    }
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
    try {
      await beforeDirectOperation?.();
      await beforeOperation(request);
      return await action();
    } catch (error) {
      stopOnRoutingError(request.type);
      throw error;
    }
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
    route: async (request) => {
      await beforeDirectOperation?.();
      return dispatchRequest(request);
    },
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
      try {
        const request = HarnessRequestSchema.parse(suppliedRequest);
        if (request.protocol !== start.protocol)
          throw stateConflict('harness protocol version conflict');
        return await dispatchRequest(request);
      } catch (error) {
        stopOnRoutingError(suppliedRequest.type);
        throw error;
      }
    },
  };

  async function dispatchRequest(request: HarnessRequest | RoutingOperation): Promise<unknown> {
    try {
      await beforeOperation(request);
      if (request.type === 'pause_probe') return pauseHandlers.pauseProbe(request);
      if (request.type === 'pause_point') return await pauseHandlers.pausePoint(request);
      if (request.type === 'route_probe') {
        if (request.stage === 'facts') {
          return await guarded(async (client, locked) => {
            await routingEligible(client, locked);
            if (attemptState.facts || attemptState.encodingCount || attemptState.encodingPending)
              throw stateConflict('routing facts probe out of order');
            const pending = await listPendingApprovalRuns(client, context);
            let hasPendingApproval = false;
            for (const run of pending) {
              const decision = await readRunApprovalDecision(
                client,
                {
                  ownerId: context.ownerId,
                  conversationId: context.conversationId,
                  runId: run.id,
                },
                run.waiting_invocation_id,
                run.waiting_approval_id,
              );
              if (decision.status === 'pending') hasPendingApproval = true;
            }
            attemptState.facts = validateRoutingFacts(
              routing.facts(
                {
                  messageId: context.userMessageId!,
                  text: context.inputText,
                  messages: context.messages!.map(({ role, content }) => ({ role, content })),
                  hasPendingApproval,
                  workspaceSelected: !!context.workspaceGrant || !!context.workspaceGrants?.length,
                },
                policy!,
              ),
              context,
              policy,
            );
            return structuredClone(attemptState.facts);
          });
        }
        const cached = await guarded(async (client, locked) => {
          await routingEligible(client, locked);
          if (
            !attemptState.facts ||
            request.facts_ref !== attemptState.facts.facts_ref ||
            !attemptState.facts.eligible ||
            attemptState.facts.rule_intent !== null ||
            attemptState.encodingCount ||
            attemptState.encodingPending
          )
            throw stateConflict('routing embedding probe out of order');
          attemptState.encodingCount = 1;
          attemptState.encodingPending = true;
          return attemptState.facts;
        });
        try {
          const encoded = RoutingEmbeddingSchema.parse(
            await routing.embedding(context.inputText, cached, policy!, sessionSignal),
          );
          return await guarded(async (client, locked) => {
            await routingEligible(client, locked);
            if (
              encoded.facts_ref !== cached.facts_ref ||
              encoded.input_sha256 !== cached.input_sha256 ||
              encoded.bundle_sha256 !== cached.bundle_sha256
            )
              throw stateConflict('routing embedding evidence binding conflict');
            attemptState.embedding = encoded;
            return structuredClone(encoded);
          });
        } finally {
          attemptState.encodingPending = false;
        }
      }
      if (request.type === 'route_decide') {
        const accepted = await guarded(async (client, locked) => {
          if (
            attemptState.encodingPending ||
            !attemptState.facts ||
            request.facts_ref !== attemptState.facts.facts_ref ||
            !initial.policy ||
            !policy ||
            policy.mode === 'off'
          )
            throw stateConflict('routing decision requires cached completed evidence');
          const candidate =
            request.decision === 'direct'
              ? (attemptState.facts.candidates.find(
                  (entry) => entry.intent === request.candidate_intent,
                ) ?? null)
              : null;
          const payload = decisionPayload(
            context,
            initial.policy.id,
            attemptState.facts,
            attemptState.embedding,
            attemptState.encodingCount,
            request.decision,
            request.reason,
            candidate,
          );
          const previous = await readRoutingRecord<RoutingDecisionPayload>(
            client,
            context,
            'harness_routing_decision',
          );
          if (previous) {
            if (request.candidate_intent !== previous.payload.intent)
              throw stateConflict('routing decision is immutable');
            return acceptRoutingDecision(client, context, payload);
          }
          if (
            context.executionProfile === 'pause/1' ||
            context.executionProfile === 'pause-memory/1' ||
            context.executionProfile === 'compact-memory/1'
          ) {
            const pending = await hasPendingPauseWithinTransaction(client, context);
            if (pending) return null;
          }
          await routingEligible(client, locked);
          if (request.decision === 'fallback') {
            if (request.candidate_intent !== null)
              throw stateConflict('fallback cannot authorize candidate');
          } else {
            if (
              !candidate ||
              !attemptState.facts.eligible ||
              policy.mode !== 'enforce' ||
              !policy.direct_intents.includes(candidate.intent) ||
              !context.allowlist.includes(candidate.tool_id) ||
              routing.choose(attemptState.facts, attemptState.embedding, policy) !==
                candidate.intent
            )
              throw forbidden('routing direct not authorized by cached evidence and frozen policy');
          }
          return acceptRoutingDecision(client, context, payload);
        });
        if (!accepted) return { pause_requested: true };
        attemptState.routingDecision = accepted;
        return routingDecisionReply(accepted);
      }
      if (request.type === 'render_route_result') {
        const prepared = await guarded(async (client) => {
          if (
            !attemptState.routingDecision ||
            attemptState.routingDecision.payload.decision !== 'direct' ||
            request.decision_ref !== attemptState.routingDecision.id ||
            !policy ||
            policy.mode === 'off' ||
            request.template_revision !== policy.renderer_revision ||
            attemptState.modelStarted ||
            !attemptState.lastSnapshot ||
            attemptState.lastSnapshot.waiting ||
            attemptState.lastSnapshot.tool_refs.length !== 1 ||
            attemptState.lastSnapshot.tool_refs[0] !== request.invocation_ref ||
            attemptState.lastSnapshot.usage.iterations !== 0 ||
            attemptState.lastSnapshot.usage.tokens !== 0 ||
            !attemptState.delivered.has(request.invocation_ref)
          )
            throw stateConflict('routing render requires accepted result and zero-model snapshot');
          await directInvocation(client, request.invocation_ref);
          const previous = await readRoutingRecord<RoutingRenderPayload>(
            client,
            context,
            'harness_routing_render',
          );
          if (previous) {
            if (
              previous.payload.decision_ref !== request.decision_ref ||
              previous.payload.invocation_ref !== request.invocation_ref ||
              previous.payload.template_revision !== request.template_revision
            )
              throw stateConflict('routing render is immutable');
            return null;
          }
          await assertContextSourcesAuthorized(client, context, [request.invocation_ref]);
          const accepted = (
            await readInvocationSnapshots(client, context, [request.invocation_ref])
          )[0];
          if (!accepted || accepted.result.status !== 'ok')
            throw stateConflict('routing requires successful accepted result');
          return accepted.result;
        });
        if (prepared === null) return { rendered: true };
        // Pure projection and all byte/chunk preparation deliberately happen outside locks.
        let text: string;
        try {
          text = routing.render(attemptState.routingDecision!.payload.intent!, prepared);
        } catch (error) {
          if (error instanceof Error && error.message === 'ROUTING_RENDER_CAPACITY')
            throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '只读结果超过完整展示容量。');
          throw error;
        }
        if (!text || Buffer.byteLength(text, 'utf8') > HARNESS_MAX_FRAME_BYTES)
          throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '只读结果超过完整展示容量。');
        const chunks: string[] = [];
        let chunk = '';
        for (const scalar of text) {
          if (chunk.length + scalar.length > 4000) {
            chunks.push(chunk);
            chunk = '';
          }
          chunk += scalar;
        }
        if (chunk) chunks.push(chunk);
        const { events, privateOutput } = await guarded(async (client) => {
          await directInvocation(client, request.invocation_ref);
          await assertContextSourcesAuthorized(client, context, [request.invocation_ref]);
          if (await readRoutingRecord(client, context, 'harness_routing_render'))
            throw stateConflict('routing render already accepted');
          // Trusted direct rendering reads the invocation result rather than
          // the model's frozen memory. A Feishu result still needs its grant.
          const privateOutput =
            !!context.feishuDocx && (await authorizePrivateOutput(client, context));
          const events: ThreadEvent[] = [];
          for (const delta of chunks) {
            const event = await appendEvent(client, context, 'message.delta', {
              ...eventPayload(context),
              delta,
            });
            if (privateOutput)
              await stagePrivateDisclosure(
                client,
                event,
                context.feishuDocx ? 'feishu_docx' : 'account_memory',
              );
            events.push(event);
          }
          await insertRoutingRender(client, context, {
            decision_ref: request.decision_ref,
            invocation_ref: request.invocation_ref,
            template_revision: request.template_revision,
            body_sha256: routingHash(text),
            chunk_count: chunks.length,
          });
          return { events, privateOutput };
        });
        for (const event of events) {
          await guarded(async () => undefined);
          await send(event, privateOutput);
        }
        return { rendered: true };
      }
      if (request.type === 'model_next') return modelHandlers.next(request.model_ref);
      if (request.type === 'context_source') return await readContextSource(request);
      if (request.type === 'measure_context') return await modelHandlers.model(request);
      if (request.type === 'model') return await modelHandlers.model(request, request.request_ref);
      if (request.type === 'reserve') return await toolHandlers.reserve(request);
      if (request.type === 'invoke') return await toolHandlers.invoke(request);
      if (request.type === 'snapshot') return await writeSnapshot(request.context);
      if (request.type === 'suspend') return await suspend(request);
      if (request.type === 'answer') return await emitDelta(request.delta);
      if (request.type === 'finish_goal') return await finishHandlers.finishGoal(request);
      if (request.type !== 'finish') throw stateConflict('unsupported terminal control');
      return await finishHandlers.finish(request);
    } catch (error) {
      stopOnRoutingError(request.type);
      throw error;
    }
  }
}
