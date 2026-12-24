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
  const runRecordedAt = 'COALESCE(z.recorded_at,h.started_at,r.created_at)';
  const deliveryRecordedAt = 'COALESCE(cd.updated_at,q.recorded_at)';
  const order = evidence
    ? `${focusRunId ? '(r.id=$4) DESC,' : ''}r.created_at DESC,r.id DESC`
    : // Keep recent delivery transitions even when the corresponding run is old.
      `GREATEST(${deliveryRecordedAt},${runRecordedAt}) DESC,
       COALESCE(${deliveryRecordedAt} >= ${runRecordedAt},false) DESC,r.id`;
  return (
    await client.query<ProjectionRow>(
      `SELECT r.standing_task_id AS "taskId",r.id,r.trigger_kind AS trigger,r.slot_at AS "slotAt",
       r.slot_display AS "slotDisplay",COALESCE(h.started_at,r.created_at) AS "startedAt",
       ${runRecordedAt} AS "recordedAt",
       COALESCE(z.status,CASE WHEN h.run_id IS NULL THEN 'queued' ELSE 'running' END) AS status,z.reason,
       CASE
         WHEN cd.id IS NOT NULL THEN jsonb_build_object(
           'channel','wechat','status',cd.status,'reason',cd.failure_code
         )
         WHEN q.run_id IS NOT NULL THEN jsonb_build_object(
           'channel',q.channel,'status',q.status,'reason',q.reason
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
         ELSE q.due_at
       END AS "dueAt",
       CASE WHEN cd.id IS NOT NULL THEN cd.permitted_at ELSE q.permitted_at END AS "permittedAt",
       CASE WHEN cd.id IS NOT NULL THEN cd.updated_at ELSE q.recorded_at END AS "deliveryRecordedAt",
       ${evidence ? 'CASE WHEN cd.id IS NOT NULL THEN NULL::uuid ELSE q.conversation_id END AS "conversationId",d.authority,d.proof' : 'NULL AS "conversationId",NULL AS authority,NULL AS proof'}
     FROM standing_task_runs r LEFT JOIN standing_task_results z ON (z.owner_id,z.run_id)=(r.owner_id,r.id)
     LEFT JOIN standing_task_handoffs h ON (h.owner_id,h.run_id)=(r.owner_id,r.id)
     LEFT JOIN standing_task_deliveries q ON (q.owner_id,q.run_id)=(r.owner_id,r.id)
     LEFT JOIN channel_deliveries cd
       ON cd.owner_id=r.owner_id AND cd.channel_kind='wechat_ilink'
      AND cd.source_kind='standing' AND cd.source_id=r.id::text
     ${evidence ? 'LEFT JOIN standing_task_drafts d ON (d.owner_id,d.run_id)=(r.owner_id,r.id)' : ''}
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
      if (runIds.length > 0) {
        const blockRes = await client.query<{
          run_id: string;
          source_action_ordinal: number;
          action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
          reason: string;
          action_correlation_key: string | null;
          blocked_by_approval_id: string | null;
          recorded_at: Date;
        }>(
          `SELECT run_id, source_action_ordinal, action_kind, reason,
                  action_correlation_key, blocked_by_approval_id, recorded_at
           FROM standing_task_action_blocks
           WHERE owner_id = $1 AND run_id = ANY($2::uuid[])
           ORDER BY run_id, source_action_ordinal`,
          [actor.ownerId, runIds],
        );
        for (const b of blockRes.rows) {
          const list = blocks.get(b.run_id) ?? [];
          list.push({
            ordinal: b.source_action_ordinal,
            action_kind: b.action_kind,
            reason: b.reason,
            action_correlation_key: b.action_correlation_key,
            blocked_by_approval_id: b.blocked_by_approval_id,
            recorded_at: b.recorded_at.toISOString(),
          });
          blocks.set(b.run_id, list);
        }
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
        `SELECT t.id AS "taskId",r.id AS "runId",t.definition->>'title' AS title,q.recorded_at,d.authority,d.proof
       FROM standing_task_deliveries q JOIN standing_task_drafts d USING(owner_id,run_id)
       JOIN standing_task_runs r ON (r.owner_id,r.id)=(d.owner_id,d.run_id)
       JOIN standing_tasks t ON (t.owner_id,t.id)=(r.owner_id,r.standing_task_id)
       WHERE q.owner_id=$1 AND q.channel='brief' AND q.status='recorded'
       ORDER BY q.recorded_at DESC,q.run_id DESC LIMIT 12`,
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
