import type { PoolClient } from 'pg';
import type { GoalResult } from '@along/contracts';
import {
  DELEGATION_THREAD_PROTOCOL_VERSION,
  ThreadEventSchema,
  type ThreadEvent,
} from '@along/stream-protocol';
import { notifyRunChanged, notifyWakeTopic } from '../../../db/signal-hub.js';
import { stateConflict } from '../../../platform/errors.js';
import { appendCheckpoint } from './checkpoints.js';
import { finishAttempt } from './repository.js';
import {
  isActiveExecutionProfile,
  publicRunLifecycle,
  type RunLifecycle,
} from './execution-profile.js';
import { insertMessage } from './messages.js';
import type { RunContext } from '../contracts.js';

export async function appendEvent(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId' | 'requestId'>,
  type: ThreadEvent['type'],
  payload: unknown,
): Promise<ThreadEvent> {
  if (type === 'thread.started') {
    const authority = (
      await client.query<{ lifecycle: RunLifecycle | null }>(
        `SELECT frozen_context->>'execution_lifecycle' AS lifecycle
         FROM agent_runs WHERE id=$1 AND owner_id=$2`,
        [context.runId, context.ownerId],
      )
    ).rows[0];
    payload = {
      ...(payload as Record<string, unknown>),
      stream_protocol_version: DELEGATION_THREAD_PROTOCOL_VERSION,
      authorization_revision: 'delegation/1',
      execution_lifecycle: publicRunLifecycle(authority?.lifecycle),
    };
  }
  const event = ThreadEventSchema.parse({
    protocol_version: DELEGATION_THREAD_PROTOCOL_VERSION,
    seq: 1,
    type,
    payload,
    request_id: context.requestId,
  });
  event.seq = await appendCheckpoint(client, {
    ownerId: context.ownerId,
    attemptId: context.attemptId,
    kind: type,
    payloadJson: JSON.stringify({ type, payload, request_id: context.requestId }),
    protocol: event.protocol_version,
  });
  await notifyRunChanged(client, context.runId);
  return event;
}

export interface TerminalFactOptions {
  preserveAttemptStatus?: boolean;
  /** The terminal answer may depend on a Run-scoped private receipt. */
  excludeAssistantFromHistory?: boolean;
  suppressAssistantMessage?: boolean;
  /** Combines other owners' evidence with this transaction's one delta aggregation. */
  prepareGoal?: (client: PoolClient, answer: string) => Promise<GoalResult>;
}

export async function commitTerminalFacts(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId' | 'requestId'>,
  status: 'done' | 'failed' | 'cancelled',
  payload: unknown,
  goal: GoalResult | null,
  options?: TerminalFactOptions,
): Promise<ThreadEvent> {
  // The caller holds current attempt -> Run; the message and visible terminal
  // checkpoint are part of that same transaction, including persistence faults.
  // Failure and cancellation can preserve delivered output, not unpublished
  // private deltas that the owner stream never received.
  const deltas = await client.query<{ delta: string }>(
    `SELECT c.payload->'payload'->>'delta' AS delta FROM run_checkpoints c
      JOIN run_attempts a ON a.id=c.attempt_id WHERE a.run_id=$1 AND c.kind='message.delta'
      AND ($2 OR NOT EXISTS (
        SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id=a.run_id AND p.event_seq=c.event_seq
      ))
      ORDER BY c.event_seq`,
    [context.runId, status === 'done'],
  );
  const answer = deltas.rows.map((row) => row.delta).join('');
  if (options?.prepareGoal) {
    goal = await options.prepareGoal(client, answer);
    payload = { ...(payload as Record<string, unknown>), goal_result: goal };
  }
  // Only accepted assistant deltas become a message. A structured failure
  // without assistant output is a terminal event, not a synthesized turn.
  const text = goal?.answer ?? answer;
  if (text && !options?.suppressAssistantMessage) {
    // Admission and compact publication freeze visible history under this same
    // owner-scoped row lock. Hold it until the assistant message commits.
    const conversation = await client.query(
      'SELECT 1 FROM conversations WHERE id=$1 AND owner_id=$2 FOR UPDATE',
      [context.conversationId, context.ownerId],
    );
    if (!conversation.rowCount) throw stateConflict('conversation unavailable');
    await insertMessage(client, {
      ownerId: context.ownerId,
      conversationId: context.conversationId,
      role: 'assistant',
      content: text,
      requestId: null,
      sourceRunId: options?.excludeAssistantFromHistory ? context.runId : null,
      // Ordinary replies keep their Run identity without excluding them from future model context.
      ...(status === 'done' && !options?.excludeAssistantFromHistory
        ? { replyRunId: context.runId }
        : {}),
    });
  }
  const type =
    status === 'done'
      ? 'thread.completed'
      : status === 'failed'
        ? 'thread.failed'
        : 'thread.cancelled';
  await client.query(
    `UPDATE harness_pauses SET state='invalidated' WHERE owner_id=$1 AND run_id=$2 AND state IN ('pending','paused')`,
    [context.ownerId, context.runId],
  );
  const event = await appendEvent(client, context, type, payload);
  if (!options?.preserveAttemptStatus)
    await finishAttempt(client, context.attemptId, status === 'done' ? 'done' : 'failed');
  await client.query(
    `UPDATE agent_runs SET status=$2,ended_at=now(),waiting_checkpoint_id=NULL,
      waiting_invocation_id=NULL,waiting_approval_id=NULL,goal_result=$3::jsonb WHERE id=$1`,
    [context.runId, status, goal ? JSON.stringify(goal) : null],
  );
  // Terminal Run completion can unblock a queued followup in the same conversation
  // or release a pending IM/WeChat run reply delivery without waiting for fallback polling.
  await notifyWakeTopic(client, 'followups');
  await notifyWakeTopic(client, 'channel_deliveries');
  return event;
}

/**
 * Canonical active SSE v2 terminal eligibility shared by explicit cancel,
 * orphan recovery, compact interruption, and document rejection termination.
 * Only active compact-memory delegation/1 or compactControl Runs emit v2
 * goal_result terminals; retired historical profiles always use commitRetiredTerminal.
 */
export function isActiveV2Run(
  frozen:
    | {
        execution_profile?: string;
        authorization_revision?: string;
        compactControl?: boolean;
      }
    | null
    | undefined,
): boolean {
  return (
    !!frozen &&
    isActiveExecutionProfile(frozen.execution_profile) &&
    (frozen.authorization_revision === 'delegation/1' || frozen.compactControl === true)
  );
}

/**
 * Atomically stop or fail a retired non-v2 historical Run (e.g. via stopReleaseWaiting,
 * cancel, or orphan recovery) without fabricating a v2 delegated goal_result or mutating
 * historical checkpoints.
 */
export async function commitRetiredTerminal(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId' | 'requestId'>,
  status: 'cancelled' | 'failed',
  payload: Record<string, unknown>,
  options?: { preserveAttemptStatus?: boolean },
): Promise<void> {
  await client.query(
    `UPDATE harness_pauses SET state='invalidated' WHERE owner_id=$1 AND run_id=$2 AND state IN ('pending','paused')`,
    [context.ownerId, context.runId],
  );
  const kind = status === 'failed' ? 'thread.failed' : 'thread.cancelled';
  // Protocol 'retired' keeps this internal terminal record out of active SSE v2 projections
  // while satisfying run_checkpoints_kind_check without any migration change.
  await appendCheckpoint(client, {
    ownerId: context.ownerId,
    attemptId: context.attemptId,
    kind,
    payloadJson: JSON.stringify({
      type: kind,
      payload,
      request_id: context.requestId,
    }),
    protocol: 'retired',
  });
  if (!options?.preserveAttemptStatus) await finishAttempt(client, context.attemptId, 'failed');
  await client.query(
    `UPDATE agent_runs SET status=$2,ended_at=now(),waiting_checkpoint_id=NULL,
      waiting_invocation_id=NULL,waiting_approval_id=NULL,goal_result=NULL WHERE id=$1`,
    [context.runId, status],
  );
  await notifyRunChanged(client, context.runId);
  await notifyWakeTopic(client, 'followups');
  await notifyWakeTopic(client, 'channel_deliveries');
}

export async function commitRetiredCancellation(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId' | 'requestId'>,
  reason: string,
): Promise<void> {
  await commitRetiredTerminal(client, context, 'cancelled', {
    conversation_id: context.conversationId,
    run_id: context.runId,
    reason,
  });
}
