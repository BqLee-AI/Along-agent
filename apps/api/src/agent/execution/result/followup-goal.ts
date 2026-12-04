import type { GoalResult } from '@along/contracts';
import type { PoolClient } from 'pg';
import {
  hasFollowupDocumentAuthority,
  recordFollowupOutcome,
} from '../../../features/followups/public.js';
import { hashBytes } from '../../../features/workspaces/public.js';
import { stateConflict } from '../../../platform/errors.js';
import { readAcceptedInvocationResult } from '../../tools/invocations/accepted-result.js';
import type { RunContext } from '../contracts.js';

type FollowupContext = Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId'>;

/** Only machine-readable judgment and an exact, fresh read reference cross this boundary. */
export async function finishFollowupGoal(
  client: PoolClient,
  context: FollowupContext,
  followup: NonNullable<RunContext['followup']>,
  goal: GoalResult,
): Promise<GoalResult> {
  const { ownerId, conversationId, runId, attemptId } = context;
  const binding = { ownerId, conversationId, runId, ...followup };
  if (goal.status === 'completed') {
    const [outcome] = goal.outcomes;
    const answer = goal.answer;
    const ref = outcome?.receipt_refs[0];
    if (
      (answer !== 'condition_met' && answer !== 'condition_not_met') ||
      goal.outcomes.length !== 1 ||
      outcome?.status !== 'achieved' ||
      outcome.receipt_refs.length !== 1 ||
      !ref ||
      outcome.create_resolution
    )
      throw stateConflict('followup requires exactly one judgment and one accepted document read');

    const {
      rows: [read],
    } = await client.query<{
      invocation_id: string;
      tool_id: string;
      result_version: number;
      approval_id: null;
      outcome_kind: string;
      accepted_result: unknown;
      grant: unknown;
    }>(
      `SELECT i.invocation_id,i.tool_id,i.result_version,i.approval_id,i.outcome_kind,
              i.accepted_result,f.workspace_grant AS grant
         FROM agent_followups f
         JOIN agent_event_inbox e ON e.id=$8 AND e.owner_id=f.owner_id AND e.conversation_id=f.conversation_id
           AND e.source='followup' AND e.source_key=f.id::text AND e.payload_hash=f.payload_hash
         JOIN tool_invocations i ON i.run_id=e.run_id AND i.owner_id=e.owner_id AND i.conversation_id=e.conversation_id
        WHERE i.invocation_id=$1 AND i.owner_id=$2 AND i.conversation_id=$3 AND i.run_id=$4
          AND i.first_attempt_id=$5 AND i.accepted_attempt_id=$5 AND i.accepted_at >= e.handed_off_at
          AND i.tool_id='workspace_read' AND i.state='completed' AND i.outcome_kind='success'
          AND i.frozen_context->'workspaceGrant'=f.workspace_grant
          AND f.id=$6 AND f.workspace_id=$7 AND f.document_path=$9`,
      [
        ref,
        ownerId,
        conversationId,
        runId,
        attemptId,
        followup.followupId,
        followup.workspaceId,
        followup.eventId,
        followup.path,
      ],
    );
    if (!read) throw stateConflict('followup lacks a successful read from this attempt');
    if (!(await hasFollowupDocumentAuthority(client, { ...binding, grant: read.grant }))) {
      await recordFollowupOutcome(client, binding, {
        outcome: 'needs_input',
        reason: 'document_scope_revoked',
      });
      return closedGoal('blocked', 'needs_input');
    }
    const accepted = await readAcceptedInvocationResult(client, context, read);
    const result = accepted.status === 'ok' ? accepted.result : null;
    if (
      result?.kind !== 'read' ||
      result.workspace_id !== followup.workspaceId ||
      result.path !== followup.path
    )
      throw stateConflict('followup receipt is not a successful read of the delegated document');
    const bytes = Buffer.from(result.content, 'utf8');
    if (bytes.length !== result.byte_length || hashBytes(bytes) !== result.version)
      throw stateConflict('followup read receipt has inconsistent content evidence');

    await recordFollowupOutcome(client, binding, { outcome: answer, readInvocationId: ref });
    return {
      status: 'completed',
      clarification: null,
      answer,
      outcomes: [
        { description: '已复查委托指定的资料。', status: 'achieved', receipt_refs: [ref] },
      ],
    };
  }

  if (goal.status === 'partial')
    throw stateConflict('followup has one condition and cannot be partially complete');
  const outcome = goal.status === 'blocked' ? 'needs_input' : 'failed';
  const reason = goal.status === 'cancelled' ? 'run_cancelled' : 'condition_undetermined';
  await recordFollowupOutcome(client, binding, { outcome, reason });
  return closedGoal(goal.status, outcome);
}

function closedGoal(
  status: 'blocked' | 'unknown' | 'cancelled',
  outcome: 'needs_input' | 'failed',
): GoalResult {
  return {
    status,
    answer: outcome,
    clarification: null,
    outcomes: [
      {
        description: '复查未能判断约定条件。',
        status: status === 'unknown' ? 'unknown' : 'not_done',
        receipt_refs: [],
      },
    ],
  };
}
