import { normalize, utcToLocal } from '@along/time-core';
import { ApplicationError, validationError } from '../../platform/errors.js';
import { utcSecondIso, type TimeContext } from '../time/public.js';

function nextCalendarDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
}

export function briefDayRange(
  date: string | undefined,
  timezoneId: string,
  now: Date,
  context: TimeContext | undefined,
): { date: string; start: string; end: string } {
  if (timezoneId === 'UTC') {
    const day = date ?? now.toISOString().slice(0, 10);
    return { date: day, start: `${day}T00:00:00Z`, end: `${nextCalendarDay(day)}T00:00:00Z` };
  }
  if (!context?.available)
    throw new ApplicationError(400006, 'TZDB_UNAVAILABLE', '时区规则库暂不可用。');
  if (!Object.hasOwn(context.ruleset.zones, timezoneId))
    throw validationError('confirmed timezone is not supported');
  // An explicit browsing date does not require today's clock to be in coverage.
  if (date === undefined) {
    const local = utcToLocal(utcSecondIso(now), timezoneId, context.ruleset);
    if (local.kind !== 'ok')
      throw new ApplicationError(400006, 'TZDB_UNAVAILABLE', '日期超出时区规则范围。');
    date = local.wall_time.slice(0, 10);
  }
  const zone = context.ruleset.zones[timezoneId];
  const boundaries = [date, nextCalendarDay(date)].map((value) => {
    const wall = `${value}T00:00:00`;
    if (wall === zone.coverage.wall_end) return zone.coverage.utc_end;
    const result = normalize(wall, timezoneId, 'first', context.ruleset);
    if (result.kind !== 'ok')
      throw new ApplicationError(400006, 'TZDB_UNAVAILABLE', '无法确定该日时区边界。');
    return result.fire_at_utc;
  });
  return { date, start: boundaries[0]!, end: boundaries[1]! };
}
