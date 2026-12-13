import type { Pool } from 'pg';
import type { Oversight } from '@along/contracts';
import type { ActivityProjection, ActivityQuery } from './activity-projection.js';

export const activityLimit = 100;

export async function readAvailable<T>(
  label: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    // Providers may handle private material. Log the failed source, not its
    // exception message/SQL parameters, and surface its unavailability separately.
    console.warn('oversight source unavailable', {
      label,
      kind: error instanceof Error ? error.name : 'UNKNOWN',
    });
    return undefined;
  }
}

export async function readTimeline(
  pool: Pool,
  query: ActivityQuery,
  projections: readonly ActivityProjection[],
): Promise<Oversight['timeline']> {
  const results = await Promise.all(
    projections.map(({ label, read }) => readAvailable(label, () => read(pool, query))),
  );
  const entries: Oversight['timeline']['entries'] = [];
  const unavailable: string[] = [];
  results.forEach((result, index) => {
    if (result) entries.push(...result);
    else unavailable.push(projections[index]!.label);
  });
  entries.sort(
    (a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt) || a.id.localeCompare(b.id),
  );
  if (entries.length > query.limit) entries.length = query.limit;
  return { entries, unavailable };
}
