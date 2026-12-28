import { createHash } from 'node:crypto';
import { withSystemClient } from '../../db/transaction.js';
import type { Pool, PoolClient } from 'pg';
import { forbidden, notFound, stateConflict } from '../../platform/errors.js';
import { ownerRankSql } from '../../platform/scheduling/fairness.js';
import { isActiveOwner, lockViewerAccess } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import type { AuthoritySnapshot, Destination, SourceChoice } from './authority.js';
import type { Cadence, FrozenSlot } from './schedule.js';
import type { StandingActionProposalPolicy } from '@along/contracts';
import type { FoldChoice } from '@along/time-core';

export type Actor = { ownerId: string; sessionId: string };
export type Channel = 'conversation' | 'brief' | 'wechat';
export type Status = 'active' | 'paused' | 'stopped';
export type Definition = {
  title: string;
  botId: string;
  scope: string;
  output: string;
  sources: SourceChoice[];
  destination: Destination;
  cadence: Cadence;
  timezone: string;
  fold: FoldChoice;
  delivery: Channel;
  deliverOnlyOnChange: boolean;
  actionProposalPolicy?: StandingActionProposalPolicy;
};
export type ScheduleFailure = { code: string; message: string; details?: unknown };
export type Task = {
  owner_id: string;
  id: string;
  revision: number;
  generation: number;
  status: Status;
  definition: Omit<Definition, 'deliverOnlyOnChange'>;
  authority: AuthoritySnapshot;
  deliver_only_on_change: boolean;
  next_slot: FrozenSlot | null;
  next_fire_at: Date | null;
  schedule_error: ScheduleFailure | null;
  conversation_id: string | null;
};
export type Run = {
  owner_id: string;
  id: string;
  standing_task_id: string;
  revision: number;
  generation: number;
  trigger_kind: 'scheduled' | 'trial';
  slot_at: Date | null;
  slot_display: string | null;
  slot_end: Date;
  created_at: Date;
};
export type FinalStatus =
  | 'silent'
  | 'draft'
  | 'blocked'
  | 'budget'
  | 'failed'
  | 'interrupted'
  | 'missed';
export type Work = { run: Run; task: Task };
export type Address = { owner_id: string; id: string };

export type TaskView = Definition & {
  id: string;
  revision: number;
  botName: string;
  status: Status;
  next: FrozenSlot | null;
  scheduleError: ScheduleFailure | null;
};

export function viewTask(task: Task): TaskView {
  return {
    ...task.definition,
    deliverOnlyOnChange: task.deliver_only_on_change,
    id: task.id,
    revision: task.revision,
    botName: task.authority.botName,
    status: task.status,
    next: task.next_slot,
    scheduleError: task.schedule_error,
  };
}

export async function viewer(client: PoolClient, actor: Actor, write = false) {
  if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw forbidden();
  if (write) await lockOwner(client, actor.ownerId);
}

export async function workerOwner(client: PoolClient, owner: string) {
  const active = await isActiveOwner(client, owner, { lock: 'share' });
  await lockOwner(client, owner);
  return active;
}

// Use the same database clock for due selection, handoff and lease expiration. A clock
// override belongs to the integration fixture, not to any client or model request.
export type Clock = (client: Pick<PoolClient, 'query'>) => Promise<Date>;
export const databaseClock: Clock = async (client) => {
  const { rows } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
};

export async function taskById(client: PoolClient, owner: string, id: string, write = false) {
  const { rows } = await client.query<Task>(
    `SELECT * FROM standing_tasks WHERE owner_id=$1 AND id=$2 ${write ? 'FOR UPDATE' : ''}`,
    [owner, id],
  );
  if (!rows[0]) throw notFound('找不到这条常事。');
  return rows[0];
}

export async function countStandingTasks(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM standing_tasks WHERE owner_id=$1 AND status='active'`,
    [ownerId],
  );
  return rows[0]!.count;
}

export async function listTasks(client: PoolClient, owner: string) {
  const { rows } = await client.query<Task>(
    `SELECT * FROM standing_tasks WHERE owner_id=$1 ORDER BY created_at DESC,id DESC`,
    [owner],
  );
  return rows.map(viewTask);
}

export async function saveDefinition(
  client: PoolClient,
  owner: string,
  definition: Definition,
  authority: AuthoritySnapshot,
  slot: FrozenSlot | null,
  previous?: Task,
) {
  const { deliverOnlyOnChange, ...stored } = definition;
  const args = [owner, stored, authority, deliverOnlyOnChange, slot?.fireAt ?? null, slot];
  const { rows } = previous
    ? await client.query<Task>(
        `UPDATE standing_tasks SET definition=$2,authority=$3,deliver_only_on_change=$4,next_fire_at=$5,
           next_slot=$6,schedule_error=NULL,revision=revision+1,generation=generation+1,conversation_id=$8
         WHERE owner_id=$1 AND id=$7 RETURNING *`,
        [
          ...args,
          previous.id,
          previous.definition.botId === stored.botId ? previous.conversation_id : null,
        ],
      )
    : await client.query<Task>(
        `INSERT INTO standing_tasks(owner_id,definition,authority,deliver_only_on_change,next_fire_at,next_slot)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        args,
      );
  return viewTask(rows[0]!);
}

export async function setStatus(
  client: PoolClient,
  task: Task,
  state: Status,
  slot: FrozenSlot | null,
) {
  if (state === task.status && !task.schedule_error) return viewTask(task);
  const { rows } = await client.query<Task>(
    `UPDATE standing_tasks SET status=$3,next_fire_at=$4,next_slot=$5,schedule_error=NULL,generation=generation+1
     WHERE owner_id=$1 AND id=$2 RETURNING *`,
    [task.owner_id, task.id, state, slot?.fireAt ?? null, slot],
  );
  return viewTask(rows[0]!);
}

export async function advanceSlot(
  client: PoolClient,
  task: Task,
  slot: FrozenSlot | null,
  error: ScheduleFailure | null,
) {
  await client.query(
    `UPDATE standing_tasks SET next_fire_at=$3,next_slot=$4,schedule_error=$5 WHERE owner_id=$1 AND id=$2`,
    [task.owner_id, task.id, slot?.fireAt ?? null, slot, error],
  );
}

/** The caller already holds the viewer and owner locks, so replay never reruns validation or effects. */
export async function receipt<T extends object>(
  client: PoolClient,
  owner: string,
  requestId: string,
  operation: unknown,
  effect: () => Promise<T>,
): Promise<T> {
  const hash = createHash('sha256').update(JSON.stringify(operation)).digest('hex');
  const { rows } = await client.query<{ request_hash: string; response: T }>(
    `SELECT request_hash, payload->'response' AS response
       FROM idempotency_keys
      WHERE owner_id=$1 AND scope='standing_task' AND idempotency_key=$2`,
    [owner, requestId],
  );
  if (rows[0]) {
    if (rows[0].request_hash !== hash) throw stateConflict('请求已用于另一项常事操作。');
    return rows[0].response;
  }
  const response = await effect();
  await client.query(
    `INSERT INTO idempotency_keys(owner_id,scope,idempotency_key,request_hash,payload)
     VALUES($1,'standing_task',$2,$3,jsonb_build_object('response',$4::jsonb))`,
    [owner, requestId, hash, JSON.stringify(response)],
  );
  return response;
}

export async function insertRun(
  client: PoolClient,
  task: Task,
  slot: Date | null,
  expires: Date,
  now: Date,
) {
  const { rows } = await client.query<Run>(
    `INSERT INTO standing_task_runs(owner_id,standing_task_id,revision,generation,trigger_kind,slot_at,slot_display,slot_end,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (standing_task_id,slot_at) DO NOTHING RETURNING *`,
    [
      task.owner_id,
      task.id,
      task.revision,
      task.generation,
      slot ? 'scheduled' : 'trial',
      slot,
      slot ? task.next_slot!.display : null,
      expires,
      now,
    ],
  );
  return rows[0];
}

export async function finishRun(
  client: PoolClient,
  run: Run,
  status: FinalStatus,
  reason: string | null,
  now: Date,
  basis?: Buffer,
) {
  return Boolean(
    (
      await client.query(
        `INSERT INTO standing_task_results(owner_id,run_id,status,reason,basis,recorded_at) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT (owner_id,run_id) DO NOTHING`,
        [run.owner_id, run.id, status, reason, basis ?? null, now],
      )
    ).rowCount,
  );
}

export async function dueTasks(db: Pool, now: Date, rulesAvailable: boolean) {
  return (
    await withSystemClient(db, (client) =>
      client.query<Address>(
        `SELECT owner_id,id FROM standing_tasks WHERE next_fire_at<=$1
         OR ($2 AND status='active' AND schedule_error->>'code'='TZDB_UNAVAILABLE')
         ORDER BY ${ownerRankSql('owner_id', 'next_fire_at NULLS LAST,id')},
                  next_fire_at NULLS LAST,id LIMIT 32`,
        [now, rulesAvailable],
      ),
    )
  ).rows;
}

export async function pendingRuns(db: Pool, now: Date) {
  return (
    await withSystemClient(db, (client) =>
      client.query<Run>(
        // Interleave owners before taking the bounded batch so a paused owner's
        // pending history cannot fill the entire queue ahead of a healthy owner.
        `SELECT r.* FROM standing_task_runs r
         LEFT JOIN standing_task_handoffs h ON (h.owner_id,h.run_id)=(r.owner_id,r.id)
         LEFT JOIN standing_task_results z ON (z.owner_id,z.run_id)=(r.owner_id,r.id)
         WHERE z.run_id IS NULL AND (h.run_id IS NULL OR h.lease_until<=$1)
         ORDER BY ${ownerRankSql('r.owner_id', 'r.created_at,r.id')},
                  r.created_at,r.id LIMIT 32`,
        [now],
      ),
    )
  ).rows;
}
