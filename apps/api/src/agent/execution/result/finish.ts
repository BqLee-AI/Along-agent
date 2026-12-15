import { readLatestRunSnapshotPayload } from '../../../features/conversations/public.js';
import {
  HarnessR3SnapshotSchema,
  HistoricalHarnessSnapshotSchema,
  type GoalResult,
  type HarnessUsage,
} from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { ApplicationError, forbidden, stateConflict } from '../../../platform/errors.js';
import { validateDocumentApprovalsDone } from '../../../features/approvals/public.js';
import { readRunDocumentEvidence } from '../../tools/evidence/run-evidence.js';
import {
  hasBlockingInvocationFailure,
  readRunInvocationStates,
} from '../../tools/invocations/run-state.js';
import { approvalAuthorizesActions, type AttemptEnvironment } from '../../runtime/state.js';
import { persistAttemptOutput } from './private-output.js';
import { MissingResearchEvidence, validateGoalResult } from './goal-result.js';
import { finishFollowupGoal } from './followup-goal.js';
import { readRunApprovalDecision } from '../load-approval-decision.js';
import { commitTerminal } from './commit.js';

export type FinishGoalReply =
  | { accepted: true }
  | { accepted: false; code: 'INVALID_GOAL_RESULT'; message: string };

/** Complete terminal use cases; all evidence and facts use the attempt's guarded client. */
export function createFinishHandlers(
  environment: AttemptEnvironment,
  send: (event: ThreadEvent, privateOutput?: boolean) => Promise<void>,
) {
  const { context, initial, state: attemptState, guarded } = environment;
  const eventPayload = (context: AttemptEnvironment['context']) => ({
    conversation_id: context.conversationId,
    run_id: context.runId,
  });
  async function finishGoal(request: {
    goal_result: GoalResult;
    usage: HarnessUsage;
  }): Promise<FinishGoalReply> {
    if (context.executionProfile === 'compact-memory/1') {
      if (!attemptState.nextPermit)
        throw stateConflict('goal completion requires a safe-point permit');
      attemptState.nextPermit = false;
    }
    if (!context.authorizationRevision || !attemptState.modelStarted)
      throw stateConflict('goal completion requires delegated model execution');
    if (
      request.usage.iterations !== attemptState.cumulative.iterations ||
      request.usage.tokens !== attemptState.cumulative.tokens
    )
      throw stateConflict('goal usage must match accepted model steps');
    if (
      request.usage.iterations > context.maxIterations ||
      (request.usage.tokens !== null && request.usage.tokens > context.maxTokens)
    )
      throw new ApplicationError(429, 'BUDGET_EXCEEDED', '本轮推理预算用完，已停下。');
    const result = await guarded(async (client) => {
      let goal: GoalResult;
      try {
        goal = context.followup
          ? await finishFollowupGoal(client, context, context.followup, request.goal_result)
          : await validateGoalResult(client, context, request.goal_result);
      } catch (error) {
        const missingEvidence = error instanceof MissingResearchEvidence;
        if (
          missingEvidence ||
          (error instanceof ApplicationError && error.errorCode === 'STATE_CONFLICT')
        )
          return {
            accepted: false as const,
            code: 'INVALID_GOAL_RESULT' as const,
            message: error.message,
            closeGoal: !missingEvidence,
          };
        throw error;
      }
      // A supplied cancellation goal also contains model-controlled text.
      return persistAttemptOutput(client, context, () =>
        commitTerminal(client, context, goal.status === 'cancelled' ? 'cancelled' : 'done', {
          ...eventPayload(context),
          ...(goal.status === 'cancelled'
            ? { reason: 'harness_cancelled' }
            : { approval_id: null }),
          goal_result: goal,
          usage: attemptState.cumulative,
        }),
      );
    });
    if ('accepted' in result) {
      const { closeGoal, ...feedback } = result;
      if (closeGoal) attemptState.correctingGoal = true;
      return feedback;
    }
    attemptState.stopped = true;
    await send(result.event, result.privateOutput);
    return { accepted: true };
  }
  async function finish(request: {
    outcome: 'done' | 'failed' | 'cancelled';
    usage: HarnessUsage;
    error?: { code: string; message: string };
  }): Promise<{ accepted: true }> {
    if (
      !context.compactControl &&
      (context.executionProfile === 'pause/1' ||
        context.executionProfile === 'pause-memory/1' ||
        context.executionProfile === 'compact-memory/1') &&
      request.outcome === 'done'
    ) {
      if (!attemptState.nextPermit) throw stateConflict('completion requires a safe-point permit');
      attemptState.nextPermit = false;
    }
    if (context.authorizationRevision && request.outcome === 'done')
      throw stateConflict('delegated goal requires finish_goal');
    if (
      attemptState.modelStarted &&
      (request.usage.iterations !== attemptState.cumulative.iterations ||
        request.usage.tokens !== attemptState.cumulative.tokens)
    )
      throw stateConflict('terminal usage must match accepted model steps');
    const { event, privateOutput } = await guarded(async (client) => {
      // Interruption only accounts for accepted effects and deltas. Use the
      // already validated in-memory usage baseline instead of reopening private state.
      const previous =
        request.outcome !== 'done' && context.feishuDocx
          ? null
          : await readLatestRunSnapshotPayload(client, context);
      const baseline = previous
        ? context.executionProfile === 'compact-memory/1'
          ? HarnessR3SnapshotSchema.parse(previous.payload)
          : HistoricalHarnessSnapshotSchema.parse(previous.payload)
        : attemptState.lastSnapshot;
      if (
        baseline &&
        (request.usage.iterations < baseline.usage.iterations ||
          (baseline.usage.tokens !== null &&
            request.usage.tokens !== null &&
            request.usage.tokens < baseline.usage.tokens) ||
          (baseline.usage.iterations > 0 &&
            baseline.usage.tokens === null &&
            request.usage.tokens !== null))
      )
        throw stateConflict('terminal usage cannot move backwards');
      if (request.outcome === 'done') {
        if (initial.approval?.kind === 'document' && !approvalAuthorizesActions(initial.approval))
          throw forbidden('rejected approval cannot complete the original action');
        if (
          request.usage.iterations > context.maxIterations ||
          (request.usage.tokens !== null && request.usage.tokens > context.maxTokens)
        )
          throw new ApplicationError(429, 'BUDGET_EXCEEDED', '本轮推理预算用完，已停下。');
        const states = await readRunInvocationStates(client, context);
        for (const row of states) {
          if (row.state !== 'completed' || hasBlockingInvocationFailure(row))
            throw stateConflict('Run has unresolved tool effects');
          if (
            row.outcome_kind === 'approval_pending' &&
            row.approval_id &&
            (await readRunApprovalDecision(client, context, row.invocation_id, row.approval_id))
              .status === 'pending'
          )
            throw stateConflict('Run has unresolved approval');
          if (
            row.outcome_kind === 'approval_pending' &&
            !initial.snapshot?.tool_refs.includes(row.invocation_id)
          )
            throw stateConflict('approval requires explicit suspension and resume');
        }
        await validateDocumentApprovalsDone(
          client,
          context,
          await readRunDocumentEvidence(client, context),
        );
        if (!attemptState.modelStarted && attemptState.cumulative.iterations === 0)
          throw stateConflict('completion requires at least one accepted model step');
      }
      const payload =
        request.outcome === 'done'
          ? {
              ...eventPayload(context),
              approval_id: null,
            }
          : request.outcome === 'cancelled'
            ? { ...eventPayload(context), reason: 'harness_cancelled' }
            : {
                ...eventPayload(context),
                error: {
                  code: request.error?.code ?? 'HARNESS_EXITED',
                  message: request.error?.message ?? '原生执行失败。',
                  http_status: request.error?.code === 'BUDGET_EXCEEDED' ? 429 : 500,
                },
              };
      return persistAttemptOutput(
        client,
        context,
        () =>
          commitTerminal(client, context, request.outcome, {
            ...payload,
            ...(context.authorizationRevision ? { usage: attemptState.cumulative } : {}),
          }),
        request.outcome === 'done',
      );
    });
    attemptState.stopped = true;
    await send(event, privateOutput);
    return { accepted: true };
  }
  return { finishGoal, finish };
}
