import { civilFromEpoch, daysInMonth, daysSinceEpoch, pad2, parseWall } from './civil.js';
import { utcToLocal } from './elapsed.js';
import { normalize } from './normalize.js';
import { isSupportedRuleset } from './profile.js';
import type { AmbiguousCandidate, FoldChoice, NormalizeOk, TimeRuleset } from './types.js';

export type WallCadence =
  | { frequency: 'daily'; time: string }
  | { frequency: 'weekly'; time: string; weekday: number }
  | { frequency: 'monthly'; time: string; day: number };

export const WALL_CLOCK_PATTERN = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;

// The pure package does not depend on the transport contract. This structural
// input accepts its recurring rule without introducing a dependency.
export interface RecurringWallRule {
  start_local_date: string;
  time: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  timezone_id: string;
  interval?: number;
  weekdays?: readonly number[];
  day?: number;
  count?: number;
  until_local_date?: string;
  fold: 'ask' | 'first' | 'second';
  skip_nonexistent?: boolean;
}

export interface WallOccurrenceOptions {
  first: boolean;
  exclude: ReadonlySet<string>;
  cursor?: string;
}

export type RecurringWallOccurrenceResult = WallOccurrenceResult | { kind: 'ended' };

export type WallOccurrenceResult =
  | (NormalizeOk & { wall_time: string; tzdb_version: string })
  | {
      kind: 'error';
      error:
        | 'INVALID_CADENCE'
        | 'INVALID_FOLD'
        | 'INVALID_UTC'
        | 'UNKNOWN_TIMEZONE'
        | 'TZDB_UNAVAILABLE';
    }
  | { kind: 'error'; error: 'NONEXISTENT_LOCAL_TIME'; wall_time: string; ruleset_id: string }
  | {
      kind: 'error';
      error: 'AMBIGUOUS_LOCAL_TIME';
      wall_time: string;
      ruleset_id: string;
      candidates: AmbiguousCandidate[];
    };

function validCadence(cadence: WallCadence): boolean {
  if (typeof cadence.time !== 'string' || !WALL_CLOCK_PATTERN.test(cadence.time)) return false;
  switch (cadence.frequency) {
    case 'daily':
      return true;
    case 'weekly':
      return Number.isInteger(cadence.weekday) && cadence.weekday >= 1 && cadence.weekday <= 7;
    case 'monthly':
      return Number.isInteger(cadence.day) && cadence.day >= 1 && cadence.day <= 31;
    default:
      return false;
  }
}

interface Calendar {
  anchorDay: number;
  interval: number;
  endDay: number;
  count: number;
}

function epochDayOf(date: string): number | null {
  const parsed = parseWall(`${date}T00:00:00`);
  return parsed ? daysSinceEpoch(parsed.y, parsed.mo, parsed.d) : null;
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function calendar(rule: RecurringWallRule): Calendar | null {
  const anchorDay = epochDayOf(rule.start_local_date);
  const interval = rule.interval ?? 1;
  const count = rule.count ?? Infinity;
  const endDay = rule.until_local_date === undefined ? Infinity : epochDayOf(rule.until_local_date);
  if (
    anchorDay === null ||
    endDay === null ||
    endDay < anchorDay ||
    !positiveInteger(interval) ||
    (rule.count !== undefined &&
      (!positiveInteger(rule.count) || rule.until_local_date !== undefined)) ||
    typeof rule.time !== 'string' ||
    !WALL_CLOCK_PATTERN.test(rule.time) ||
    (rule.fold !== 'ask' && rule.fold !== 'first' && rule.fold !== 'second') ||
    (rule.skip_nonexistent !== undefined && typeof rule.skip_nonexistent !== 'boolean')
  )
    return null;
  switch (rule.frequency) {
    case 'daily':
      break;
    case 'weekly':
      if (
        !Array.isArray(rule.weekdays) ||
        rule.weekdays.length === 0 ||
        rule.weekdays.some(
          (day, i) => !positiveInteger(day) || day > 7 || (i > 0 && day <= rule.weekdays![i - 1]),
        )
      )
        return null;
      break;
    case 'monthly':
      if (rule.day === undefined || !positiveInteger(rule.day) || rule.day > 31) return null;
      break;
    default:
      return null;
  }
  return { anchorDay, interval, endDay, count };
}

function isoWeekday(day: number): number {
  // 1970-01-01 was Thursday; normalize negative remainders too.
  return ((((day + 3) % 7) + 7) % 7) + 1;
}

// Calendar rank includes all original slots, even excluded ones and spring
// gaps. Compute ranks before normalization so count exhaustion cannot request
// out-of-range TZDB rules. Infinity denotes a slot beyond representable dates;
// null means the explicit ending condition has been exhausted.
function candidateDay(rule: RecurringWallRule, cal: Calendar, lower: number): number | null {
  const { anchorDay, interval, endDay, count } = cal;
  lower = Math.max(anchorDay, lower);
  if (lower > endDay) return null;
  let day: number;
  let ordinal: number;
  switch (rule.frequency) {
    case 'daily': {
      const step = Math.ceil((lower - anchorDay) / interval);
      day = anchorDay + step * interval;
      ordinal = step + 1;
      break;
    }
    case 'weekly': {
      const weekdays = rule.weekdays!;
      const monday = anchorDay - isoWeekday(anchorDay) + 1;
      const weekSpan = 7 * interval;
      let week = Math.floor((lower - monday) / weekSpan);
      const weekStart = monday + weekSpan * week;
      let omitted = 0;
      while (omitted < weekdays.length && monday + weekdays[omitted] - 1 < anchorDay) omitted += 1;
      let idx = weekdays.findIndex((weekday) => weekStart + weekday - 1 >= lower);
      if (idx < 0) {
        week += 1;
        idx = 0;
      }
      day = monday + weekSpan * week + weekdays[idx] - 1;
      ordinal = week * weekdays.length + idx + 1 - omitted;
      break;
    }
    case 'monthly': {
      const a = civilFromEpoch(anchorDay * 86400);
      const bound = civilFromEpoch(lower * 86400);
      const anchorMonth = a.y * 12 + a.mo - 1;
      const boundMonth = bound.y * 12 + bound.mo - 1;
      const targetDay = rule.day!;
      let month = anchorMonth;
      ordinal = 0;
      // Month counts cannot use a fixed duration: February and missing 31sts
      // are not slots. The representable calendar has only 120,000 months.
      while (month < 120000) {
        const year = Math.floor(month / 12);
        const mo = (month % 12) + 1;
        if (targetDay <= daysInMonth(year, mo) && (month > anchorMonth || targetDay >= a.d)) {
          ordinal += 1;
          if (ordinal > count) return null;
          if (month > boundMonth || (month === boundMonth && targetDay >= bound.d)) {
            day = daysSinceEpoch(year, mo, targetDay);
            return day > endDay ? null : day;
          }
        }
        month += interval;
      }
      return ordinal >= count || endDay !== Infinity ? null : Infinity;
    }
  }
  return ordinal > count || day > endDay ? null : day;
}

/** Validate an exception's original local slot, including its original ordinal. */
export function isOriginalSlot(rule: RecurringWallRule, wallTime: string): boolean {
  const cal = calendar(rule);
  const wall = parseWall(wallTime);
  if (!cal || !wall || wallTime.slice(11) !== `${rule.time}:00`) return false;
  const day = daysSinceEpoch(wall.y, wall.mo, wall.d);
  return candidateDay(rule, cal, day) === day;
}

function nextRecurringOccurrence(
  afterUtc: string,
  rule: RecurringWallRule,
  timezone: string,
  fold: FoldChoice,
  ruleset: TimeRuleset,
  options: WallOccurrenceOptions,
): RecurringWallOccurrenceResult {
  const cal = calendar(rule);
  if (!cal) return { kind: 'error', error: 'INVALID_CADENCE' };
  let cursorLower = cal.anchorDay;
  if (options.cursor) {
    const cursor = parseWall(options.cursor);
    if (!cursor) return { kind: 'error', error: 'INVALID_CADENCE' };
    cursorLower = daysSinceEpoch(cursor.y, cursor.mo, cursor.d);
    if (`${rule.time}:00` <= options.cursor.slice(11)) cursorLower += 1;
  }
  const local = utcToLocal(afterUtc, timezone, ruleset);
  if (local.kind === 'error') {
    // If a persisted cursor proves there are no remaining original slots,
    // don't demand coverage beyond the rule's end just to establish completion.
    if (
      local.error === 'TZDB_UNAVAILABLE' &&
      options.cursor &&
      isSupportedRuleset(ruleset) &&
      Object.hasOwn(ruleset.zones, timezone) &&
      candidateDay(rule, cal, cursorLower) === null
    )
      return { kind: 'ended' };
    return local;
  }
  const localParts = parseWall(local.wall_time)!;
  // A rollback across midnight can leave yesterday's second occurrence ahead of afterUtc.
  let lower = Math.max(cursorLower, daysSinceEpoch(localParts.y, localParts.mo, localParts.d) - 1);

  const lastDay = daysSinceEpoch(9999, 12, 31);
  for (;;) {
    const day = candidateDay(rule, cal, lower);
    if (day === null) return { kind: 'ended' };
    if (day > lastDay) return { kind: 'error', error: 'TZDB_UNAVAILABLE' };
    const { y, mo, d } = civilFromEpoch(day * 86400);
    const wall_time = `${String(y).padStart(4, '0')}-${pad2(mo)}-${pad2(d)}T${rule.time}:00`;
    if ((!options.cursor || wall_time > options.cursor) && !options.exclude.has(wall_time)) {
      const result = resolveCandidate(
        afterUtc,
        local.wall_time,
        wall_time,
        timezone,
        fold,
        ruleset,
      );
      if (
        result &&
        (result.kind !== 'error' ||
          result.error !== 'NONEXISTENT_LOCAL_TIME' ||
          options.first ||
          !rule.skip_nonexistent)
      )
        return result;
    }
    lower = day + 1;
  }
}

function resolveCandidate(
  afterUtc: string,
  localWall: string,
  wall_time: string,
  timezone: string,
  fold: FoldChoice,
  ruleset: TimeRuleset,
): WallOccurrenceResult | null {
  const result = normalize(wall_time, timezone, fold, ruleset);
  if (result.kind === 'ok') {
    if (result.fire_at_utc > afterUtc) {
      return { ...result, wall_time, tzdb_version: ruleset.tzdb_version };
    }
  } else if (result.error === 'AMBIGUOUS_LOCAL_TIME') {
    // Keep both candidates even between the two occurrences; a chosen first
    // fold must never silently become the second.
    const candidates = result.candidates!;
    if (candidates.some((candidate) => candidate.fire_at_utc > afterUtc)) {
      return {
        kind: 'error',
        error: result.error,
        wall_time,
        ruleset_id: ruleset.ruleset_id,
        candidates,
      };
    }
  } else if (result.error === 'NONEXISTENT_LOCAL_TIME') {
    // A spring gap has no UTC instant. Once the clock has jumped past it,
    // its original slot is historical and must never be recovered.
    if (wall_time > localWall) {
      return { kind: 'error', error: result.error, wall_time, ruleset_id: ruleset.ruleset_id };
    }
  } else {
    return { kind: 'error', error: result.error };
  }
  return null;
}

/** Resolve the next calendar slot strictly after a canonical second-precision UTC instant. */
export function nextWallOccurrence(
  afterUtc: string,
  cadence: WallCadence,
  timezone: string,
  fold: FoldChoice,
  ruleset: TimeRuleset,
): WallOccurrenceResult;
export function nextWallOccurrence(
  afterUtc: string,
  cadence: RecurringWallRule,
  timezone: string,
  fold: FoldChoice,
  ruleset: TimeRuleset,
  options: WallOccurrenceOptions,
): RecurringWallOccurrenceResult;
export function nextWallOccurrence(
  afterUtc: string,
  cadence: WallCadence | RecurringWallRule,
  timezone: string,
  fold: FoldChoice,
  ruleset: TimeRuleset,
  options?: WallOccurrenceOptions,
): RecurringWallOccurrenceResult {
  if (options && 'start_local_date' in cadence) {
    if (fold !== 'first' && fold !== 'second' && fold !== 'none')
      return { kind: 'error', error: 'INVALID_FOLD' };
    return nextRecurringOccurrence(afterUtc, cadence, timezone, fold, ruleset, options);
  }
  if ('start_local_date' in cadence || !validCadence(cadence))
    return { kind: 'error', error: 'INVALID_CADENCE' };
  if (fold !== 'first' && fold !== 'second' && fold !== 'none')
    return { kind: 'error', error: 'INVALID_FOLD' };
  const local = utcToLocal(afterUtc, timezone, ruleset);
  if (local.kind === 'error') return local;

  let { y, mo, d } = parseWall(local.wall_time)!;
  let epochDay = daysSinceEpoch(y, mo, d);
  if (cadence.frequency === 'weekly') {
    epochDay += (cadence.weekday - isoWeekday(epochDay) + 7) % 7;
    ({ y, mo, d } = civilFromEpoch(epochDay * 86400));
  } else if (cadence.frequency === 'monthly') {
    // The current month cannot supply a calendar day earlier than today's.
    if (cadence.day < d) mo += 1;
    d = cadence.day;
  }

  for (;;) {
    if (cadence.frequency === 'monthly') {
      // Missing days are not slots: advance to the next month that contains the day.
      for (;;) {
        if (mo === 13) {
          y += 1;
          mo = 1;
        }
        if (d <= daysInMonth(y, mo)) break;
        mo += 1;
      }
    }
    const wall_time = `${String(y).padStart(4, '0')}-${pad2(mo)}-${pad2(d)}T${cadence.time}:00`;
    const result = resolveCandidate(afterUtc, local.wall_time, wall_time, timezone, fold, ruleset);
    if (result) return result;

    if (cadence.frequency === 'monthly') {
      mo += 1;
    } else {
      epochDay += cadence.frequency === 'weekly' ? 7 : 1;
      ({ y, mo, d } = civilFromEpoch(epochDay * 86400));
    }
  }
}
