// Package entry: #3 normalize API. Type shell intentionally replaced:
// FoldChoice earlier|later|ask -> first|second|none per design/05 §1 (contract fix, no callers).
export type {
  AliasTable,
  AmbiguousCandidate,
  FoldChoice,
  NormalizeError,
  NormalizeErrorCode,
  NormalizeOk,
  NormalizeResult,
  TimeRuleset,
  ZoneRules,
  ZoneTransition,
} from './types';
export { FIXTURE_V1 } from './fixtures/fixture-v1';
export { normalize, formatUtc } from './normalize';
export { classifyEntry, findReminderDirective, ALIAS_TABLE_V1 } from './entry';
export type { EntryClass, EntryClassifyResult } from './entry';
export type { EntryInput } from './entry';
export { isSupportedRuleset, utcInCoverage } from './profile';
export { freezeValue, sameValue } from './immutable';
export { reminderDateExpression, reminderTimezoneReply } from './reminder-source';
export { addElapsed, utcToLocal } from './elapsed';
export type { UtcToLocalResult } from './elapsed';
export { isOriginalSlot, nextWallOccurrence, WALL_CLOCK_PATTERN } from './wall-occurrence';
export type {
  RecurringWallOccurrenceResult,
  RecurringWallRule,
  WallCadence,
  WallOccurrenceOptions,
  WallOccurrenceResult,
} from './wall-occurrence';
