import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { viewer, taskById, type Actor, type Channel, type FinalStatus } from './store.js';
import type { AuthorityProof, AuthoritySnapshot, StandingAuthority } from './authority.js';
import { canReadDraft } from './delivery.js';
import { isAuthorityDenied } from './guard.js';

export type DeliveryStatus =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'failed'
  | 'unknown'
  | 'skipped'
  | 'recorded';
export type StandingRunProjection = {
  taskId: string;
  id: string;
  trigger: 'scheduled' | 'trial';
  slotAt: string | null;
  startedAt: string;
  status: FinalStatus | 'queued' | 'running';
  reason: string | null;
  draftAvailable: boolean;
  delivery: {
    channel: Channel;
    status: DeliveryStatus;
    reason: string | null;
    conversationId: string | null;
  } | null;
};
type ProjectionRow = Omit<StandingRunProjection, 'draftAvailable' | 'slotAt' | 'startedAt'> & {
  slotAt: Date | null;
  startedAt: Date;
  authority: AuthoritySnapshot | null;
  proof: AuthorityProof | null;
};

// The oversight reader projects metadata only. No prompts, titles, sources, or
// draft links cross this boundary, even for previously authorized runs.
export async function listStandingTaskRunProjection(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  options?: { taskId?: string; limit?: number },
): Promise<StandingRunProjection[]> {
  const rows = await readRuns(
    client,
    ownerId,
    options?.taskId ?? null,
    options?.limit ?? 50,
    false,
  );
  return rows.map(({ taskId, id, trigger, status, reason, delivery, slotAt, startedAt }) => ({
    taskId,
    id,
    trigger,
    status,
    reason,
    delivery,
    slotAt: slotAt?.toISOString() ?? null,
    startedAt: startedAt.toISOString(),
    draftAvailable: false,
  }));
}

async function readRuns(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  taskId: string | null,
  limit: number,
  evidence: boolean,
) {
  return (
    await client.query<ProjectionRow>(
      `SELECT r.standing_task_id AS "taskId",r.id,r.trigger_kind AS trigger,r.slot_at AS "slotAt",
       COALESCE(h.started_at,r.created_at) AS "startedAt",
       COALESCE(z.status,CASE WHEN h.run_id IS NULL THEN 'queued' ELSE 'running' END) AS status,z.reason,
       CASE WHEN q.run_id IS NOT NULL THEN jsonb_build_object('channel',q.channel,'status',q.status,
         'reason',q.reason,'conversationId',q.conversation_id) END AS delivery,
       ${evidence ? 'd.authority,d.proof' : 'NULL AS authority,NULL AS proof'}
     FROM standing_task_runs r LEFT JOIN standing_task_results z ON (z.owner_id,z.run_id)=(r.owner_id,r.id)
     LEFT JOIN standing_task_handoffs h ON (h.owner_id,h.run_id)=(r.owner_id,r.id)
     LEFT JOIN standing_task_deliveries q ON (q.owner_id,q.run_id)=(r.owner_id,r.id)
     ${evidence ? 'LEFT JOIN standing_task_drafts d ON (d.owner_id,d.run_id)=(r.owner_id,r.id)' : ''}
     WHERE r.owner_id=$1 AND ($2::uuid IS NULL OR r.standing_task_id=$2)
     ORDER BY r.created_at DESC,r.id DESC LIMIT $3`,
      [owner, taskId, Math.min(100, Math.max(1, limit))],
    )
  ).rows;
}

export async function listOwnerRuns(
  pool: Pool,
  authority: StandingAuthority,
  actor: Actor,
  taskId: string,
): Promise<StandingRunProjection[]> {
  const rows = await withTransaction(pool, async (client) => {
    await viewer(client, actor);
    await taskById(client, actor.ownerId, taskId);
    return readRuns(client, actor.ownerId, taskId, 50, true);
  });
  return Promise.all(
    rows.map(async ({ authority: snapshot, proof, slotAt, startedAt, ...row }) => ({
      ...row,
      slotAt: slotAt?.toISOString() ?? null,
      startedAt: startedAt.toISOString(),
      draftAvailable:
        snapshot && proof
          ? await withTransaction(pool, async (client) => {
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
    })),
  );
}

export async function listEveningDrafts(pool: Pool, authority: StandingAuthority, actor: Actor) {
  const rows = await withTransaction(pool, async (client) => {
    await viewer(client, actor);
    return (
      await client.query<{
        taskId: string;
        runId: string;
        title: string;
        due_at: Date;
        authority: AuthoritySnapshot;
        proof: AuthorityProof;
      }>(
        `SELECT t.id AS "taskId",r.id AS "runId",t.definition->>'title' AS title,q.due_at,d.authority,d.proof
       FROM standing_task_deliveries q JOIN standing_task_drafts d USING(owner_id,run_id)
       JOIN standing_task_runs r ON (r.owner_id,r.id)=(d.owner_id,d.run_id)
       JOIN standing_tasks t ON (t.owner_id,t.id)=(r.owner_id,r.standing_task_id)
       WHERE q.owner_id=$1 AND q.channel='brief' AND q.status='recorded' AND t.revision=r.revision
       ORDER BY q.due_at DESC,q.run_id DESC LIMIT 12`,
        [actor.ownerId],
      )
    ).rows;
  });
  const items = await Promise.all(
    rows.map(async ({ taskId, runId, title, due_at, ...draft }) =>
      (await canReadDraft({ pool, authority }, actor, draft))
        ? { taskId, runId, title, availableAt: due_at.toISOString() }
        : null,
    ),
  );
  return items.filter((item) => item !== null);
}
