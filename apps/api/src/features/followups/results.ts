import { workspaceGrantSchema, type WorkspaceGrant } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { notifyWakeTopic } from '../../db/signal-hub.js';
import {
  withOwnerTransaction,
  withSystemClient,
  withSystemTransaction,
} from '../../db/transaction.js';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { botScopeAllows, lockRunBotScope, type BotScope } from '../bots/public.js';
import { isActiveOwner } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import { backgroundRunningSql, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import {
  ownerRankSql,
  resolveWorkerConcurrencyBudget,
  runBounded,
} from '../../platform/scheduling/fairness.js';
import { currentReadableWorkspaceLabel, WorkspaceDeniedError } from '../workspaces/public.js';

export type FollowupOutcome = 'condition_met' | 'condition_not_met' | 'needs_input' | 'failed';
export type FollowupDeliveryStatus = 'pending' | 'unknown' | 'accepted';

type Binding = { ownerId: string; conversationId: string; runId: string };
type Target = Binding & { workspaceId: string; path: string; grant: unknown };
type Result =
  | { outcome: 'condition_met' | 'condition_not_met'; readInvocationId: string }
  | { outcome: 'needs_input' | 'failed'; reason: string };

export async function canReadFollowupDocument(
  client: PoolClient,
  scope: BotScope,
  ownerId: string,
  grant: WorkspaceGrant,
  path: string,
): Promise<boolean> {
  return (
    botScopeAllows(scope, 'workspace_read', grant.workspace_id) &&
    (await currentReadableWorkspaceLabel(client, ownerId, grant, path)) !== null
  );
}

/** Both result acceptance and new in-app intake recheck current authority. */
export async function hasFollowupDocumentAuthority(client: PoolClient, target: Target) {
  const { ownerId, workspaceId, path } = target;
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return false;
  const grant = workspaceGrantSchema.safeParse(target.grant);
  if (!grant.success || grant.data.owner_id !== ownerId || grant.data.workspace_id !== workspaceId)
    return false;
  try {
    const scope = await lockRunBotScope(client, target);
    return await canReadFollowupDocument(client, scope, ownerId, grant.data, path);
  } catch (error) {
    if (
      error instanceof WorkspaceDeniedError ||
      (error instanceof ApplicationError && error.errorCode === 'FORBIDDEN')
    )
      return false;
    throw error;
  }
}

/** The caller commits this outcome in its guarded terminal transaction. */
export async function recordFollowupOutcome(
  client: PoolClient,
  binding: Binding & { followupId: string; eventId: string },
  result: Result,
): Promise<void> {
  const inserted = await client.query(
    `INSERT INTO agent_followup_results(followup_id,run_id,outcome,reason,read_invocation_id,delivery_status)
     SELECT f.id,e.run_id,$6,$7,$8,CASE WHEN $6='condition_met' THEN 'pending' END
       FROM agent_followups f
       JOIN agent_event_inbox e ON e.owner_id=f.owner_id AND e.conversation_id=f.conversation_id
         AND e.source='followup' AND e.source_key=f.id::text AND e.payload_hash=f.payload_hash
      WHERE f.id=$1 AND f.owner_id=$2 AND f.conversation_id=$3 AND e.id=$4 AND e.run_id=$5`,
    [
      binding.followupId,
      binding.ownerId,
      binding.conversationId,
      binding.eventId,
      binding.runId,
      result.outcome,
      'reason' in result ? result.reason : null,
      'readInvocationId' in result ? result.readInvocationId : null,
    ],
  );
  if (inserted.rowCount !== 1)
    throw stateConflict('followup outcome no longer has a valid handoff');
  await notifyWakeTopic(client, 'followups');
}

/** Runs that stop without finishing the structured goal still leave a durable result. */
async function reconcileTerminalRuns(client: PoolClient): Promise<number> {
  const inserted = await client.query(
    `WITH ranked AS (
       SELECT f.id,e.id AS event_id,e.run_id,r.status,r.ended_at,
              ${ownerRankSql('e.owner_id', 'r.ended_at NULLS FIRST,e.id')} AS position
         FROM agent_event_inbox e
         JOIN agent_followups f ON f.owner_id=e.owner_id AND f.conversation_id=e.conversation_id
           AND e.source_key=f.id::text AND e.payload_hash=f.payload_hash
         JOIN agent_runs r ON r.id=e.run_id
         JOIN conversations c ON c.id=e.conversation_id AND c.owner_id=e.owner_id
         LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
         LEFT JOIN agent_followup_results x ON x.run_id=r.id
        WHERE e.source='followup' AND r.status IN ('done','failed','cancelled') AND x.run_id IS NULL
          AND h.bot_id IS NULL
     ), terminal AS (
       SELECT ranked.id,ranked.run_id,ranked.status FROM ranked
       JOIN agent_event_inbox e ON e.id=ranked.event_id
       ORDER BY ranked.position,ranked.ended_at NULLS FIRST,e.id LIMIT 16 FOR UPDATE OF e SKIP LOCKED
     )
     INSERT INTO agent_followup_results(followup_id,run_id,outcome,reason)
     SELECT id,run_id,'failed',CASE status WHEN 'done' THEN 'verified_judgment_missing'
         WHEN 'cancelled' THEN 'run_cancelled' ELSE 'run_failed' END
       FROM terminal
     ON CONFLICT (followup_id) DO NOTHING`,
  );
  return inserted.rowCount ?? 0;
}

async function deliverPending(pool: Pool): Promise<number> {
  // A recorded intake can close an unknown effect. With no matching intake,
  // unknown is never eligible for a fresh delivery.
  const reconciled = await withSystemClient(pool, (client) =>
    client.query(
      `UPDATE agent_followup_results x SET delivery_status='accepted'
      FROM agent_followup_notices n
      JOIN agent_followups f ON f.id=n.followup_id
      JOIN conversations c ON c.id=f.conversation_id AND c.owner_id=f.owner_id
      LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
      WHERE n.followup_id=x.followup_id AND x.delivery_status IN ('pending','unknown')
        AND h.bot_id IS NULL`,
    ),
  );
  const pending = `FROM agent_followup_results x JOIN agent_followups f ON f.id=x.followup_id
       JOIN conversations c ON c.id=f.conversation_id AND c.owner_id=f.owner_id
       LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
      WHERE x.delivery_status='pending' AND h.bot_id IS NULL`;
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<{ id: string; ownerId: string }>(
      `SELECT x.followup_id AS id,f.owner_id AS "ownerId" ${pending} AND ${backgroundRunningSql('f.owner_id')}
      ORDER BY ${ownerRankSql('f.owner_id', 'x.recorded_at,x.followup_id')},x.recorded_at,x.followup_id LIMIT 16`,
    ),
  );
  // Each intake owns its transaction; never parallelize operations on a shared PG client.
  const results = await runBounded(
    rows,
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    ({ id, ownerId }) =>
      withOwnerTransaction(pool, ownerId, async (client) => {
        const active = await isActiveOwner(client, ownerId, { lock: 'share' });
        await lockOwner(client, ownerId);
        const {
          rows: [target],
        } = await client.query<Target & { followupId: string; recorded: string }>(
          `SELECT x.followup_id AS "followupId",x.run_id AS "runId",f.owner_id AS "ownerId",
            f.conversation_id AS "conversationId",f.workspace_id AS "workspaceId",
            f.document_path AS path,f.workspace_grant AS grant,x.recorded_at::text AS recorded
       ${pending} AND x.followup_id=$1 AND f.owner_id=$2 FOR UPDATE OF x SKIP LOCKED`,
          [id, ownerId],
        );
        if (!target) return 0;
        const skipped = await isBackgroundOpportunitySkipped(
          client,
          target.ownerId,
          target.recorded,
        );
        if (active && !skipped && (await hasFollowupDocumentAuthority(client, target))) {
          await client.query(
            `INSERT INTO agent_followup_notices(followup_id) VALUES ($1)
         ON CONFLICT (followup_id) DO NOTHING`,
            [target.followupId],
          );
          await client.query(
            `UPDATE agent_followup_results SET delivery_status='accepted' WHERE followup_id=$1`,
            [target.followupId],
          );
        } else {
          await client.query(
            `UPDATE agent_followup_results SET delivery_status=NULL,delivery_reason=$2
         WHERE followup_id=$1`,
            [id, skipped ? 'background_paused' : 'delivery_authority_revoked'],
          );
        }
        return 1;
      }),
  );
  let processed = reconciled.rowCount ?? 0;
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    processed += result.value;
  }
  return processed;
}

/** PG is the in-app channel. Intake and acceptance commit or roll back together. */
export async function processFollowupResults(pool: Pool): Promise<number> {
  const reconciled = await withSystemTransaction(pool, reconcileTerminalRuns);
  return reconciled + (await deliverPending(pool));
}
