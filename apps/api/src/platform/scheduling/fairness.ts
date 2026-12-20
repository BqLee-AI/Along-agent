import type { PoolClient } from 'pg';

/** Keep results in input order and drain every lane even when one item fails. */
export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new RangeError('invalid concurrency');
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  async function drain() {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index]!, index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, concurrency) }, drain));
  return results;
}

/** Production worker pools have at least two connections. Leave half for competing loops. */
export function resolveWorkerConcurrencyBudget(poolMax: number): number {
  return Math.max(1, Math.floor(poolMax / 2));
}

// SQL fragments below take only static column/order expressions from the owning repository.
export function ownerRankSql(owner: string, order: string): string {
  return `row_number() OVER (PARTITION BY ${owner} ORDER BY ${order})`;
}

export function ownerReadySql(owner: string, kind: 'office-learning' | 'memory-learning'): string {
  return `NOT EXISTS (SELECT 1 FROM worker_owner_backoffs b WHERE b.owner_id=${owner}
    AND b.worker_kind='${kind}' AND b.backoff_until>statement_timestamp())`;
}

const backoff = { baseMs: 60_000, maxMs: 3_600_000 };

// Share the caller's owner scope and transaction with the job state change.
export async function recordOwnerBackoffFailure(
  db: PoolClient,
  ownerId: string,
  kind: string,
  errorCode: string,
): Promise<void> {
  // Increment and derive the deadline in one upsert: concurrent failures must not lose a step.
  // Bound the exponent itself so a long outage cannot overflow power() before least() runs.
  await db.query(
    `INSERT INTO worker_owner_backoffs AS b
       (owner_id,worker_kind,consecutive_failures,backoff_until,last_error_code)
     VALUES ($1,$2,1,clock_timestamp()+$4*interval '1 millisecond',$3)
     ON CONFLICT (owner_id,worker_kind) DO UPDATE SET
       consecutive_failures=b.consecutive_failures+1,last_error_code=excluded.last_error_code,
       backoff_until=clock_timestamp()+least($5::float8,$4*power(2::float8,least(b.consecutive_failures,30)))*interval '1 millisecond',
       updated_at=clock_timestamp()`,
    [ownerId, kind, errorCode, backoff.baseMs, backoff.maxMs],
  );
}

export async function clearOwnerBackoff(
  db: PoolClient,
  ownerId: string,
  kind: string,
): Promise<void> {
  // A parallel job may have failed after this one was admitted. Don't erase its live deadline.
  await db.query(
    `DELETE FROM worker_owner_backoffs WHERE owner_id=$1 AND worker_kind=$2 AND backoff_until<=statement_timestamp()`,
    [ownerId, kind],
  );
}
