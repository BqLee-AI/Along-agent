import type { Pool, PoolClient } from 'pg';

const afterCommitCallbacks = new WeakMap<PoolClient, Array<() => void>>();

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
export async function commitTransaction(client: PoolClient): Promise<void> {
  const outcome = await client.query('COMMIT');
  if (typeof outcome?.command === 'string' && outcome.command !== 'COMMIT') {
    discardAfterCommit(client);
    throw new Error(`PostgreSQL transaction aborted before commit (command=${outcome.command})`);
  }
  flushAfterCommit(client);
}

// Read-only helper: run fn with a checked-out client, always released.
export async function withClient<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

// Write helper (PR2 confirm/reject): BEGIN/COMMIT/ROLLBACK around fn.
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let result: T;
    try {
      result = await fn(client);
    } catch (err) {
      discardAfterCommit(client);
      await client.query('ROLLBACK');
      throw err;
    }
    try {
      await commitTransaction(client);
    } catch (err) {
      discardAfterCommit(client);
      throw err;
    }
    return result;
  } finally {
    discardAfterCommit(client);
    client.release();
  }
}
