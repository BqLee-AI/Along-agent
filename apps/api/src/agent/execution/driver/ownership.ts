import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  commitTransaction,
  discardAfterCommit,
  isDefiniteCommitAbort,
  rollbackTransaction,
  setTransactionOwner,
  withTransaction,
  type TransactionOptions,
} from '../../../db/transaction.js';
import { getDbOwner, runWithDbOwner, runWithoutDbOwner } from '../../../db/rls-context.js';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';

export const activeExecutions = new Map<string, AbortController>();

/** One checked-out PostgreSQL session, never reconnected or reused after loss. */
export class RunOwnership {
  readonly token = randomUUID();
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private queue: Promise<void> = Promise.resolve();
  private lost = false;
  private closed = false;
  private readonly onClientError: (err: Error) => void;
  private readonly onClientEnd: () => void;

  private constructor(
    private readonly client: PoolClient,
    readonly runId: string,
    private readonly keys: readonly [number, number],
    private readonly ownerId: string | undefined,
  ) {
    this.signal = this.controller.signal;
    this.onClientError = (err: Error) => {
      console.error('[run-ownership] pg client error', { runId, message: err.message });
      this.lose();
    };
    this.onClientEnd = () => {
      if (!this.closed) console.error('[run-ownership] pg client ended unexpectedly', { runId });
      this.lose();
    };
    client.on('error', this.onClientError);
    client.on('end', this.onClientEnd);
  }

  static async tryAcquire(
    pool: Pool,
    runId: string,
    ownerId = getDbOwner(),
  ): Promise<RunOwnership | null> {
    const digest = createHash('sha256').update('along/run-owner/v1\0').update(runId).digest();
    const keys = [digest.readInt32BE(0), digest.readInt32BE(4)] as const;
    const client = await pool.connect();
    try {
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1::int,$2::int) AS acquired',
        [...keys],
      );
      if (!result.rows[0]?.acquired) {
        client.release();
        return null;
      }
      return new RunOwnership(client, runId, keys, ownerId);
    } catch (error) {
      client.release(true);
      throw error;
    }
  }

  private lose(): void {
    if (!this.lost) {
      this.lost = true;
      this.controller.abort();
    }
  }
  revoke(): void {
    this.lose();
  }

  async assert(client: PoolClient, runId: string, attemptId?: string): Promise<void> {
    if (this.closed || this.lost || client !== this.client || runId !== this.runId) {
      console.error('[run-ownership] assert precheck failed', {
        runId,
        expectedRunId: this.runId,
        closed: this.closed,
        lost: this.lost,
        clientMatch: client === this.client,
      });
      throw stateConflict('Run ownership lost');
    }
    try {
      const result = await client.query<{ attempt_ok: boolean; lock_ok: boolean }>(
        `SELECT ($1::uuid IS NULL OR EXISTS (
           SELECT 1 FROM run_attempts a
           WHERE a.id=$1 AND a.run_id=$2 AND a.lease_token=$3
         )) AS attempt_ok, EXISTS (
           SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()
             AND granted AND mode='ExclusiveLock' AND objsubid=2
             AND classid=$4::bigint::oid AND objid=$5::bigint::oid
         ) AS lock_ok`,
        [attemptId ?? null, runId, this.token, this.keys[0] >>> 0, this.keys[1] >>> 0],
      );
      const row = result.rows[0];
      if (!row?.attempt_ok || !row?.lock_ok) {
        console.error('[run-ownership] assert query failed', {
          runId,
          attemptId: attemptId ?? null,
          attemptOk: row?.attempt_ok ?? false,
          lockOk: row?.lock_ok ?? false,
        });
        throw stateConflict('Run ownership lost');
      }
    } catch (error) {
      if (!(error instanceof ApplicationError)) {
        console.error('[run-ownership] assert query error', {
          runId,
          message: error instanceof Error ? error.message.slice(0, 200) : String(error),
        });
      }
      this.lose();
      throw error;
    }
  }

  /** No external I/O belongs inside this serialized transaction. */
  async transaction<T>(
    fn: (client: PoolClient) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const previous = this.queue;
    this.queue = promise;
    await previous;
    try {
      if (this.closed || this.lost) {
        options?.onOutcome?.('rolled_back');
        throw stateConflict('Run ownership lost');
      }
      try {
        await this.client.query('BEGIN');
      } catch (error) {
        console.error('[run-ownership] BEGIN failed', {
          runId: this.runId,
          message: error instanceof Error ? error.message.slice(0, 200) : String(error),
        });
        this.lose();
        options?.onOutcome?.('rolled_back');
        throw error;
      }
      let value: T;
      try {
        if (this.ownerId !== undefined) await setTransactionOwner(this.client, this.ownerId);
        value = await (this.ownerId === undefined
          ? runWithoutDbOwner(() => fn(this.client))
          : runWithDbOwner(this.ownerId, () => fn(this.client)));
      } catch (error) {
        // A driver/SQL error can leave the session or the COMMIT outcome
        // uncertain. Domain rejections are safe to roll back and continue.
        if (!(error instanceof ApplicationError)) {
          console.error('[run-ownership] non-ApplicationError in transaction', {
            runId: this.runId,
            name: error instanceof Error ? error.name : typeof error,
            message: error instanceof Error ? error.message.slice(0, 240) : String(error),
          });
          this.lose();
        }
        // Logical fencing can happen while this backend is still connected.
        // Release its row locks before another session accounts for late effects.
        try {
          await rollbackTransaction(this.client);
          options?.onOutcome?.('rolled_back');
        } catch {
          this.lose();
          options?.onOutcome?.('uncertain_commit');
        }
        throw error;
      }
      if (this.lost || this.closed) {
        try {
          await rollbackTransaction(this.client);
          options?.onOutcome?.('rolled_back');
        } catch {
          this.lose();
          options?.onOutcome?.('uncertain_commit');
        }
        throw stateConflict('Run ownership lost');
      }
      try {
        await commitTransaction(this.client);
        options?.onOutcome?.('committed');
      } catch (error) {
        console.error('[run-ownership] COMMIT failed', {
          runId: this.runId,
          message: error instanceof Error ? error.message.slice(0, 200) : String(error),
        });
        discardAfterCommit(this.client);
        this.lose();
        options?.onOutcome?.(isDefiniteCommitAbort(error) ? 'rolled_back' : 'uncertain_commit');
        throw error;
      }
      return value;
    } finally {
      resolve();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.queue;
    try {
      if (!this.lost) {
        const result = await this.client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock($1::int,$2::int) AS unlocked',
          [...this.keys],
        );
        if (!result.rows[0]?.unlocked) this.lose();
      }
    } catch {
      this.lose();
    } finally {
      this.client.removeListener('error', this.onClientError);
      this.client.removeListener('end', this.onClientEnd);
      this.client.release(this.lost);
    }
  }
}

export async function withRunTransaction<T>(
  pool: Pool,
  ownership: Pick<RunOwnership, 'transaction'> | undefined,
  fn: (client: PoolClient) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  if (ownership) return ownership.transaction(fn, options);
  return withTransaction(pool, fn, undefined, options);
}
