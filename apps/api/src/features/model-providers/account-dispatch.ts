import type { Pool, PoolClient } from 'pg';

/** Keep the same owner fence across COMMIT and synchronous enqueue, but release
 * all row locks before starting HTTP. Never await the provider under either lock.
 */
export async function dispatchAccountModel(
  pool: Pool,
  ownerId: string,
  authorize: (client: PoolClient) => Promise<void>,
  enqueue: () => void,
) {
  const client = await pool.connect();
  let clean = false;
  try {
    await client.query('BEGIN');
    try {
      // Authorization already takes the transaction-scoped owner lock, after the
      // viewer/owner check and before locking the model and feature entities.
      await authorize(client);
    } catch (error) {
      await client.query('ROLLBACK');
      clean = true;
      throw error;
    }
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [ownerId]);
    await client.query('COMMIT');
    try {
      enqueue();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [ownerId]);
      clean = true;
    }
  } finally {
    // Closing a connection with uncertain transaction or lock state releases both.
    client.release(!clean);
  }
}
