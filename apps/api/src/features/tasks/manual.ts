import { ERROR_CODES } from '@along/contracts';
import { normalize, utcToLocal, type FoldChoice, type NormalizeErrorCode } from '@along/time-core';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { requireTimeContext, utcSecondIso, type TimeContext } from '../time/public.js';
import { createTaskWithinTransaction, lockTaskCreationScope } from './create.js';
import { taskListItem, type TaskListItem } from './read/queries.js';
import type { TaskRow } from './read/repository.js';

export const TaskCreationDefaultsSchema = z.object({
  timezone_id: z.string(),
  today_local_date: z.string(),
  today_weekday: z.number().int().min(1).max(7),
  today_day_of_month: z.number().int().min(1).max(31),
  presets: z.object({
    in_one_hour: z.string(),
    today_evening: z.string(),
    tomorrow_morning: z.string(),
  }),
});
export type TaskCreationDefaults = z.infer<typeof TaskCreationDefaultsSchema>;

function addDaysToIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function isoWeekday(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

export async function readTaskCreationDefaults(
  client: PoolClient,
  ownerId: string,
  time: TimeContext,
): Promise<TaskCreationDefaults> {
  requireTimeContext(time);
  const { rows } = await client.query<{ timezone_id: string | null; now_utc: Date }>(
    'SELECT timezone_id, clock_timestamp() AS now_utc FROM users WHERE id = $1',
    [ownerId],
  );
  const candidateTz = rows[0]?.timezone_id?.trim() || 'Asia/Shanghai';
  const nowDate = rows[0]?.now_utc ? new Date(rows[0].now_utc) : new Date();
  const nowMs = nowDate.getTime();
  const nowIso = utcSecondIso(nowDate);
  const oneHourIso = utcSecondIso(new Date(nowMs + 60 * 60_000));

  let tz = candidateTz;
  let nowLocal = utcToLocal(nowIso, tz, time.ruleset);
  if (nowLocal.kind !== 'ok') {
    tz = 'Asia/Shanghai';
    nowLocal = utcToLocal(nowIso, tz, time.ruleset);
  }
  const oneHourLocal = utcToLocal(oneHourIso, tz, time.ruleset);
  const nowWall = nowLocal.kind === 'ok' ? nowLocal.wall_time : `${nowIso.slice(0, 19)}`;
  const todayDate = nowWall.slice(0, 10);
  const currentHour = Number(nowWall.slice(11, 13));
  const tomorrowDate = addDaysToIsoDate(todayDate, 1);
  const inOneHourWall =
    oneHourLocal.kind === 'ok' ? oneHourLocal.wall_time.slice(0, 16) : `${tomorrowDate}T09:00`;
  const eveningDate = currentHour >= 18 ? tomorrowDate : todayDate;

  return {
    timezone_id: tz,
    today_local_date: todayDate,
    today_weekday: isoWeekday(todayDate),
    today_day_of_month: Number(todayDate.slice(8, 10)),
    presets: {
      in_one_hour: inOneHourWall,
      today_evening: `${eveningDate}T18:00`,
      tomorrow_morning: `${tomorrowDate}T09:00`,
    },
  };
}

const wallTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

export const CreateManualTaskBodySchema = z
  .object({
    idempotency_key: z.string().uuid(),
    note: z.string().trim().min(1, '请填写提醒内容。').max(2000),
    wall_time: z.string().regex(wallTimePattern, '请填写完整的日期和时间。'),
    timezone_id: z.string().trim().min(1, '请选择时区。').max(128),
    fold: z.enum(['first', 'second']).optional(),
  })
  .strict();

export type CreateManualTaskBody = z.infer<typeof CreateManualTaskBodySchema>;

function normalizeWall(raw: string): string {
  return raw.length === 16 ? `${raw}:00` : raw;
}

function timeFailure(
  code: NormalizeErrorCode,
  timezoneId: string,
  details?: Record<string, unknown>,
): ApplicationError {
  return new ApplicationError(
    ERROR_CODES[code].code,
    code,
    {
      NONEXISTENT_LOCAL_TIME: '这个时间在当地因夏令时跳表不存在，请换一个时间。',
      AMBIGUOUS_LOCAL_TIME: '这个时间遇到夏令时回拨，会出现两次，请选择第一次或第二次。',
      UNKNOWN_TIMEZONE: '不支持这个时区。',
      TZDB_UNAVAILABLE: '时区规则暂不可用，请稍后重试。',
    }[code],
    { timezone_id: timezoneId, ...details },
  );
}

export async function createManualReminder(
  client: PoolClient,
  ownerId: string,
  input: CreateManualTaskBody,
  time: TimeContext,
): Promise<TaskListItem> {
  const wallTime = normalizeWall(input.wall_time);
  const foldChoice: FoldChoice = input.fold ?? 'none';

  await lockTaskCreationScope(client, ownerId);

  const existing = (
    await client.query<TaskRow>(
      'SELECT * FROM tasks WHERE owner_id = $1 AND manual_request_id = $2',
      [ownerId, input.idempotency_key],
    )
  ).rows[0];
  if (existing) {
    const requestedFold = input.fold === 'second' ? 1 : input.fold === 'first' ? 0 : existing.fold;
    if (
      existing.wall_time !== wallTime ||
      existing.timezone_id !== input.timezone_id ||
      existing.original_note !== input.note ||
      existing.fold !== requestedFold
    ) {
      throw stateConflict('idempotency key reused with different reminder parameters');
    }
    return taskListItem(existing);
  }

  requireTimeContext(time);
  const normalized = normalize(wallTime, input.timezone_id, foldChoice, time.ruleset);
  if (normalized.kind === 'error') {
    throw timeFailure(normalized.error, input.timezone_id, {
      wall_time: wallTime,
      ruleset_id: time.ruleset_id,
      ...(normalized.candidates ? { candidates: normalized.candidates } : {}),
    });
  }

  const created = await createTaskWithinTransaction(client, {
    ownerId,
    source: { manualRequestId: input.idempotency_key },
    fireAtUtc: normalized.fire_at_utc,
    wallTime,
    timezoneId: input.timezone_id,
    fold: normalized.fold,
    resolvedUtcOffsetSeconds: normalized.offset_seconds,
    tzdbVersion: time.tzdb_version,
    originalNote: input.note,
    idempotencyKey: `schedule:manual:${input.idempotency_key}`,
  });

  return {
    task_id: created.task_id,
    state: created.state,
    fire_at_utc: created.fire_at_utc,
    fire_at_local: created.wall_time,
    timezone_id: created.timezone_id,
    fold: created.fold,
    resolved_utc_offset_seconds: created.resolved_utc_offset_seconds,
    tzdb_version: created.tzdb_version,
    time_basis: null,
    display_version: null,
    source_approval_id: null,
    source_invocation_id: null,
    schedule_receipt: null,
    note: created.original_note,
  };
}
