import { FIXTURE_V1 } from './fixtures/fixture-v1';
import { sameValue } from './immutable';
import { parseUtcEpoch } from './civil';
import type { TimeRuleset, ZoneRules } from './types';

export function offsetAtUtc(zone: ZoneRules, epoch: number): number {
  let offset = zone.base_offset_seconds;
  for (const transition of zone.transitions) {
    const at = parseUtcEpoch(transition.at_utc);
    if (at !== null && epoch >= at) offset = transition.offset_seconds;
  }
  return offset;
}

// A version identifies content, not merely a label. Never repair a damaged pack.
export function isSupportedRuleset(value: unknown): value is TimeRuleset {
  return sameValue(value, FIXTURE_V1);
}

export function utcInCoverage(ruleset: TimeRuleset, timezoneId: string, utc: string): boolean {
  const coverage = ruleset.zones[timezoneId]?.coverage;
  const epoch = parseUtcEpoch(utc);
  if (!coverage || epoch === null) return false;
  const start = parseUtcEpoch(coverage.utc_start);
  const end = parseUtcEpoch(coverage.utc_end);
  return start !== null && end !== null && epoch >= start && epoch < end;
}
