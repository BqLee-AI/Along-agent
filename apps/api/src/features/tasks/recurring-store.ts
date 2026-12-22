import type { PoolClient } from 'pg';
import type { RecurringReminder } from '@along/contracts';
import type { FoldChoice } from '@along/time-core';
import { notFound, stateConflict } from '../../platform/errors.js';
import { utcSecondIso } from '../time/public.js';

export type Series = Pick<RecurringReminder, 'state' | 'error' | 'note' | 'revision' | 'rule'> & {
  id: string;
  owner_id: string;
  current_task_id: string | null;
  cursor_wall_time: string | null;
};
export type Exception = RecurringReminder['exceptions'][number] & {
  status: 'pending' | 'materialized' | 'settled';
  fold: FoldChoice;
  next_generation: number;
  predecessor_task_id: string | null;
  task_id: string | null;
};
export type Instance = {
  id: string;
  state: string;
  wall_time: string;
  fire_at_utc: Date;
  fold: 0 | 1;
  original: string;
  generation: number;
};

export async function listRecurringReminders(
  client: PoolClient,
  ownerId: string,
  id?: string,
): Promise<{ items: RecurringReminder[] }> {
  // Project the instance and exceptions in one snapshot, including while cancellation is committing.
  const { rows } = await client.query<RecurringReminder>(
    `SELECT s.id AS series_id,s.revision,s.rule,s.note,s.state,s.error,
 CASE WHEN t.id IS NOT NULL THEN jsonb_build_object('task_id',t.id,'state',t.state,
 'original_slot_wall_time',split_part(t.series_slot_key,'/',2),'wall_time',t.wall_time,
 'fire_at_utc',to_char(t.fire_at_utc AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),
 'fold',t.fold,'resolved_utc_offset_seconds',t.resolved_utc_offset_seconds,'tzdb_version',t.tzdb_version) END AS current,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('original_slot_wall_time',e.original_slot_wall_time,'kind',e.kind,'wall_time',e.wall_time) ORDER BY e.original_slot_wall_time)
 FROM recurring_reminder_exceptions e WHERE e.owner_id=s.owner_id AND e.series_id=s.id AND e.series_revision=s.revision
 AND (e.status<>'settled' OR (e.kind='skip' AND e.original_slot_wall_time>COALESCE(s.cursor_wall_time,'')))),'[]') AS exceptions
 FROM recurring_reminder_series s LEFT JOIN tasks t ON t.owner_id=s.owner_id AND t.id=s.current_task_id
 WHERE s.owner_id=$1 AND ($2::uuid IS NULL OR s.id=$2) ORDER BY s.created_at DESC,s.id`,
    [ownerId, id ?? null],
  );
  return { items: rows };
}

// The caller holds the owner creation scope. Never acquire either lock from a send transaction.
export async function lockSeries(client: PoolClient, ownerId: string, id: string) {
  const {
    rows: [s],
  } = await client.query<Series>(
    'SELECT * FROM recurring_reminder_series WHERE owner_id=$1 AND id=$2 FOR UPDATE',
    [ownerId, id],
  );
  if (!s) throw notFound('重复提醒不存在');
  let current: Instance | undefined;
  if (s.current_task_id) {
    [current] = (
      await client.query<Instance>(
        `SELECT id,state,wall_time,fire_at_utc,fold,split_part(series_slot_key,'/',2) AS original,
 split_part(series_slot_key,'/',3)::integer AS generation FROM tasks WHERE owner_id=$1 AND id=$2 AND series_id=$3 AND series_revision=$4
 AND split_part(series_slot_key,'/',1)=$4::integer::text FOR UPDATE`,
        [ownerId, s.current_task_id, id, s.revision],
      )
    ).rows;
    if (!current) throw stateConflict('重复提醒实例已变更');
  }
  const exceptions = new Map<string, Exception>();
  const { rows } = await client.query<Exception>(
    // Deferred exceptions behind the cursor remain eligible. Only settled history can be pruned from this read.
    `SELECT * FROM recurring_reminder_exceptions WHERE owner_id=$1 AND series_id=$2 AND series_revision=$3
     AND (status<>'settled' OR original_slot_wall_time>COALESCE($4,''))`,
    [ownerId, id, s.revision, s.cursor_wall_time],
  );
  for (const e of rows) exceptions.set(e.original_slot_wall_time, e);
  const now = utcSecondIso(
    (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now,
  );
  return { s, current, exceptions, now };
}
export interface Locked {
  s: Series;
  current: Instance | undefined;
  exceptions: Map<string, Exception>;
  now: string;
}

export async function saveException(client: PoolClient, l: Locked, e: Exception) {
  const { s } = l;
  await client.query(
    `INSERT INTO recurring_reminder_exceptions(owner_id,series_id,series_revision,original_slot_wall_time,kind,status,wall_time,fold,next_generation,predecessor_task_id,task_id)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
 ON CONFLICT(series_id,series_revision,original_slot_wall_time) DO UPDATE SET kind=excluded.kind,status=excluded.status,wall_time=excluded.wall_time,fold=excluded.fold,next_generation=excluded.next_generation,predecessor_task_id=excluded.predecessor_task_id,task_id=excluded.task_id`,
    [
      s.owner_id,
      s.id,
      s.revision,
      e.original_slot_wall_time,
      e.kind,
      e.status,
      e.wall_time,
      e.fold,
      e.next_generation,
      e.predecessor_task_id,
      e.task_id,
    ],
  );
  l.exceptions.set(e.original_slot_wall_time, e);
}

export async function setStatus(
  client: PoolClient,
  s: Series,
  e: Exception,
  status: 'settled' | 'materialized',
  taskId: string | null,
) {
  await client.query(
    `UPDATE recurring_reminder_exceptions SET status=$4,task_id=$5 WHERE series_id=$1 AND series_revision=$2 AND original_slot_wall_time=$3 AND owner_id=$6`,
    [s.id, s.revision, e.original_slot_wall_time, status, taskId, s.owner_id],
  );
  e.status = status;
  e.task_id = taskId;
}

export async function saveProgress(client: PoolClient, s: Series) {
  await client.query(
    `UPDATE recurring_reminder_series SET state=$3,error=$4,current_task_id=$5,cursor_wall_time=$6,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2`,
    [s.owner_id, s.id, s.state, s.error, s.current_task_id, s.cursor_wall_time],
  );
}
