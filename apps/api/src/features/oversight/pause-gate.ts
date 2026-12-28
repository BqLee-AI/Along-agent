import type { PoolClient } from 'pg';
import type { BackgroundPauseState } from '@along/contracts';
import { ApplicationError } from '../../platform/errors.js';

type QueryClient = Pick<PoolClient, 'query'>;
export interface BackgroundPauseGate {
  /** Transaction-safe PG clock check. For action admission, hold the owner lock first. */
  isBackgroundPaused(client: QueryClient, ownerId: string): Promise<boolean>;
  readBackgroundPause(client: QueryClient, ownerId: string): Promise<BackgroundPauseState>;
}

const activeSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `${p}background_paused_since IS NOT NULL AND ${p}background_resumed_at IS NULL AND (${p}background_paused_until IS NULL OR ${p}background_paused_until > clock_timestamp())`;
};
const active = activeSql();

/** Static owner column expression for filtering before a worker's batch limit. */
export function backgroundRunningSql(owner: string): string {
  return `NOT EXISTS (SELECT 1 FROM users u WHERE u.id=${owner} AND ${activeSql('u')})`;
}

export const backgroundPauseGate: BackgroundPauseGate = {
  async isBackgroundPaused(client, ownerId) {
    const { rowCount } = await client.query(`SELECT 1 FROM users WHERE id=$1 AND ${active}`, [
      ownerId,
    ]);
    return rowCount === 1;
  },
  async readBackgroundPause(client, ownerId) {
    const {
      rows: [row],
    } = await client.query<{
      paused: boolean;
      background_paused_until: Date | null;
      background_pause_updated_at: Date | null;
    }>(
      `SELECT ${active} AS paused, background_paused_until, background_pause_updated_at
       FROM users WHERE id=$1`,
      [ownerId],
    );
    return {
      paused: row?.paused ?? false,
      until: row?.paused ? (row.background_paused_until?.toISOString() ?? null) : null,
      updatedAt: row?.background_pause_updated_at?.toISOString() ?? null,
    };
  },
};

export class BackgroundPausedError extends ApplicationError {
  constructor() {
    super(400010, 'STATE_CONFLICT', '账号后台已暂停。');
  }
}

/** Hold the owner lock in the admitting transaction. */
export async function requireBackgroundRunning(
  client: QueryClient,
  ownerId: string,
): Promise<void> {
  if (await backgroundPauseGate.isBackgroundPaused(client, ownerId))
    throw new BackgroundPausedError();
}

/** A pending opportunity predating resumption must not be replayed, even if no worker tick ran during the pause. */
export async function isBackgroundOpportunitySkipped(
  client: QueryClient,
  ownerId: string,
  eligibleAt: Date | string | readonly (Date | string)[],
): Promise<boolean> {
  // With multiple independent triggers, any one after the cutoff can admit the
  // effect. Compare in PostgreSQL to retain the precision of stored timestamps.
  const beforeResume = Array.isArray(eligibleAt)
    ? `coalesce(background_resumed_at, background_paused_until) >= ALL($2::timestamptz[])`
    : `$2::timestamptz <= coalesce(background_resumed_at, background_paused_until)`;
  const { rowCount } = await client.query(
    `SELECT 1 FROM users WHERE id=$1 AND background_paused_since IS NOT NULL
     AND ((${active}) OR ${beforeResume})`,
    [ownerId, eligibleAt],
  );
  return rowCount === 1;
}
