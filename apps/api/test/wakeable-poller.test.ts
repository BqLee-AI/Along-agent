import { describe, expect, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { RunDriver } from '../src/agent/execution/driver/driver.js';
import { SignalHub } from '../src/db/signal-hub.js';
import { getDbOwner, runWithDbOwner } from '../src/db/rls-context.js';
import { readiness } from '../src/http/health/model.js';
import { loadTimeContext } from '../src/features/time/public.js';
import { startWakeablePoller } from '../src/worker/wakeable-poller.js';

function fakePool(): Pool {
  return {
    options: { host: '127.0.0.1', port: 1 },
  } as unknown as Pool;
}

describe('WakeablePoller and bounded /readyz deadline', () => {
  test('post-commit wakeups never pass the HTTP owner to a worker claim', async () => {
    const claimed = Promise.withResolvers<string | undefined>();
    const poller = startWakeablePoller({
      name: 'owner-isolation',
      run: async () => claimed.resolve(getDbOwner()),
    });
    try {
      runWithDbOwner('11111111-1111-4111-8111-111111111111', poller.wake);
      expect(await claimed.promise).toBeUndefined();
    } finally {
      await poller.stop();
    }
  });

  test('coalesces mid-tick wakeups, drains backlog immediately, and honors dynamic nextDelayMs', async () => {
    const hub = new SignalHub(fakePool(), { isolateLocalBus: true });
    let tickNum = 0;
    const tickTimes: number[] = [];
    const gate = Promise.withResolvers<void>();
    const firstTickRunning = Promise.withResolvers<void>();
    let releaseLocal: (() => void) | null = null;

    const poller = startWakeablePoller({
      name: 'test-poller',
      signalHub: hub,
      topic: 'followups',
      subscribeWake: [
        (onWake) => {
          releaseLocal = onWake;
          return () => {
            releaseLocal = null;
          };
        },
      ],
      fallbackMs: 15_000,
      disconnectedFallbackMs: 15_000,
      backlogDelayMs: 5,
      minDelayMs: 20,
      run: async () => {
        tickNum++;
        tickTimes.push(performance.now());
        if (tickNum === 1) {
          firstTickRunning.resolve();
          await gate.promise;
          return { hasMore: false, nextDelayMs: null };
        }
        if (tickNum === 2) {
          // Hit batch cap -> must immediately drain tick 3 without sleeping fallbackMs.
          return { hasMore: true, nextDelayMs: null };
        }
        if (tickNum === 3) {
          // Schedule next due item 60ms from now -> tick 4 must wake around 60ms.
          return { hasMore: false, nextDelayMs: 60 };
        }
        return { hasMore: false, nextDelayMs: null };
      },
    });

    try {
      await firstTickRunning.promise;
      // Trigger both a local slot-release wakeup AND a topic wakeup while tick 1 is running.
      releaseLocal!();
      hub.wakeTopicLocal('followups');
      gate.resolve();

      const deadline = Date.now() + 2_000;
      while (poller.completedTicks < 4 && Date.now() < deadline) {
        await delay(10);
      }
      expect(poller.completedTicks).toBe(4);
      // Tick 2 -> Tick 3 (hasMore backlog): immediate (< 100ms).
      expect(tickTimes[2]! - tickTimes[1]!).toBeLessThan(150);
      // Tick 3 -> Tick 4 (nextDelayMs: 60): woke around 60ms, nowhere near 15s fallback.
      expect(tickTimes[3]! - tickTimes[2]!).toBeGreaterThanOrEqual(45);
      expect(tickTimes[3]! - tickTimes[2]!).toBeLessThan(400);

      // Idle after tick 4: stays quiet without busy-polling.
      await delay(120);
      expect(poller.completedTicks).toBe(4);
    } finally {
      await poller.stop();
      expect(hub.activeListenerCount).toBe(0);
      await hub.close();
    }
  });

  test('readiness enforces total wall-clock deadline across connect + query and deduplicates concurrent bursts', async () => {
    const time = loadTimeContext('fixture-v1');

    // Case 1: pool.connect() hangs past deadline -> returns NOT_READY within deadline and releases late client.
    let connectCalls = 0;
    let lateReleased = false;
    const lateConnect = Promise.withResolvers<PoolClient>();
    const hangingConnectPool = {
      connect: () => {
        connectCalls++;
        return lateConnect.promise;
      },
    } as unknown as Pool;

    const start1 = performance.now();
    const res1 = await readiness(hangingConnectPool, time, 80);
    const elapsed1 = performance.now() - start1;
    expect(res1).toEqual({ status: 'not_ready', reason: 'NOT_READY' });
    expect(elapsed1).toBeLessThan(400);
    expect(connectCalls).toBe(1);

    // Resolving the slow connect later must immediately release the client back to the pool.
    lateConnect.resolve({
      query: async () => ({ rows: [] }),
      release: () => {
        lateReleased = true;
      },
    } as unknown as PoolClient);
    await delay(10);
    expect(lateReleased).toBe(true);

    // Case 2: connect (65ms) and query (65ms) each fit inside 100ms alone,
    // but their sum (130ms) exceeds the 100ms TOTAL deadline -> must fail with NOT_READY
    // and destroy the hung connection (proving no per-stage timeout reset).
    let destroyedOnTimeout: unknown = null;
    const twoStageExceedsTotalPool = {
      connect: async () => {
        await delay(65);
        return {
          query: async () => {
            await delay(65);
            return { rows: [{ '?column?': 1 }] };
          },
          release: (err?: unknown) => {
            destroyedOnTimeout = err;
          },
        } as unknown as PoolClient;
      },
    } as unknown as Pool;

    const start2 = performance.now();
    const res2 = await readiness(twoStageExceedsTotalPool, time, 100);
    const elapsed2 = performance.now() - start2;
    expect(res2).toEqual({ status: 'not_ready', reason: 'NOT_READY' });
    expect(elapsed2).toBeLessThan(350);
    expect(destroyedOnTimeout).toBe(true);

    // Case 3: concurrent default-deadline probes coalesce into a single DB checkout (no unbounded queue).
    let burstConnects = 0;
    const slowHealthyPool = {
      connect: async () => {
        burstConnects++;
        await delay(50);
        return {
          query: async () => ({ rows: [{ '?column?': 1 }] }),
          release: () => undefined,
        } as unknown as PoolClient;
      },
    } as unknown as Pool;

    const burst = await Promise.all(
      Array.from({ length: 10 }, () => readiness(slowHealthyPool, time)),
    );
    expect(burst.every((r) => r.status === 'ok')).toBe(true);
    expect(burstConnects).toBe(1);
  });

  test('error backoff respects earlier nextDelayMs, preserves external mid-tick wakeups, and retries mixed batches', async () => {
    // 1) Event A fails admission while Plan B is due in 60ms (with errorRetryMs=2000):
    //    Poller must wake for Plan B at ~60ms instead of sleeping 2000ms.
    let tick = 0;
    const planBProcessedAt = Promise.withResolvers<number>();
    const startAt = performance.now();
    const pollerA = startWakeablePoller({
      name: 'error-with-earlier-due',
      fallbackMs: 15_000,
      errorRetryMs: 2_000,
      minDelayMs: 20,
      run: async () => {
        tick++;
        if (tick === 1) {
          return { hasMore: false, hadErrors: true, nextDelayMs: 60 };
        }
        if (tick === 2) {
          planBProcessedAt.resolve(performance.now() - startAt);
        }
        return { hasMore: false, nextDelayMs: null };
      },
    });
    try {
      const elapsed = await Promise.race([
        planBProcessedAt.promise,
        delay(1_000).then(() => {
          throw new Error('earlier nextDelayMs was suppressed by errorRetryMs');
        }),
      ]);
      expect(elapsed).toBeGreaterThanOrEqual(45);
      expect(elapsed).toBeLessThan(500);
    } finally {
      await pollerA.stop();
    }

    // 2) Mixed batch (A succeeded, B temporarily failed -> hadErrors=true, nextDelayMs=8000):
    //    Poller must retry B on errorRetryMs (80ms) while staying bounded under persistent failure.
    let failing = true;
    let recovered = false;
    const pollerB = startWakeablePoller({
      name: 'mixed-batch-error-retry',
      fallbackMs: 15_000,
      errorRetryMs: 80,
      run: async () => {
        if (failing) {
          return { hasMore: false, hadErrors: true, nextDelayMs: 8_000 };
        }
        recovered = true;
        return { hasMore: false, nextDelayMs: null };
      },
    });
    try {
      await delay(200);
      // Bounded by 80ms errorRetryMs (~2-4 ticks in 200ms, never spinning at 0ms).
      expect(pollerB.completedTicks).toBeGreaterThanOrEqual(2);
      expect(pollerB.completedTicks).toBeLessThanOrEqual(5);

      failing = false;
      const deadline = Date.now() + 1_000;
      while (!recovered && Date.now() < deadline) {
        await delay(10);
      }
      expect(recovered).toBe(true);
    } finally {
      await pollerB.stop();
    }

    // 3) External wakeup arriving mid-tick during an errored tick must NOT be dropped.
    let externalTick = 0;
    const midTickGate = Promise.withResolvers<void>();
    const tick1Started = Promise.withResolvers<void>();
    const tick2Started = Promise.withResolvers<void>();
    const pollerC = startWakeablePoller({
      name: 'error-preserves-external-wake',
      fallbackMs: 15_000,
      errorRetryMs: 5_000,
      run: async () => {
        externalTick++;
        if (externalTick === 1) {
          tick1Started.resolve();
          await midTickGate.promise;
          return { hasMore: false, hadErrors: true, nextDelayMs: null };
        }
        tick2Started.resolve();
        return { hasMore: false, nextDelayMs: null };
      },
    });
    try {
      await tick1Started.promise;
      pollerC.wake();
      midTickGate.resolve();
      await Promise.race([
        tick2Started.promise,
        delay(500).then(() => {
          throw new Error('external mid-tick wake was dropped by error branch');
        }),
      ]);
    } finally {
      await pollerC.stop();
    }
  });

  test('RunDriver orphan scan continues on healthy page budget exhaustion but backs off on query error', async () => {
    // Part A: Healthy full page hits orphanScanMaxPages=1 -> continues in 50ms and wraps.
    const cursors: Array<string | null> = [];
    const wrapped = Promise.withResolvers<void>();
    let pageCalls = 0;
    function ownershipPool(page: (params: [string | null]) => Promise<unknown>) {
      return {
        connect: async () => ({
          query: async (sql: string, params: [string | null]) =>
            sql.includes('pg_try_advisory_lock') ? { rows: [{ acquired: false }] } : page(params),
          release: () => undefined,
          on: () => undefined,
          removeListener: () => undefined,
        }),
        end: async () => undefined,
      } as unknown as Pool;
    }
    const mockOwnershipPool = ownershipPool(async (params) => {
      cursors.push(params[0]);
      pageCalls++;
      if (pageCalls === 1) {
        return {
          rows: Array.from({ length: 32 }, (_, idx) => ({
            id: `00000000-0000-0000-0000-${String(idx + 1).padStart(12, '0')}`,
            owner_id: 'owner-1',
            conversation_id: 'conv-1',
          })),
        };
      }
      if (pageCalls === 2) {
        wrapped.resolve();
        return { rows: [] };
      }
      return { rows: [] };
    });

    const driver = new RunDriver(mockOwnershipPool, 4, {
      orphanScanIntervalMs: 60_000,
      orphanScanMaxPages: 1,
    });
    try {
      await Promise.race([
        wrapped.promise,
        delay(1_000).then(() => {
          throw new Error('orphan scan stalled until next interval instead of continuing');
        }),
      ]);
      expect(cursors).toEqual([null, '00000000-0000-0000-0000-000000000032']);
    } finally {
      await driver.shutdown();
    }

    // Part B: Page 1 returns 32 rows, page 2 fails with a DB error -> must NOT enter a 50ms retry storm.
    let errorPassCalls = 0;
    const secondFailed = Promise.withResolvers<void>();
    const failingPagePool = ownershipPool(async () => {
      errorPassCalls++;
      if (errorPassCalls === 1) {
        return {
          rows: Array.from({ length: 32 }, (_, idx) => ({
            id: `00000000-0000-0000-0000-${String(idx + 1).padStart(12, '0')}`,
            owner_id: 'owner-1',
            conversation_id: 'conv-1',
          })),
        };
      }
      secondFailed.resolve();
      throw new Error('simulated DB outage on page 2');
    });

    const failingDriver = new RunDriver(failingPagePool, 4, {
      orphanScanIntervalMs: 60_000,
      orphanScanMaxPages: 2,
    });
    try {
      await Promise.race([
        secondFailed.promise,
        delay(1_000).then(() => {
          throw new Error('second page query was not reached');
        }),
      ]);
      await delay(220);
      // Must NOT spin at 50ms after catching a query error (strictly 2 calls total).
      expect(errorPassCalls).toBe(2);
    } finally {
      await failingDriver.shutdown();
    }
  });
});
