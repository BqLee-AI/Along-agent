import type { PoolClient } from 'pg';
import { ApplicationError } from '../../../platform/errors.js';
import { isBillingEnabled, resolveOwnerMaxConcurrentRuns } from '../../entitlements/public.js';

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

export async function countConcurrentRuns(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ active: number }>(
    `SELECT count(*)::int AS active FROM agent_runs WHERE owner_id=$1 AND status IN ('queued','running')`,
    [ownerId],
  );
  return rows[0]!.active;
}

/** Both chat and followup admission hold lockOwner through run insertion. A snapshot
 * taken before that lock could admit two conversations into the last slot. */
export async function requireOwnerRunCapacity(client: PoolClient, ownerId: string) {
  if (!isBillingEnabled()) {
    assertOwnerRunCapacity(await countConcurrentRuns(client, ownerId), resolveOwnerRunLimit());
    return;
  }
  const limit = await resolveOwnerMaxConcurrentRuns(client, ownerId);
  if (limit === null) return;
  const current = await countConcurrentRuns(client, ownerId);
  if (current >= limit) {
    throw new ApplicationError(429, 'BUDGET_EXCEEDED', '同时运行的对话已达套餐上限，请稍后再试。', {
      reason: 'QUOTA_EXCEEDED',
      quota_key: 'maxConcurrentRuns',
      limit,
      current,
      upgrade_required: true,
    });
  }
}
