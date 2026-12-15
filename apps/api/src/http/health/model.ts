import type { Pool, PoolClient } from 'pg';
import type { TimeContext } from '../../features/time/public.js';

export const READINESS_DEADLINE_MS = 1_500;

export type ReadinessResult =
  | { readonly status: 'ok' }
  | {
      readonly status: 'not_ready';
      readonly reason: 'TZDB_UNAVAILABLE' | 'NOT_READY';
      readonly details?: { readonly missing: string[] };
    };

// Coalesce concurrent `/readyz` DB probes per pool so health-check bursts during a
// database stall never queue unboundedly against the connection pool.
const inFlightProbeByPool = new WeakMap<Pool, Promise<boolean>>();

function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ kind: 'ok'; value: T } | { kind: 'timeout' }> {
  if (timeoutMs <= 0) return Promise.resolve({ kind: 'timeout' });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then((value) => ({ kind: 'ok' as const, value })),
    new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function probeDatabaseWithinDeadline(pool: Pool, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  // Support lightweight unit-test pool mocks that only expose `query()`.
  if (typeof pool.connect !== 'function') {
    const queryPromise = pool.query('SELECT 1');
    try {
      const outcome = await raceTimeout(queryPromise, deadlineMs);
      if (outcome.kind === 'timeout') {
        void queryPromise.catch(() => undefined);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  let client: PoolClient | null = null;
  try {
    const connectPromise = pool.connect();
    const connectOutcome = await raceTimeout(connectPromise, deadline - Date.now());
    if (connectOutcome.kind === 'timeout') {
      // Never leak a checked-out client if `pool.connect()` resolves after timeout.
      void connectPromise.then(
        (lateClient) => lateClient.release(),
        () => undefined,
      );
      return false;
    }
    client = connectOutcome.value;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      client.release();
      client = null;
      return false;
    }
    const queryPromise = client.query('SELECT 1');
    const queryOutcome = await raceTimeout(queryPromise, remaining);
    if (queryOutcome.kind === 'timeout') {
      void queryPromise.catch(() => undefined);
      // Destroy a hung connection rather than returning it to the healthy pool.
      client.release(true);
      client = null;
      return false;
    }
    client.release();
    client = null;
    return true;
  } catch (error) {
    if (client) {
      client.release(error instanceof Error ? error : true);
      client = null;
    }
    return false;
  }
}

/**
 * Evaluate readiness with a single wall-clock deadline (default 1500ms) covering
 * pool checkout, TCP/PG connect, and `SELECT 1`.
 */
export async function readiness(
  pool: Pool | null,
  time: TimeContext,
  deadlineMs = READINESS_DEADLINE_MS,
): Promise<ReadinessResult> {
  if (!time.available)
    return {
      status: 'not_ready',
      reason: 'TZDB_UNAVAILABLE',
      ...(time.missing.length ? { details: { missing: [...time.missing] } } : {}),
    } as const;
  if (!pool) return { status: 'not_ready', reason: 'NOT_READY' } as const;

  const useSingleflight = deadlineMs === READINESS_DEADLINE_MS;
  let probe = useSingleflight ? inFlightProbeByPool.get(pool) : undefined;
  if (!probe) {
    probe = probeDatabaseWithinDeadline(pool, deadlineMs).finally(() => {
      if (useSingleflight && inFlightProbeByPool.get(pool) === probe) {
        inFlightProbeByPool.delete(pool);
      }
    });
    if (useSingleflight) inFlightProbeByPool.set(pool, probe);
  }
  return (await probe)
    ? ({ status: 'ok' } as const)
    : ({ status: 'not_ready', reason: 'NOT_READY' } as const);
}
