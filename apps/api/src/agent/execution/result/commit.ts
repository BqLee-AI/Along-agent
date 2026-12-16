import type { PoolClient } from 'pg';
import { GoalResultSchema } from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { stateConflict } from '../../../platform/errors.js';
import type { RunContext } from '../contracts.js';
import { interruptedGoalResult } from './goal-result.js';
import {
  commitTerminalFacts,
  type TerminalFactOptions,
} from '../../../features/conversations/public.js';
import { hasPrivateOutput } from './private-output.js';

const COMPACT_CONTROL_DONE_GOAL = GoalResultSchema.parse({
  status: 'completed',
  outcomes: [{ description: 'conversation_compact', status: 'achieved', receipt_refs: [] }],
  clarification: null,
  answer: '会话上下文已压缩。',
});

function compactControlInterruptedGoal(status: 'failed' | 'cancelled') {
  return GoalResultSchema.parse({
    status: status === 'cancelled' ? 'cancelled' : 'blocked',
    outcomes: [{ description: 'conversation_compact', status: 'not_done', receipt_refs: [] }],
    clarification: null,
    answer: status === 'cancelled' ? '会话上下文压缩已取消。' : '会话上下文压缩未完成。',
  });
}

export async function commitTerminal(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId' | 'requestId'>,
  status: 'done' | 'failed' | 'cancelled',
  payload: unknown,
  options?: TerminalFactOptions,
): Promise<ThreadEvent> {
  // The caller holds current attempt -> Run; the message and visible terminal
  // checkpoint are part of that same transaction, including persistence faults.
  const run = (
    await client.query<{ revision: string | null; followup: boolean; compact_control: boolean }>(
      `SELECT frozen_context->>'authorization_revision' AS revision,
              COALESCE(frozen_context ? 'followup', false) AS followup,
              COALESCE((frozen_context->>'compactControl')::boolean, false) AS compact_control
         FROM agent_runs WHERE id=$1 AND owner_id=$2`,
      [context.runId, context.ownerId],
    )
  ).rows[0];
  let goal = null;
  if (run?.compact_control) {
    goal = status === 'done' ? COMPACT_CONTROL_DONE_GOAL : compactControlInterruptedGoal(status);
    payload = { ...(payload as Record<string, unknown>), goal_result: goal };
  } else if (run?.revision === 'delegation/1') {
    const supplied =
      payload && typeof payload === 'object' && 'goal_result' in payload
        ? payload.goal_result
        : undefined;
    if (supplied === undefined && status === 'done' && !options?.prepareGoal)
      throw stateConflict('delegated terminal result is required');
    if (!options?.prepareGoal) {
      goal =
        supplied === undefined
          ? await interruptedGoalResult(client, context, status as 'failed' | 'cancelled')
          : GoalResultSchema.parse(supplied);
      payload = { ...(payload as Record<string, unknown>), goal_result: goal };
    }
  }
  const excludeAssistantFromHistory = await hasPrivateOutput(client, context);
  // Migration 0021 constrains agent_runs.goal_result to delegation/1 Runs; keep
  // compactControl's column NULL while retaining goal_result in the SSE v2 event payload.
  return commitTerminalFacts(client, context, status, payload, run?.compact_control ? null : goal, {
    ...options,
    excludeAssistantFromHistory,
    ...(run?.followup || run?.compact_control ? { suppressAssistantMessage: true } : {}),
  });
}
