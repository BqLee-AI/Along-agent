import { MAX_PARALLEL_READ_CALLS, type HarnessUsage } from '../../platform/harness-contracts';
import { canonicalJson } from '../../platform/canonical-json.js';
import type { ThreadEvent } from '@along/stream-protocol';
import { ApplicationError, forbidden, stateConflict } from '../../platform/errors.js';
import { invokeTool, reserveToolInvocation, reserveToolBatch } from '../tools/gateway.js';
import { readRunInvocationStates } from '../tools/invocations/run-state.js';
import type { ToolOutcome, ToolPayload } from '../tools/contracts.js';
import { appendEvent } from '../../features/conversations/public.js';
import { DelegatedWorkspaceReadInputSchema } from '../tools/schemas.js';
import { formLearnQuery } from './learn-query.js';
import {
  approvalAuthorizesActions,
  assertActionsUnblocked,
  type AttemptEnvironment,
} from './state.js';

export interface ToolReservation {
  call_key: string;
  tool_id: string;
  args: Record<string, unknown>;
}
export type ToolBatchReply = { invocation_ids: string[] } | { pause_requested: true };
export type ToolReserveReply = { invocation_id: string } | { pause_requested: true };
export type ToolInvokeReply = ToolOutcome | { outcome: ToolOutcome; auxiliary_usage: HarnessUsage };

/** Reservation and acceptance remain synchronous; there is no second execution queue. */
export function createToolHandlers(
  environment: AttemptEnvironment,
  send: (event: ThreadEvent) => Promise<void>,
  permitsBatch: (names: readonly string[]) => Promise<boolean>,
) {
  const {
    pool,
    deps,
    context,
    initial,
    state: attemptState,
    guarded,
    assertActionAuthority,
    sessionSignal,
  } = environment;
  const eventPayload = (context: AttemptEnvironment['context']) => ({
    conversation_id: context.conversationId,
    run_id: context.runId,
  });
  async function approvalEvents(
    payload: Extract<
      ToolPayload,
      { kind: 'approval' | 'document_approval' | 'browser_approval' | 'desktop_approval' }
    >,
  ): Promise<void> {
    if (
      payload.kind === 'document_approval' ||
      payload.kind === 'browser_approval' ||
      payload.kind === 'desktop_approval'
    ) {
      const prefix =
        payload.kind === 'browser_approval'
          ? 'browser'
          : payload.kind === 'desktop_approval'
            ? 'desktop'
            : 'document';
      const event = await guarded((client) =>
        appendEvent(client, context, 'approval_required', {
          ...eventPayload(context),
          approval_id: payload.approval.approval_id,
          card_id: `${prefix}-approval:${payload.approval.approval_id}`,
          presentation_hash: payload.approval.presentation_hash,
        }),
      );
      await send(event);
      return;
    }
    const events = await guarded(async (client) => [
      await appendEvent(client, context, 'card.proposed', {
        ...eventPayload(context),
        card_id: payload.card_id,
        schema_version: 'v1',
        wall_time: payload.approval.wallTime,
        timezone_id: payload.approval.timezoneId,
        original_text: payload.original_text,
      }),
      await appendEvent(client, context, 'approval_required', {
        ...eventPayload(context),
        approval_id: payload.approval.approvalId,
        card_id: payload.card_id,
        presentation_hash: payload.approval.presentationHash,
      }),
    ]);
    for (const event of events) await send(event);
  }
  // Only the gateway's exact reservation can exempt sibling failures from
  // preflight. Never infer membership from model IDs or adjacent slot numbers.
  let activeBatch: ReadonlySet<string> | undefined;
  function consumePermit() {
    if (!attemptState.nextPermit)
      throw stateConflict('tool reservation requires a safe-point permit');
    attemptState.nextPermit = false;
    if (attemptState.correctingGoal)
      throw stateConflict('goal correction cannot reserve business actions');
    if (!approvalAuthorizesActions(initial.approval))
      throw forbidden('rejected approval cannot authorize another action');
  }
  async function reserveBatch(inputs: readonly ToolReservation[]): Promise<ToolBatchReply> {
    // Consume once, before yielding. A new probe may not turn an old proposal
    // into another set of slots after any of its results has been delivered.
    consumePermit();
    const calls = attemptState.latestModelMessage?.tool_calls;
    if (
      !calls ||
      calls.length !== inputs.length ||
      inputs.length < 2 ||
      inputs.length > MAX_PARALLEL_READ_CALLS ||
      context.followup ||
      attemptState.modelToolCount !== attemptState.delivered.size ||
      new Set(calls.map((call) => call.id)).size !== calls.length
    )
      throw stateConflict('invalid parallel proposal');
    const reservations = inputs.map(({ call_key, tool_id, args }, index) => {
      const call = calls[index]!.function;
      let proposed: unknown;
      try {
        proposed = JSON.parse(call.arguments);
      } catch {
        throw stateConflict('batch differs from accepted proposal');
      }
      if (
        call.name !== tool_id ||
        call_key !== `harness/${attemptState.modelToolCount + index + 1}` ||
        canonicalJson(proposed, 'invalid proposal') !== canonicalJson(args, 'invalid arguments')
      )
        throw stateConflict('batch differs from accepted proposal');
      return { callKey: call_key, toolId: tool_id, args };
    });
    if (!(await permitsBatch(inputs.map((input) => input.tool_id))))
      throw forbidden('batch outside model catalog');
    await guarded(assertActionAuthority);
    const reserved = await reserveToolBatch(
      pool,
      { ...context, signal: sessionSignal },
      reservations,
      { deferOnPause: true },
    );
    if ('pauseRequested' in reserved) return { pause_requested: true };
    await guarded(async () => undefined);
    activeBatch = new Set(reserved.invocationIds);
    return { invocation_ids: reserved.invocationIds };
  }
  async function reserve(request: ToolReservation): Promise<ToolReserveReply> {
    consumePermit();
    if ((attemptState.latestModelMessage?.tool_calls.length ?? 0) > 1)
      throw stateConflict('parallel proposal cannot reserve a single slot');
    if (!context.allowlist.includes(request.tool_id))
      throw forbidden('tool outside frozen Run grant');
    if (context.followup) {
      const args = DelegatedWorkspaceReadInputSchema.safeParse(request.args);
      if (
        request.tool_id !== 'workspace_read' ||
        !args.success ||
        args.data.workspace_id !== context.followup.workspaceId ||
        args.data.path !== context.followup.path
      )
        throw forbidden('tool target outside scheduled followup');
    }
    await guarded(async (client) => {
      await assertActionAuthority(client);
      const states = await readRunInvocationStates(client, context);
      assertActionsUnblocked(states, initial.snapshot?.tool_refs);
      const accepted = states.filter((row) => row.state === 'completed').length;
      if (accepted >= 64)
        throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '工具引用达到安全上限，已停下。');
      if (request.call_key !== `harness/${accepted + 1}`)
        throw stateConflict('invalid next harness slot');
    });
    const reservation = {
      callKey: request.call_key,
      toolId: request.tool_id,
      args: request.args,
    };
    const toolCtx = { ...context, signal: sessionSignal };
    const reserved = await reserveToolInvocation(pool, toolCtx, reservation, {
      deferOnPause: true,
    });
    if ('pauseRequested' in reserved) return { pause_requested: true };
    await guarded(async () => undefined);
    return { invocation_id: reserved.invocationId };
  }
  async function invoke(
    request: {
      invocation_id: string;
      tool_id: string;
      args: Record<string, unknown>;
    },
    batchSignal?: AbortSignal,
  ): Promise<ToolInvokeReply> {
    if (attemptState.correctingGoal)
      throw stateConflict('goal correction cannot invoke business actions');
    if (!approvalAuthorizesActions(initial.approval))
      throw forbidden('rejected approval cannot authorize another action');
    if (initial.snapshot?.tool_refs.includes(request.invocation_id))
      throw stateConflict('resume consumes stored observations without reinvoking them');
    await guarded(async (client) => {
      await assertActionAuthority(client);
      const states = await readRunInvocationStates(client, context);
      const batch = activeBatch?.has(request.invocation_id) ? activeBatch : undefined;
      assertActionsUnblocked(states, initial.snapshot?.tool_refs, request.invocation_id, batch);
    });
    const iterationsBefore = attemptState.cumulative.iterations;
    if (request.tool_id === 'browser_use') {
      attemptState.ephemeralBrowserImage = null;
    }
    const outcome = await invokeTool(
      pool,
      {
        ...context,
        signal: batchSignal ? AbortSignal.any([sessionSignal, batchSignal]) : sessionSignal,
        ...(initial.approval?.kind === 'browser' ? { browserApproval: initial.approval } : {}),
        ...(initial.approval?.kind === 'desktop' ? { desktopApproval: initial.approval } : {}),
        ...(request.tool_id === 'desktop_use'
          ? {
              desktopHub: deps.desktopHub,
              desktopUse: context.desktopUse,
              modelImageInput: context.modelImageInput,
              onEphemeralDesktopImage: (image) => {
                const current = attemptState.ephemeralDesktopImages ?? [];
                // Maintain at most 2 latest screenshots in memory (never written to PG/snapshot).
                attemptState.ephemeralDesktopImages = [...current, image].slice(-2);
              },
            }
          : {}),
        ...(request.tool_id === 'browser_use'
          ? {
              onEphemeralBrowserImage: (image) => {
                attemptState.ephemeralBrowserImage = image;
              },
            }
          : {}),
        ...(request.tool_id === 'learn_docs_search'
          ? { formLearnQuery: (signal: AbortSignal) => formLearnQuery(environment, signal) }
          : {}),
      },
      {
        invocationId: request.invocation_id,
        toolId: request.tool_id,
        args: request.args,
      },
    );
    await guarded(async () => undefined);
    if (
      !attemptState.delivered.has(outcome.invocationId) &&
      outcome.status === 'ok' &&
      (outcome.result.kind === 'approval' ||
        outcome.result.kind === 'document_approval' ||
        outcome.result.kind === 'browser_approval' ||
        outcome.result.kind === 'desktop_approval')
    )
      await approvalEvents(outcome.result);
    else if (
      !attemptState.delivered.has(outcome.invocationId) &&
      outcome.status === 'ok' &&
      outcome.result.kind === 'external_action_proposal'
    ) {
      // Emit a non-suspending `card.proposed` event so the UI renders the proposal card
      // live while the Run keeps streaming, without adding a 4th approval_ref (P1-06).
      const proposal = outcome.result;
      const proposalEvent = await guarded((client) =>
        appendEvent(client, context, 'card.proposed', {
          ...eventPayload(context),
          card_id: `external-action-proposal:${proposal.approval_id}`,
          schema_version: 'external_action_proposal/v1',
          approval_kind: proposal.approval_kind,
          approval_id: proposal.approval_id,
          action_kind: proposal.action_kind,
          presentation_hash: proposal.presentation_hash,
          expires_at: proposal.expires_at,
        }),
      );
      await send(proposalEvent);
    }
    attemptState.delivered.add(outcome.invocationId);
    if (
      activeBatch &&
      attemptState.delivered.size === attemptState.modelToolCount + activeBatch.size
    )
      activeBatch = undefined;
    return attemptState.cumulative.iterations === iterationsBefore
      ? outcome
      : { outcome, auxiliary_usage: { ...attemptState.cumulative } };
  }
  return { reserve, reserveBatch, invoke };
}
