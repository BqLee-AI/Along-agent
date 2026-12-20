import { describe, expect, test } from 'bun:test';
import { resolveWorkerConcurrencyBudget, runBounded } from '../src/platform/scheduling/fairness.js';
import {
  assertOwnerRunCapacity,
  resolveOwnerRunLimit,
} from '../src/features/conversations/run/capacity.js';

describe('fair scheduling', () => {
  test('a failed job frees a lane without aborting the batch or changing result order', async () => {
    const gate = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const failure = new Error('rate limited');
    const pending = runBounded([0, 1, 2, 3], 2, async (item) => {
      peak = Math.max(peak, ++active);
      try {
        if (item === 0) await gate.promise;
        if (item === 1) throw failure;
        if (item === 3) gate.resolve();
        return item;
      } finally {
        active--;
      }
    });
    expect(await pending).toEqual([
      { status: 'fulfilled', value: 0 },
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: 2 },
      { status: 'fulfilled', value: 3 },
    ]);
    expect(peak).toBe(2);
    expect(active).toBe(0);
  });

  test('each loop leaves capacity for other workers even on a small pool', () => {
    for (let max = 2; max <= 32; max++) {
      const lanes = resolveWorkerConcurrencyBudget(max);
      expect(Number.isInteger(lanes)).toBe(true);
      expect(lanes).toBeGreaterThan(0);
      expect(lanes).toBeLessThan(max);
    }
  });

  test('message admission rejects the first excess run, not the last free slot', () => {
    expect(['0', '1', 'bad', '2', '16', '17'].map(resolveOwnerRunLimit)).toEqual([
      1, 1, 2, 2, 16, 16,
    ]);
    assertOwnerRunCapacity(1, 2);
    for (const active of [2, 3]) {
      expect(() => assertOwnerRunCapacity(active, 2)).toThrow(
        expect.objectContaining({
          code: 429,
          errorCode: 'BUDGET_EXCEEDED',
          details: { reason: 'OWNER_CONCURRENT_RUN_LIMIT' },
        }),
      );
    }
  });
});
