import { nextWallOccurrence, WALL_CLOCK_PATTERN, type FoldChoice } from '@along/time-core';
import { z } from 'zod';
import { ApplicationError, validationError } from '../../platform/errors.js';
import { requireTimeContext, utcSecondIso, type TimeContext } from '../time/public.js';

const wallClock = z.string().regex(WALL_CLOCK_PATTERN, '请使用明确的 24 小时时刻（HH:mm）。');
export const cadenceSchema = z.discriminatedUnion('frequency', [
  z.strictObject({ frequency: z.literal('daily'), time: wallClock }),
  z.strictObject({
    frequency: z.literal('weekly'),
    time: wallClock,
    weekday: z.number().int().min(1).max(7),
  }),
  z.strictObject({
    frequency: z.literal('monthly'),
    time: wallClock,
    day: z.number().int().min(1).max(31),
  }),
]);
export type Cadence = z.infer<typeof cadenceSchema>;

export type FrozenSlot = {
  fireAt: string;
  display: string;
  wallTime: string;
  offsetSeconds: number;
  fold: 0 | 1;
  rulesetId: string;
  tzdbVersion: string;
};

function displaySlot(wallTime: string, timezone: string, offsetSeconds: number): string {
  const absolute = Math.abs(offsetSeconds);
  const sign = offsetSeconds < 0 ? '-' : '+';
  const hours = String(Math.floor(absolute / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((absolute % 3600) / 60)).padStart(2, '0');
  return `${wallTime.slice(0, 16).replace('T', ' ')}（${timezone}，UTC${sign}${hours}:${minutes}）`;
}

export function calculateSlot(
  time: TimeContext,
  now: Date,
  cadence: Cadence,
  timezone: string,
  fold: FoldChoice,
): FrozenSlot {
  requireTimeContext(time);
  if (!Number.isFinite(now.getTime())) throw validationError('当前时间无效。');
  // Slots are whole seconds, so a strict comparison against the truncated
  // clock has the same result as one against the full-precision clock.
  const slot = nextWallOccurrence(utcSecondIso(now), cadence, timezone, fold, time.ruleset);
  if (slot.kind === 'ok') {
    return {
      fireAt: slot.fire_at_utc,
      display: displaySlot(slot.wall_time, timezone, slot.offset_seconds),
      wallTime: slot.wall_time,
      offsetSeconds: slot.offset_seconds,
      fold: slot.fold,
      rulesetId: slot.ruleset_id,
      tzdbVersion: slot.tzdb_version,
    };
  }
  switch (slot.error) {
    case 'INVALID_UTC':
      throw validationError('当前时间无效。');
    case 'INVALID_CADENCE':
      throw validationError('请指定有效的节律和明确的 24 小时时刻（HH:mm）。');
    case 'INVALID_FOLD':
      throw validationError('请选择第一次或第二次出现的本地时刻。');
    case 'UNKNOWN_TIMEZONE':
      throw new ApplicationError(
        400007,
        slot.error,
        '本版本不认识这个时区，请确认支持的规范时区。',
      );
    case 'TZDB_UNAVAILABLE':
      throw new ApplicationError(
        400006,
        slot.error,
        '时区规则库暂不可用，现在无法排期，请稍后再试。',
      );
    case 'NONEXISTENT_LOCAL_TIME':
      throw new ApplicationError(400004, slot.error, '当地并不存在这个时刻；请重定。', {
        wall_time: slot.wall_time,
        timezone_id: timezone,
        ruleset_id: slot.ruleset_id,
      });
    case 'AMBIGUOUS_LOCAL_TIME':
      throw new ApplicationError(
        400005,
        slot.error,
        '这个本地时间出现了两次，请选择第一次或第二次。',
        {
          wall_time: slot.wall_time,
          timezone_id: timezone,
          ruleset_id: slot.ruleset_id,
          candidates: slot.candidates.map((candidate) => ({
            ...candidate,
            display: displaySlot(slot.wall_time, timezone, candidate.offset_seconds),
          })),
        },
      );
  }
}
