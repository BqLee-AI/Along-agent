import { civilFromEpoch, daysInMonth, daysSinceEpoch, pad2, parseWall } from './civil.js';
import { utcToLocal } from './elapsed.js';
import { normalize } from './normalize.js';
import type { AmbiguousCandidate, FoldChoice, NormalizeOk, TimeRuleset } from './types.js';

export type WallCadence =
  | { frequency: 'daily'; time: string }
  | { frequency: 'weekly'; time: string; weekday: number }
  | { frequency: 'monthly'; time: string; day: number };

export const WALL_CLOCK_PATTERN = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;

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

/** Resolve the next calendar slot strictly after a canonical second-precision UTC instant. */
export function nextWallOccurrence(
  afterUtc: string,
  cadence: WallCadence,
  timezone: string,
  fold: FoldChoice,
  ruleset: TimeRuleset,
): WallOccurrenceResult {
  if (!validCadence(cadence)) return { kind: 'error', error: 'INVALID_CADENCE' };
  if (fold !== 'first' && fold !== 'second' && fold !== 'none')
    return { kind: 'error', error: 'INVALID_FOLD' };
  const local = utcToLocal(afterUtc, timezone, ruleset);
  if (local.kind === 'error') return local;

  let { y, mo, d } = parseWall(local.wall_time)!;
  let epochDay = daysSinceEpoch(y, mo, d);
  if (cadence.frequency === 'weekly') {
    const isoWeekday = ((((epochDay + 3) % 7) + 7) % 7) + 1; // 1970-01-01 was Thursday.
    epochDay += (cadence.weekday - isoWeekday + 7) % 7;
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
    const result = normalize(wall_time, timezone, fold, ruleset);
    if (result.kind === 'ok') {
      if (result.fire_at_utc > afterUtc) {
        return { ...result, wall_time, tzdb_version: ruleset.tzdb_version };
      }
    } else if (result.error === 'AMBIGUOUS_LOCAL_TIME') {
      // normalize always returns both candidates for an unresolved fold.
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
      // A spring gap has no UTC instant to compare. Once the local clock has
      // jumped past it, that calendar slot is historical and must not be recovered.
      if (wall_time > local.wall_time) {
        return { kind: 'error', error: result.error, wall_time, ruleset_id: ruleset.ruleset_id };
      }
    } else {
      return { kind: 'error', error: result.error };
    }

    if (cadence.frequency === 'monthly') {
      mo += 1;
    } else {
      epochDay += cadence.frequency === 'weekly' ? 7 : 1;
      ({ y, mo, d } = civilFromEpoch(epochDay * 86400));
    }
  }
}
