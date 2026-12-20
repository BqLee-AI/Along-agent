import type { PoolClient } from 'pg';
import { ApplicationError } from '../../../platform/errors.js';

export function resolveOwnerRunLimit(raw = process.env.MAX_CONCURRENT_RUNS_PER_OWNER): number {
  // Self-hosted owners share the driver's execution slots. Only an absent cap
  // gets the higher allowance; malformed deployment settings stay conservative.
  if (!raw?.trim()) return 10;
  const value = Number(raw);
  return Number.isInteger(value) ? Math.min(16, Math.max(1, value)) : 2;
}

export function assertOwnerRunCapacity(active: number, limit: number): void {
  if (active >= limit) {
    throw new ApplicationError(429, 'BUDGET_EXCEEDED', '同时运行的对话已达上限，请稍后再试。', {
      reason: 'OWNER_CONCURRENT_RUN_LIMIT',
    });
  }
}

/** Both chat and followup admission hold lockOwner through run insertion. A snapshot
 * taken before that lock could admit two conversations into the last slot. */
export async function requireOwnerRunCapacity(client: PoolClient, ownerId: string) {
  const { rows } = await client.query<{ active: number }>(
    `SELECT count(*)::int AS active FROM agent_runs WHERE owner_id=$1 AND status IN ('queued','running')`,
    [ownerId],
  );
  assertOwnerRunCapacity(rows[0]!.active, resolveOwnerRunLimit());
}
