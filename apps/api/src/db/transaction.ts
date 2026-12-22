import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { isUuid } from '../platform/errors.js';
import { getDbOwner, runWithDbOwner, runWithoutDbOwner } from './rls-context.js';

const afterCommitCallbacks = new WeakMap<PoolClient, Array<() => void>>();
const rollbackCallbacks = new WeakMap<PoolClient, Array<() => Promise<void>>>();

/** Compensate external effects only on known rollback, never on a lost COMMIT response. */
export function onRollback(client: PoolClient, callback: () => Promise<void>): void {
  const callbacks = rollbackCallbacks.get(client);
  if (callbacks) callbacks.push(callback);
  else rollbackCallbacks.set(client, [callback]);
}

async function compensateRollback(client: PoolClient): Promise<void> {
  const callbacks = rollbackCallbacks.get(client);
  if (!callbacks) return;
  rollbackCallbacks.delete(client);
  for (const callback of callbacks) {
    try {
      await callback();
    } catch {
      // Preserve the original transaction failure without leaking signed URLs.
      console.error('[db] rollback compensation failed');
    }
  }
}

export async function rollbackTransaction(client: PoolClient): Promise<void> {
  discardAfterCommit(client);
  try {
    await client.query('ROLLBACK');
    await compensateRollback(client);
  } finally {
    rollbackCallbacks.delete(client);
  }
}

/**
 * Register a synchronous post-commit hook bound to a checked-out transaction client.
 * Callbacks run only after COMMIT succeeds; ROLLBACK or connection loss discards them
 * so local wakeup/abort signals never fire for rolled-back transactions.
 */
export function onAfterCommit(client: PoolClient, callback: () => void): void {
  let list = afterCommitCallbacks.get(client);
  if (!list) {
    list = [];
    afterCommitCallbacks.set(client, list);
  }
  list.push(callback);
}

/** Flush and run all post-commit hooks after COMMIT has durably succeeded. */
export function flushAfterCommit(client: PoolClient): void {
  const list = afterCommitCallbacks.get(client);
  if (!list) return;
  afterCommitCallbacks.delete(client);
  for (const callback of list) {
    try {
      callback();
    } catch {
      // Post-commit wakeups are best-effort accelerators; durable DB facts already committed.
    }
  }
}

/** Discard any pending post-commit hooks when a transaction rolls back or fails. */
export function discardAfterCommit(client: PoolClient): void {
  afterCommitCallbacks.delete(client);
}

/**
 * Commit an active PostgreSQL transaction and flush post-commit hooks ONLY if
 * PostgreSQL actually committed (`command === 'COMMIT'`). PostgreSQL resolves
 * `COMMIT` on an already-aborted transaction with `command === 'ROLLBACK'` instead
 * of rejecting, so checking the command prevents firing local hooks after rollback.
 */
export type TransactionOutcome = 'committed' | 'rolled_back' | 'uncertain_commit';
export interface TransactionOptions {
  /** Distinguish definite ROLLBACK from an uncertain COMMIT or failed ROLLBACK. */
  onOutcome?: (outcome: TransactionOutcome) => void;
}

/** Raised when PostgreSQL answers COMMIT with command='ROLLBACK' (definitively aborted). */
export class TransactionAbortedBeforeCommitError extends Error {
  constructor(readonly command: string) {
    super(`PostgreSQL transaction aborted before commit (command=${command})`);
    this.name = 'TransactionAbortedBeforeCommitError';
  }
}

/**
 * True only when PostgreSQL itself explicitly returned a non-connection ERROR/ROLLBACK
 * response on COMMIT (e.g., 23505/40001 or command='ROLLBACK'), proving no commit occurred.
 * Connection drops (08*), shutdowns (57P*), and local driver timeouts remain uncertain.
 */
export function isDefiniteCommitAbort(error: unknown): boolean {
  if (error instanceof TransactionAbortedBeforeCommitError) return true;
  return (
    error instanceof DatabaseError &&
    error.severity === 'ERROR' &&
    typeof error.code === 'string' &&
    !error.code.startsWith('08') &&
    !error.code.startsWith('57P')
  );
}

export async function commitTransaction(client: PoolClient): Promise<void> {
  try {
    const outcome = await client.query('COMMIT');
    if (typeof outcome?.command === 'string' && outcome.command !== 'COMMIT') {
      discardAfterCommit(client);
      await compensateRollback(client);
      throw new TransactionAbortedBeforeCommitError(outcome.command);
    }
  } finally {
    rollbackCallbacks.delete(client);
  }
  flushAfterCommit(client);
}

type Work<T> = (client: PoolClient) => Promise<T>;

export async function setTransactionOwner(client: PoolClient, ownerId: string): Promise<void> {
  if (!isUuid(ownerId)) throw new TypeError('Expected a UUID database owner');
  await client.query("SELECT set_config('app.current_owner_id', $1, true)", [ownerId]);
}

// A local query timeout rejects before the server responds. Only a PostgreSQL
// error response distinguishes a failed statement from a stalled connection.
function shouldDiscard(error: unknown): boolean {
  return !(error instanceof DatabaseError && error.severity === 'ERROR');
}

async function checkout<T>(pool: Pool, fn: Work<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    return await fn(client);
  } catch (error) {
    discard = shouldDiscard(error);
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * Session advisory locks can span several short transactions. Keep the checkout
 * across them, and only recycle it after the caller has verified lock release.
 */
export async function withSessionClient<T>(
  pool: Pool,
  fn: (client: PoolClient, markClean: () => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let clean = false;
  try {
    return await fn(client, () => {
      clean = true;
    });
  } finally {
    client.release(!clean);
  }
}

// A caller-supplied session must be idle (not inside another transaction).
async function transaction<T>(
  db: Pool | PoolClient,
  begin: string,
  fn: Work<T>,
  options?: TransactionOptions,
): Promise<T> {
  const ownerId = getDbOwner();
  const borrowed = 'release' in db;
  const client = borrowed ? db : await db.connect();
  let discard = false;
  try {
    try {
      await client.query(begin);
    } catch (error) {
      options?.onOutcome?.('rolled_back');
      throw error;
    }
    let result: T;
    try {
      if (ownerId !== undefined) await setTransactionOwner(client, ownerId);
      result = await fn(client);
    } catch (error) {
      try {
        await rollbackTransaction(client);
        options?.onOutcome?.('rolled_back');
      } catch {
        // A connection whose transaction state is unknown must never serve the next owner.
        discard = true;
        options?.onOutcome?.('uncertain_commit');
      }
      throw error;
    }
    try {
      await commitTransaction(client);
      options?.onOutcome?.('committed');
      return result;
    } catch (error) {
      if (isDefiniteCommitAbort(error)) {
        options?.onOutcome?.('rolled_back');
      } else {
        discard = true;
        options?.onOutcome?.('uncertain_commit');
      }
      throw error;
    }
  } finally {
    if (!borrowed) client.release(discard);
  }
}

export function withClient<T>(pool: Pool, fn: Work<T>): Promise<T> {
  return getDbOwner() === undefined ? checkout(pool, fn) : transaction(pool, 'BEGIN READ ONLY', fn);
}

// The first SELECT (including set_config) fixes the snapshot; isolation must be in BEGIN.
const beginStatements = {
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  'repeatable read read only': 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

export function withTransaction<T>(
  pool: Pool | PoolClient,
  fn: Work<T>,
  isolation?: keyof typeof beginStatements,
  options?: TransactionOptions,
): Promise<T> {
  return transaction(pool, isolation ? beginStatements[isolation] : 'BEGIN', fn, options);
}

export function withOwnerTransaction<T>(
  pool: Pool | PoolClient,
  ownerId: string,
  fn: Work<T>,
  isolation?: keyof typeof beginStatements,
): Promise<T> {
  return runWithDbOwner(ownerId, () => withTransaction(pool, fn, isolation));
}

export function withOwnerRead<T>(
  pool: Pool | PoolClient,
  ownerId: string,
  fn: Work<T>,
): Promise<T> {
  return runWithDbOwner(ownerId, () => transaction(pool, 'BEGIN READ ONLY', fn));
}

export function withSystemClient<T>(pool: Pool, fn: Work<T>): Promise<T> {
  return runWithoutDbOwner(() => checkout(pool, fn));
}

export function withSystemTransaction<T>(
  pool: Pool,
  fn: Work<T>,
  isolation?: keyof typeof beginStatements,
): Promise<T> {
  return runWithoutDbOwner(() => withTransaction(pool, fn, isolation));
}
