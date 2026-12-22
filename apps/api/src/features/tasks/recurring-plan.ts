import { ERROR_CODES, type RecurringCommand, type RecurringRule } from '@along/contracts';
import {
  normalize,
  utcToLocal,
  type NormalizeOk,
  type NormalizeErrorCode,
  type FoldChoice,
} from '@along/time-core';
import type { PoolClient } from 'pg';
import { ApplicationError, stateConflict, validationError } from '../../platform/errors.js';
import {
  isOriginalSlot,
  nextWallOccurrence,
  requireTimeContext,
  utcSecondIso,
  type TimeContext,
} from '../time/public.js';
import { setStatus, type Exception, type Locked } from './recurring-store.js';

export interface Slot extends NormalizeOk {
  wall_time: string;
  original: string;
  tzdb_version: string;
}
export type EditSlot = Extract<RecurringCommand, { original_slot_wall_time: string }>;

function timeFailure(code: NormalizeErrorCode, rule: RecurringRule, details?: object) {
  return new ApplicationError(
    ERROR_CODES[code].code,
    code,
    {
      NONEXISTENT_LOCAL_TIME: '当地不存在这个时刻，请重新选择。',
      AMBIGUOUS_LOCAL_TIME: '当地时间出现两次，请选择第一次或第二次。',
      UNKNOWN_TIMEZONE: '不支持这个时区。',
      TZDB_UNAVAILABLE: '时区规则不可用或超出覆盖范围。',
    }[code],
    { timezone_id: rule.timezone_id, ...details },
  );
}
function resolve(
  rule: RecurringRule,
  wall: string,
  fold: FoldChoice,
  time: TimeContext,
  original: string,
): Slot {
  requireTimeContext(time);
  const result = normalize(wall, rule.timezone_id, fold, time.ruleset);
  if (result.kind === 'error')
    throw timeFailure(result.error, rule, {
      wall_time: wall,
      ruleset_id: time.ruleset_id,
      candidates: result.candidates,
    });
  return { ...result, wall_time: wall, original, tzdb_version: time.tzdb_version };
}

// Editing an original slot does not require choosing its instant. Only the new target must resolve uniquely.
function expired(
  rule: RecurringRule,
  wall: string,
  fold: FoldChoice,
  time: TimeContext,
  now: string,
  blocked: boolean,
) {
  requireTimeContext(time);
  const slot = normalize(wall, rule.timezone_id, fold, time.ruleset);
  if (slot.kind === 'ok') return slot.fire_at_utc <= now;
  if (slot.error === 'AMBIGUOUS_LOCAL_TIME')
    return !blocked && slot.candidates!.every((c) => c.fire_at_utc <= now);
  if (slot.error === 'NONEXISTENT_LOCAL_TIME') {
    if (blocked) return false;
    const local = utcToLocal(now, rule.timezone_id, time.ruleset);
    if (local.kind === 'error') {
      if (local.error === 'INVALID_UTC') throw validationError('无效的 UTC 时刻');
      throw timeFailure(local.error, rule);
    }
    return wall <= local.wall_time;
  }
  throw timeFailure(slot.error, rule, { wall_time: wall, ruleset_id: time.ruleset_id });
}

export function editSlot(l: Locked, cmd: EditSlot, time: TimeContext): Exception {
  const {
    s: { rule, cursor_wall_time },
    exceptions,
    now,
    current,
  } = l;
  const original = cmd.original_slot_wall_time;
  const old = exceptions.get(original);
  if (!isOriginalSlot(rule, original))
    throw new ApplicationError(422, 'VALIDATION_ERROR', '不是该规则的原始槽位。');
  if (old?.status === 'settled' || (!old && cursor_wall_time && original <= cursor_wall_time))
    throw stateConflict('这次提醒已结束');
  const active = current?.original === original ? current : undefined;
  const fold = rule.fold === 'ask' ? 'none' : rule.fold;
  if (!active) {
    const wall = old?.wall_time ?? original;
    // A gap or unresolved fold can be explicitly skipped or rescheduled, not silently resolved.
    const blocked = l.s.error?.details as { wall_time?: string } | undefined;
    if (expired(rule, wall, old?.fold ?? fold, time, now, blocked?.wall_time === wall))
      throw stateConflict('这次提醒已过期');
  }
  const e: Exception = {
    original_slot_wall_time: original,
    kind: cmd.action,
    status: cmd.action === 'skip' ? 'settled' : 'pending',
    task_id: null,
    wall_time: null,
    fold: 'none',
    predecessor_task_id: active?.id ?? old?.predecessor_task_id ?? null,
    next_generation: active ? active.generation + 1 : (old?.next_generation ?? 1),
  };
  if (cmd.action === 'skip') return e;
  if (!cmd.wall_time) throw validationError('请指定改期时间');
  if (rule.until_local_date && cmd.wall_time.slice(0, 10) > rule.until_local_date)
    throw new ApplicationError(422, 'VALIDATION_ERROR', '改期不能晚于当地截止日。');
  e.wall_time = cmd.wall_time;
  e.fold = cmd.fold ?? 'none';
  const candidate = resolve(rule, e.wall_time, e.fold, time, original);
  if (candidate.fire_at_utc <= now)
    throw new ApplicationError(422, 'VALIDATION_ERROR', '请选择未来的时刻。');
  const conflict = () => stateConflict('与另一槽位重合，请另选时间');
  if (
    e.wall_time !== original &&
    (!cursor_wall_time || e.wall_time > cursor_wall_time) &&
    isOriginalSlot(rule, e.wall_time) &&
    !exceptions.has(e.wall_time)
  ) {
    // An unresolved ordinary fold reserves both instants until that slot is settled.
    requireTimeContext(time);
    const slot = normalize(e.wall_time, rule.timezone_id, fold, time.ruleset);
    if (
      slot.kind === 'ok'
        ? slot.fire_at_utc === candidate.fire_at_utc
        : slot.candidates?.some((c) => c.fire_at_utc === candidate.fire_at_utc)
    )
      throw conflict();
  }
  for (const other of exceptions.values()) {
    if (
      other.original_slot_wall_time !== original &&
      other.status !== 'settled' &&
      other.wall_time === e.wall_time &&
      resolve(rule, other.wall_time, other.fold, time, other.original_slot_wall_time)
        .fire_at_utc === candidate.fire_at_utc
    )
      throw conflict();
  }
  return e;
}

export async function earliest(
  client: PoolClient,
  l: Locked,
  time: TimeContext,
  first: boolean,
): Promise<Slot | null> {
  const { s, exceptions, now, current } = l;
  const { rule } = s;
  requireTimeContext(time);
  // A materialized occurrence keeps its own delivery window. A later edit cannot displace an overdue send.
  if (current && utcSecondIso(current.fire_at_utc) <= now) return null;
  let best: Slot | null = null;
  for (const e of exceptions.values()) {
    if (e.status === 'settled' || !e.wall_time) continue;
    const value = resolve(rule, e.wall_time, e.fold, time, e.original_slot_wall_time);
    if (value.fire_at_utc <= now) {
      await setStatus(client, s, e, 'settled', null);
      continue;
    }
    if (!best || value.fire_at_utc < best.fire_at_utc) best = value;
  }
  // Count is always anchored to the rule. A displaced slot stays excluded even after its earlier replacement fires.
  const next = nextWallOccurrence(
    now,
    rule,
    rule.timezone_id,
    rule.fold === 'ask' ? 'none' : rule.fold,
    time.ruleset,
    { first, exclude: new Set(exceptions.keys()), cursor: s.cursor_wall_time ?? undefined },
  );
  if (next.kind === 'ended') return best;
  if (next.kind === 'error') {
    if (
      next.error === 'INVALID_CADENCE' ||
      next.error === 'INVALID_FOLD' ||
      next.error === 'INVALID_UTC'
    )
      throw validationError('无效的重复规则');
    // A later fold may have an earlier wall label. Only a gap has no UTC instant to compare.
    if (
      best &&
      next.error === 'AMBIGUOUS_LOCAL_TIME' &&
      best.fire_at_utc < next.candidates[0]!.fire_at_utc
    )
      return best;
    if (best && next.error === 'NONEXISTENT_LOCAL_TIME' && best.wall_time < next.wall_time)
      return best;
    if (next.error === 'TZDB_UNAVAILABLE' && best) return best;
    throw timeFailure(
      next.error,
      rule,
      'wall_time' in next
        ? {
            wall_time: next.wall_time,
            ruleset_id: next.ruleset_id,
            ...('candidates' in next ? { candidates: next.candidates } : {}),
          }
        : undefined,
    );
  }
  if (best?.fire_at_utc === next.fire_at_utc) throw stateConflict('两个提醒时刻重合');
  return best && best.fire_at_utc < next.fire_at_utc ? best : { ...next, original: next.wall_time };
}
