import { readLatestRunSnapshotPayload } from '../../../features/conversations/public.js';
import { type GoalResult } from '@along/contracts';
import { HarnessR3SnapshotSchema, type HarnessUsage } from '../../../platform/harness-contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';
import type { AttemptEnvironment } from '../../runtime/state.js';
import { authorizePrivateOutput, stageAttemptOutput } from './private-output.js';
import { MissingResearchEvidence, validateGoalResult } from './goal-result.js';
import { finishFollowupGoal } from './followup-goal.js';
import { commitTerminal } from './commit.js';

export type FinishGoalReply =
  | { accepted: true }
  | { accepted: false; code: 'INVALID_GOAL_RESULT'; message: string };

/** Complete terminal use cases; all evidence and facts use the attempt's guarded client. */
export function createFinishHandlers(
  environment: AttemptEnvironment,
  send: (event: ThreadEvent, privateOutput?: boolean) => Promise<void>,
) {
  const { context, state: attemptState, guarded } = environment;
  const eventPayload = (context: AttemptEnvironment['context']) => ({
    conversation_id: context.conversationId,
    run_id: context.runId,
  });
  async function finishGoal(request: {
    goal_result: GoalResult;
    usage: HarnessUsage;
  }): Promise<FinishGoalReply> {
    if (!attemptState.nextPermit)
      throw stateConflict('goal completion requires a safe-point permit');
    attemptState.nextPermit = false;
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
      // Even cancellation text may disclose memory. Acquire its owner lock before
      // research evidence takes Bot FOR SHARE, and keep both through the terminal write.
      const { privateOutput, memory } = await authorizePrivateOutput(client, context);
      let goal: GoalResult;
      try {
        goal = context.followup
          ? await finishFollowupGoal(client, context, context.followup, request.goal_result)
          : await validateGoalResult(client, context, request.goal_result, memory);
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
      return stageAttemptOutput(
        client,
        context,
        privateOutput,
        await commitTerminal(client, context, goal.status === 'cancelled' ? 'cancelled' : 'done', {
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
    if (request.outcome === 'done' && !context.compactControl)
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
        ? HarnessR3SnapshotSchema.parse(previous.payload)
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
      const privateOutput =
        request.outcome === 'done' && (await authorizePrivateOutput(client, context)).privateOutput;
      return stageAttemptOutput(
        client,
        context,
        privateOutput,
        await commitTerminal(client, context, request.outcome, {
          ...payload,
          ...(context.authorizationRevision || context.compactControl
            ? { usage: attemptState.cumulative }
            : {}),
        }),
      );
    });
    attemptState.stopped = true;
    await send(event, privateOutput);
    return { accepted: true };
  }
  return { finishGoal, finish };
}
