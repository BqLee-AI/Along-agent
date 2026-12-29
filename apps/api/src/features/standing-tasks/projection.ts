import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import {
  viewer,
  taskById,
  type Actor,
  type Channel,
  type FinalStatus,
  type Status,
} from './store.js';
import type { AuthorityProof, AuthoritySnapshot, StandingAuthority } from './authority.js';
import { listStandingRunActionProposals } from '../approvals/public.js';
import { canReadDraft } from './delivery.js';
import { isAuthorityDenied } from './guard.js';

type DeliveryStatus =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'failed'
  | 'unknown'
  | 'skipped'
  | 'recorded';
type DeliveryState = { channel: Channel; status: DeliveryStatus; reason: string | null };
type RunState = {
  taskId: string;
  id: string;
  trigger: 'scheduled' | 'trial';
  slotDisplay: string | null;
  status: FinalStatus | 'queued' | 'running';
  reason: string | null;
};
type StandingRunMetadata = RunState & {
  slotAt: string | null;
  startedAt: string;
  recordedAt: string;
  delivery:
    | (DeliveryState & { dueAt: string; permittedAt: string | null; recordedAt: string })
    | null;
};
export type StandingRunProjection = Omit<StandingRunMetadata, 'delivery'> & {
  draftAvailable: boolean;
  delivery:
    | (NonNullable<StandingRunMetadata['delivery']> & { conversationId: string | null })
    | null;
  actionBlocks?: Array<{
    ordinal: number;
    action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
    reason: string;
    action_correlation_key: string | null;
    blocked_by_approval_id: string | null;
    recorded_at: string;
  }>;
  actionProposals?: Array<{
    approval_id: string;
    ordinal: number;
    action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
    state: string;
    effect_state: string;
    blocked_by_approval_id: string | null;
  }>;
};
type ProjectionRow = RunState & {
  slotAt: Date | null;
  startedAt: Date;
  recordedAt: Date;
  permittedAt: Date | null;
  conversationId: string | null;
  authority: AuthoritySnapshot | null;
  proof: AuthorityProof | null;
  actionBlocks: StandingRunProjection['actionBlocks'] | null;
} & (
    | { delivery: DeliveryState; dueAt: Date; deliveryRecordedAt: Date }
    | { delivery: null; dueAt: null; deliveryRecordedAt: null }
  );

function formatRun(row: ProjectionRow): StandingRunMetadata {
  const { taskId, id, trigger, status, reason, slotAt, slotDisplay, startedAt, recordedAt } = row;
  return {
    taskId,
    id,
    trigger,
    status,
    reason,
    slotAt: slotAt?.toISOString() ?? null,
    slotDisplay,
    startedAt: startedAt.toISOString(),
    recordedAt: recordedAt.toISOString(),
    delivery:
      row.delivery !== null
        ? {
            ...row.delivery,
            dueAt: row.dueAt.toISOString(),
            permittedAt: row.permittedAt?.toISOString() ?? null,
            recordedAt: row.deliveryRecordedAt.toISOString(),
          }
        : null,
  };
}

// Oversight sees the facts only, not titles, prompts, evidence, or draft access.
export async function listStandingTaskRunProjection(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  options?: { taskId?: string; limit?: number },
): Promise<StandingRunMetadata[]> {
  const rows = await readRuns(
    client,
    ownerId,
    options?.taskId ?? null,
    options?.limit ?? 50,
    false,
  );
  return rows.map(formatRun);
}

async function readRuns(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  taskId: string | null,
  limit: number,
  evidence: boolean,
  focusRunId?: string,
) {
  const runRecordedAt = 'COALESCE(r.result_recorded_at,r.handoff_started_at,r.created_at)';
  const deliveryRecordedAt = 'COALESCE(cd.updated_at,r.delivery_recorded_at)';
  const order = evidence
    ? `${focusRunId ? '(r.id=$4) DESC,' : ''}r.created_at DESC,r.id DESC`
    : // Keep recent delivery transitions even when the corresponding run is old.
      `GREATEST(${deliveryRecordedAt},${runRecordedAt}) DESC,
       COALESCE(${deliveryRecordedAt} >= ${runRecordedAt},false) DESC,r.id`;
  return (
    await client.query<ProjectionRow>(
      `SELECT r.standing_task_id AS "taskId",r.id,r.trigger_kind AS trigger,r.slot_at AS "slotAt",
       r.slot_display AS "slotDisplay",COALESCE(r.handoff_started_at,r.created_at) AS "startedAt",
       ${runRecordedAt} AS "recordedAt",
       COALESCE(r.result_status,CASE WHEN r.handoff_started_at IS NULL THEN 'queued' ELSE 'running' END) AS status,
       r.result_reason AS reason,
       CASE
         WHEN cd.id IS NOT NULL THEN jsonb_build_object(
           'channel','wechat','status',cd.status,'reason',cd.failure_code
         )
         WHEN r.delivery_channel IS NOT NULL THEN jsonb_build_object(
           'channel',r.delivery_channel,'status',r.delivery_status,'reason',r.delivery_reason
         )
       END AS delivery,
       CASE
         WHEN cd.id IS NOT NULL THEN COALESCE(
           CASE
             WHEN jsonb_typeof(cd.metadata_json->'due_at') = 'string'
              AND cd.metadata_json->>'due_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}'
             THEN (cd.metadata_json->>'due_at')::timestamptz
           END,
           cd.eligible_at
         )
         ELSE r.delivery_due_at
       END AS "dueAt",
       CASE WHEN cd.id IS NOT NULL THEN cd.permitted_at ELSE r.delivery_permitted_at END AS "permittedAt",
       CASE WHEN cd.id IS NOT NULL THEN cd.updated_at ELSE r.delivery_recorded_at END AS "deliveryRecordedAt",
       ${evidence ? 'CASE WHEN cd.id IS NOT NULL THEN NULL::uuid ELSE r.delivery_conversation_id END AS "conversationId",r.draft_authority AS authority,r.draft_proof AS proof,r.action_blocks AS "actionBlocks"' : 'NULL AS "conversationId",NULL AS authority,NULL AS proof,NULL AS "actionBlocks"'}
     FROM standing_task_runs r
     LEFT JOIN channel_deliveries cd
       ON cd.owner_id=r.owner_id AND cd.channel_kind='wechat_ilink'
      AND cd.source_kind='standing' AND cd.source_id=r.id::text
     WHERE r.owner_id=$1 AND ($2::uuid IS NULL OR r.standing_task_id=$2)
     ORDER BY ${order} LIMIT $3`,
      [owner, taskId, Math.min(100, Math.max(1, limit)), ...(focusRunId ? [focusRunId] : [])],
    )
  ).rows;
}

export async function readStandingTaskBoundary(client: Pick<PoolClient, 'query'>, ownerId: string) {
  const { rows } = await client.query<Record<Status, number>>(
    `SELECT count(*) FILTER (WHERE status='active')::int AS active,
       count(*) FILTER (WHERE status='paused')::int AS paused,
       count(*) FILTER (WHERE status='stopped')::int AS stopped
     FROM standing_tasks WHERE owner_id=$1`,
    [ownerId],
  );
  return rows[0]!;
}

export async function listOwnerRuns(
  pool: Pool,
  authority: StandingAuthority,
  actor: Actor,
  taskId: string,
  focusRunId?: string,
): Promise<StandingRunProjection[]> {
  const { rows, blocksByRun, proposalsByRun } = await withOwnerTransaction(
    pool,
    actor.ownerId,
    async (client) => {
      await viewer(client, actor);
      await taskById(client, actor.ownerId, taskId);
      // Activity can show a recent delivery for a run outside the latest 50.
      const runRows = await readRuns(client, actor.ownerId, taskId, 50, true, focusRunId);
      const runIds = runRows.map((r) => r.id);
      const blocks = new Map<string, NonNullable<StandingRunProjection['actionBlocks']>>();
      const proposals = new Map<string, NonNullable<StandingRunProjection['actionProposals']>>();
      for (const r of runRows) {
        if (Array.isArray(r.actionBlocks) && r.actionBlocks.length > 0) {
          blocks.set(r.id, r.actionBlocks);
        }
      }
      if (runIds.length > 0) {
        const propRows = await listStandingRunActionProposals(client, actor.ownerId, runIds);
        for (const p of propRows) {
          const list = proposals.get(p.standing_run_id) ?? [];
          list.push({
            approval_id: p.approval_id,
            ordinal: p.ordinal,
            action_kind: p.action_kind,
            state: p.state,
            effect_state: p.effect_state,
            blocked_by_approval_id: p.blocked_by_approval_id,
          });
          proposals.set(p.standing_run_id, list);
        }
      }
      return { rows: runRows, blocksByRun: blocks, proposalsByRun: proposals };
    },
  );
  return Promise.all(
    rows.map(async (row) => {
      const { authority: snapshot, proof, conversationId } = row;
      const run = formatRun(row);
      const actionBlocks = blocksByRun.get(row.id);
      const actionProposals = proposalsByRun.get(row.id);
      return {
        ...run,
        delivery: run.delivery && { ...run.delivery, conversationId },
        ...(actionBlocks?.length ? { actionBlocks } : {}),
        ...(actionProposals?.length ? { actionProposals } : {}),
        draftAvailable:
          snapshot && proof
            ? await withOwnerTransaction(pool, actor.ownerId, async (client) => {
                await viewer(client, actor, true);
                try {
                  await authority.verifyLocal(client, actor.ownerId, snapshot, proof);
                  return true;
                } catch (error) {
                  if (isAuthorityDenied(error)) return false;
                  throw error;
                }
              })
            : false,
      };
    }),
  );
}

export async function listEveningDrafts(pool: Pool, authority: StandingAuthority, actor: Actor) {
  const rows = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await viewer(client, actor);
    return (
      await client.query<{
        taskId: string;
        runId: string;
        title: string;
        recorded_at: Date;
        authority: AuthoritySnapshot;
        proof: AuthorityProof;
      }>(
        `SELECT t.id AS "taskId",r.id AS "runId",t.definition->>'title' AS title,
                r.delivery_recorded_at AS recorded_at,r.draft_authority AS authority,r.draft_proof AS proof
       FROM standing_task_runs r
       JOIN standing_tasks t ON (t.owner_id,t.id)=(r.owner_id,r.standing_task_id)
       WHERE r.owner_id=$1 AND r.draft_digest IS NOT NULL
         AND r.delivery_channel='brief' AND r.delivery_status='recorded'
       ORDER BY r.delivery_recorded_at DESC,r.id DESC LIMIT 12`,
        [actor.ownerId],
      )
    ).rows;
  });
  const items = await Promise.all(
    rows.map(async ({ taskId, runId, title, recorded_at, ...draft }) =>
      (await canReadDraft({ pool, authority }, actor, draft))
        ? { taskId, runId, title, availableAt: recorded_at.toISOString() }
        : null,
    ),
  );
  return items.filter((item) => item !== null);
}
