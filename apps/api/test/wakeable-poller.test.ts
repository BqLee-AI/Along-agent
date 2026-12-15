import { describe, expect, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { SignalHub } from '../src/db/signal-hub.js';
import { readiness } from '../src/http/health/model.js';
import { loadTimeContext } from '../src/features/time/public.js';
import { startWakeablePoller } from '../src/worker/wakeable-poller.js';

function fakePool(): Pool {
  return {
    options: { host: '127.0.0.1', port: 1 },
  } as unknown as Pool;
}

describe('WakeablePoller and bounded /readyz deadline', () => {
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

  test('applies bounded error backoff when a tick fails with zero progress and mid-tick self-wakeup', async () => {
    let failing = true;
    let recovered = false;
    let selfWake: (() => void) | null = null;

    const poller = startWakeablePoller({
      name: 'error-backoff-test',
      subscribeWake: [
        (onWake) => {
          selfWake = onWake;
          return () => {
            selfWake = null;
          };
        },
      ],
      fallbackMs: 15_000,
      errorRetryMs: 80,
      run: async () => {
        if (failing) {
          // Simulate a mid-tick self-wakeup (e.g. failed acquire releasing its own slot):
          // must NOT bypass errorRetryMs into a 0ms infinite spin.
          selfWake?.();
          return { hasMore: false, hadErrors: true, nextDelayMs: 0 };
        }
        recovered = true;
        return { hasMore: false, nextDelayMs: null };
      },
    });

    try {
      await delay(200);
      // With errorRetryMs = 80ms over 200ms, at most ~3 ticks (vs hundreds if 0ms spinning).
      expect(poller.completedTicks).toBeGreaterThanOrEqual(2);
      expect(poller.completedTicks).toBeLessThanOrEqual(5);

      // Recovery works immediately on next backoff tick (or external wake).
      failing = false;
      const deadline = Date.now() + 1_000;
      while (!recovered && Date.now() < deadline) {
        await delay(10);
      }
      expect(recovered).toBe(true);
    } finally {
      await poller.stop();
    }
  });
});
