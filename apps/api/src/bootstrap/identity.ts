import type { Pool } from 'pg';
import { createAccountService, type AccountServiceOptions } from '../features/identity/public.js';

export type ConfiguredAccountOptions = Omit<AccountServiceOptions, 'hasOrphanHistory'>;

/** Maintenance and HTTP share the same history qualification, without starting a process. */
export function createConfiguredAccountService(pool: Pool, options: ConfiguredAccountOptions = {}) {
  return createAccountService(pool, {
    ...options,
    async hasOrphanHistory(client) {
      // Pre-auth cannot scan business rows under RLS. The DB exposes only the admission gate.
      const { rows } = await client.query<{ orphaned: boolean }>(
        'SELECT has_orphan_history() AS orphaned',
      );
      return rows[0]!.orphaned;
    },
  });
}
