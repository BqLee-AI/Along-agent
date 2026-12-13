import type { Pool } from 'pg';
import type { ActivityEntry } from '@along/contracts';

export interface ActivityQuery {
  ownerId: string;
  sessionId: string;
  limit: number;
}

/** Provide recent owner-scoped facts, rechecking eligibility before disclosing content or links. */
export interface ActivityProjection {
  label: string;
  read(pool: Pool, query: ActivityQuery): Promise<ActivityEntry[]>;
}
