import type { Pool, PoolClient } from 'pg';
import { setTransactionOwner, withSessionClient } from '../../db/transaction.js';

/** Keep the same owner fence across COMMIT and synchronous enqueue, but release
 * all row locks before starting HTTP. Never await the provider under either lock.
 */
export async function dispatchAccountModel(
  pool: Pool,
  ownerId: string,
  authorize: (client: PoolClient) => Promise<void>,
  enqueue: () => void,
) {
  return withSessionClient(pool, async (client, markClean) => {
    await client.query('BEGIN');
    try {
      await setTransactionOwner(client, ownerId);
      // Authorization already takes the transaction-scoped owner lock, after the
      // viewer/owner check and before locking the model and feature entities.
      await authorize(client);
    } catch (error) {
      await client.query('ROLLBACK');
      markClean();
      throw error;
    }
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [ownerId]);
    await client.query('COMMIT');
    try {
      enqueue();
    } finally {
      const { rows } = await client.query<{ unlocked: boolean }>(
        'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
        [ownerId],
      );
      if (rows[0]?.unlocked === true) markClean();
    }
  });
}
