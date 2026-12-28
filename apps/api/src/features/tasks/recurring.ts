import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { RecurringCommand, RecurringReminder } from '@along/contracts';
import { sameValue } from '@along/time-core';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ApplicationError, notFound, stateConflict } from '../../platform/errors.js';
import type { TimeContext } from '../time/public.js';
import { activeOwnerIds, isActiveOwner } from '../identity/public.js';
import { createTaskWithinTransaction, lockTaskCreationScope } from './create.js';
import {
  cancelTaskWithinTransaction,
  type CancelWithinTxArgs,
  type CancelResult,
} from './cancellation/primitive.js';
import { findCancelRowByKey } from './cancellation/cancel-repository.js';
import { earliest, editSlot, type Slot } from './recurring-plan.js';
import {
  lockSeries,
  listRecurringReminders,
  saveException,
  saveProgress,
  setStatus,
  type Locked,
} from './recurring-store.js';
export { listRecurringReminders };

async function settleCurrent(client: PoolClient, l: Locked) {
  const { s, current, exceptions } = l;
  if (!current || !['fired', 'missed'].includes(current.state)) return;
  const e = exceptions.get(current.original);
  if (e) {
    if (e.task_id !== current.id || e.status !== 'materialized')
      throw stateConflict('实例关联已变更');
    await setStatus(client, s, e, 'settled', current.id);
  } else {
    // Advancing by a moved occurrence would silently consume all intervening ordinary slots.
    s.cursor_wall_time = current.original;
  }
  s.current_task_id = null;
  l.current = undefined;
}

async function withdraw(
  client: PoolClient,
  l: Locked,
  restore: boolean,
  cancel?: CancelWithinTxArgs,
) {
  const { current, s } = l;
  if (!current) return;
  const result = await cancelTaskWithinTransaction(client, {
    ...(cancel ?? {
      ownerId: s.owner_id,
      taskId: current.id,
      reason: null,
      idempotencyKey: `cancel:series:${current.id}`,
    }),
    expectedSeriesId: s.id,
  });
  if (restore) {
    const old = l.exceptions.get(current.original);
    await saveException(client, l, {
      kind: old?.kind === 'override' ? 'override' : 'restore',
      status: 'pending',
      original_slot_wall_time: current.original,
      wall_time: current.wall_time,
      fold: current.fold === 1 ? 'second' : 'first',
      predecessor_task_id: current.id,
      next_generation: current.generation + 1,
      task_id: null,
    });
  }
  s.current_task_id = null;
  l.current = undefined;
  return result;
}

async function schedule(
  client: PoolClient,
  l: Locked,
  time: TimeContext,
  mode: 'first' | 'advance',
) {
  const { s } = l;
  let next: Slot | null;
  try {
    next = await earliest(client, l, time, mode === 'first');
  } catch (err) {
    // editSlot already validated any new target. A blocked successor must not roll back that edit or a terminal receipt.
    if (
      mode !== 'advance' ||
      !(err instanceof ApplicationError) ||
      ![400004, 400005, 400006, 400007].includes(err.code)
    )
      throw err;
    s.state = 'schedule_error';
    s.error = { code: err.errorCode, details: err.details };
    return saveProgress(client, s);
  }
  s.state = 'active';
  s.error = null;
  if (l.current) {
    if (!next || next.original === l.current.original) return saveProgress(client, s);
    await withdraw(client, l, true);
  }
  if (!next) {
    if (mode === 'first')
      throw new ApplicationError(422, 'VALIDATION_ERROR', '规则内没有未来的提醒时间。');
    s.state = 'completed';
  } else {
    const e = l.exceptions.get(next.original);
    const slotKey = `${s.revision}/${next.original}/${e?.next_generation ?? 1}`;
    const receipt = await createTaskWithinTransaction(client, {
      ownerId: s.owner_id,
      source: {
        seriesId: s.id,
        revision: s.revision,
        slotKey,
        predecessor: e?.predecessor_task_id ?? null,
      },
      fireAtUtc: next.fire_at_utc,
      wallTime: next.wall_time,
      timezoneId: s.rule.timezone_id,
      fold: next.fold,
      resolvedUtcOffsetSeconds: next.offset_seconds,
      tzdbVersion: next.tzdb_version,
      originalNote: s.note,
      idempotencyKey: `schedule:${s.id}:${slotKey}`,
    });
    s.current_task_id = receipt.task_id;
    if (e) await setStatus(client, s, e, 'materialized', receipt.task_id);
  }
  await saveProgress(client, s);
}

async function change(
  client: PoolClient,
  l: Locked,
  cmd: RecurringCommand,
  time: TimeContext,
  cancel?: CancelWithinTxArgs,
) {
  const { s } = l;
  if (cmd.action === 'create') {
    await schedule(client, l, time, 'first');
    return;
  }
  if (cmd.revision !== s.revision || s.state === 'stopped' || s.state === 'completed')
    throw stateConflict('重复提醒已变更或结束');
  await settleCurrent(client, l);
  if (cmd.action === 'skip' || cmd.action === 'override') {
    const e = editSlot(l, cmd, time);
    const result =
      l.current?.original === e.original_slot_wall_time
        ? await withdraw(client, l, false, cancel)
        : undefined;
    await saveException(client, l, e);
    if (s.state !== 'paused') await schedule(client, l, time, 'advance');
    return result;
  }
  if (cmd.action === 'resume') {
    if (s.state !== 'paused') throw stateConflict('重复提醒不在暂停中');
    await schedule(client, l, time, 'advance');
    return;
  }
  if (cmd.action === 'pause') {
    if (s.state === 'paused') throw stateConflict('重复提醒已暂停');
    await withdraw(client, l, true);
    s.state = 'paused';
    s.error = null;
    await saveProgress(client, s);
    return;
  }
  await withdraw(client, l, false);
  await client.query(
    `UPDATE recurring_reminder_exceptions SET status='settled' WHERE owner_id=$1 AND series_id=$2 AND series_revision=$3 AND status<>'settled'`,
    [s.owner_id, s.id, s.revision],
  );
  if (cmd.action === 'stop') {
    s.state = 'stopped';
    s.error = null;
    await saveProgress(client, s);
    return;
  }
  if (cmd.action === 'replace') {
    s.revision++;
    s.note = cmd.note;
    s.rule = cmd.rule;
    s.cursor_wall_time = null;
    l.exceptions.clear();
    await client.query(
      'UPDATE recurring_reminder_series SET revision=$3,note=$4,rule=$5,current_task_id=NULL WHERE owner_id=$1 AND id=$2',
      [s.owner_id, s.id, s.revision, s.note, s.rule],
    );
    await schedule(client, l, time, 'first');
  }
}

export async function applyRecurringReminder(
  client: PoolClient,
  ownerId: string,
  command: RecurringCommand,
  time: TimeContext,
  invocationId?: string,
): Promise<RecurringReminder> {
  await lockTaskCreationScope(client, ownerId);
  const {
    rows: [prior],
  } = await client.query<{ command: RecurringCommand; result: RecurringReminder }>(
    `SELECT payload->'command' AS command, payload->'result' AS result
       FROM idempotency_keys
      WHERE owner_id=$1 AND scope='recurring_reminder' AND idempotency_key=$2`,
    [ownerId, command.idempotency_key],
  );
  if (prior) {
    if (!sameValue(prior.command, command)) throw stateConflict('幂等键已用于另一请求');
    return prior.result;
  }
  let id: string;
  if (command.action === 'create') {
    id = randomUUID();
    await client.query(
      `INSERT INTO recurring_reminder_series(id,owner_id,revision,note,rule,state,source_invocation_id) VALUES($1,$2,1,$3,$4,'active',$5)`,
      [id, ownerId, command.note, command.rule, invocationId ?? null],
    );
  } else id = command.series_id;
  const locked = await lockSeries(client, ownerId, id);
  await change(client, locked, command, time);
  const result = (await listRecurringReminders(client, ownerId, id)).items[0]!;
  await client.query(
    `INSERT INTO idempotency_keys(owner_id,scope,idempotency_key,payload)
     VALUES($1,'recurring_reminder',$2,jsonb_build_object('command',$3::jsonb,'result',$4::jsonb))`,
    [ownerId, command.idempotency_key, JSON.stringify(command), JSON.stringify(result)],
  );
  return result;
}

export async function skipRecurringTask(
  client: PoolClient,
  args: CancelWithinTxArgs,
  seriesId: string,
  time: TimeContext,
): Promise<CancelResult> {
  await lockTaskCreationScope(client, args.ownerId);
  const l = await lockSeries(client, args.ownerId, seriesId);
  const { s, current } = l;
  if (!current || current.id !== args.taskId) {
    // A replay may read the old receipt, but cannot redirect cancellation to today's instance.
    const {
      rows: [old],
    } = await client.query<{ state: string }>(
      'SELECT state FROM tasks WHERE owner_id=$1 AND id=$2 AND series_id=$3 FOR UPDATE',
      [args.ownerId, args.taskId, s.id],
    );
    if (!old) throw notFound('提醒不存在');
    if ((await findCancelRowByKey(client, args.idempotencyKey))?.task_id === args.taskId)
      return { task_id: args.taskId, state: old.state, duplicate: true };
    throw stateConflict('请重新选择要跳过的实例');
  }
  if (current.state === 'fired' || current.state === 'missed')
    throw stateConflict('这次提醒已结束');
  const result = await change(
    client,
    l,
    {
      action: 'skip',
      series_id: s.id,
      revision: s.revision,
      original_slot_wall_time: current.original,
      idempotency_key: args.idempotencyKey,
    },
    time,
    args,
  );
  if (!result) throw stateConflict('实例已变更');
  return result;
}

export async function advanceRecurringReminders(pool: Pool, time: TimeContext): Promise<void> {
  // Discovery is not authorization. Recheck the exact pointer and revision in a new owner transaction.
  const candidates = await withSystemClient(
    pool,
    async (client) =>
      (
        await client.query<{
          id: string;
          owner_id: string;
          revision: number;
          current_task_id: string | null;
        }>(
          `SELECT s.id,s.owner_id,s.revision,s.current_task_id FROM recurring_reminder_series s LEFT JOIN tasks t ON t.id=s.current_task_id AND t.owner_id=s.owner_id
 WHERE s.owner_id IN (${activeOwnerIds}) AND (
   (s.state='active' AND (s.current_task_id IS NULL OR t.state IN ('fired','missed')))
   OR (s.state='schedule_error' AND s.error->>'code'='TZDB_UNAVAILABLE' AND $1
       AND (s.current_task_id IS NULL OR t.state IN ('fired','missed'))))
 ORDER BY s.updated_at,s.id LIMIT 50`,
          [time.available],
        )
      ).rows,
  );
  const failures: unknown[] = [];
  for (const row of candidates) {
    try {
      await withOwnerTransaction(pool, row.owner_id, async (client) => {
        if (!(await isActiveOwner(client, row.owner_id, { lock: 'share' }))) return;
        await lockTaskCreationScope(client, row.owner_id);
        const l = await lockSeries(client, row.owner_id, row.id);
        const { s } = l;
        if (
          s.revision !== row.revision ||
          s.current_task_id !== row.current_task_id ||
          !(
            s.state === 'active' ||
            (s.state === 'schedule_error' && s.error?.code === 'TZDB_UNAVAILABLE')
          )
        )
          return;
        await settleCurrent(client, l);
        if (!l.current) await schedule(client, l, time, 'advance');
      });
    } catch (err) {
      failures.push(err);
    }
  }
  if (failures.length) throw new AggregateError(failures, '重复提醒推进失败');
}
