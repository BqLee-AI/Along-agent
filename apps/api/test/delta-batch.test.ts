import { describe, expect, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessModelStep } from '../src/platform/harness-contracts';
import {
  ModelDeltaBatcher,
  splitSafeDeltaChunks,
  splitSafeUtf16Chunks,
} from '../src/agent/runtime/delta-batch.js';

function completeStep(content: string): HarnessModelStep {
  return {
    type: 'complete',
    reply: {
      message: { content, tool_calls: [] },
      usage: { total_tokens: 30 },
    },
  };
}

describe('ModelDeltaBatcher and UTF-16 safe splitting', () => {
  test('never splits UTF-16 surrogate pairs at the 4000-unit frame boundary', () => {
    // 3999 BMP chars + 1 surrogate pair (2 UTF-16 units) = 4001 units total.
    const emoji = '😀';
    expect(emoji.length).toBe(2);
    const text = 'a'.repeat(3999) + emoji + 'z'.repeat(10);
    const chunks = splitSafeUtf16Chunks(text, 4000);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBe(3999);
    expect(chunks[1]!.startsWith(emoji)).toBe(true);
    expect(chunks.join('')).toBe(text);
  });

  test('enforces both UTF-8 byte budget and UTF-16 unit budget on single oversized legal chunks', async () => {
    const cases = [
      { name: '4000 ASCII chars', input: 'a'.repeat(4000) },
      { name: '4000 CJK chars (12 KiB UTF-8)', input: '中'.repeat(4000) },
      { name: '1000 4-byte emoji (4000 bytes, 2000 UTF-16 units)', input: '😀'.repeat(1000) },
    ];
    for (const { input } of cases) {
      // Direct splitter check
      const direct = splitSafeDeltaChunks(input, 2048, 4000);
      expect(direct.join('')).toBe(input);
      for (const piece of direct) {
        expect(Buffer.byteLength(piece, 'utf8')).toBeLessThanOrEqual(2048);
        expect(piece.length).toBeLessThanOrEqual(4000);
      }

      // Through ModelDeltaBatcher
      async function* stream(): AsyncGenerator<HarnessModelStep, void, unknown> {
        yield { type: 'delta', delta: input };
        yield completeStep(input);
      }
      const batcher = new ModelDeltaBatcher(stream(), { windowMs: 50, maxUtf8Bytes: 2048 });
      const controller = new AbortController();
      const out: string[] = [];
      for (;;) {
        const step = await batcher.next(controller.signal);
        if (step.type === 'delta') {
          expect(Buffer.byteLength(step.delta, 'utf8')).toBeLessThanOrEqual(2048);
          expect(step.delta.length).toBeLessThanOrEqual(4000);
          out.push(step.delta);
        } else {
          expect(step.type).toBe('complete');
          break;
        }
      }
      expect(out.join('')).toBe(input);
      expect(out.length).toBeGreaterThanOrEqual(2);
      await batcher.close();
    }
  });

  test('windowMs=0 preserves exact per-chunk boundaries without coalescing adjacent deltas', async () => {
    async function* stream(): AsyncGenerator<HarnessModelStep, void, unknown> {
      yield { type: 'delta', delta: 'first ' };
      yield { type: 'delta', delta: 'second' };
      yield completeStep('first second');
    }
    const batcher = new ModelDeltaBatcher(stream(), { windowMs: 0, maxUtf8Bytes: 2048 });
    const controller = new AbortController();
    expect(await batcher.next(controller.signal)).toEqual({ type: 'delta', delta: 'first ' });
    expect(await batcher.next(controller.signal)).toEqual({ type: 'delta', delta: 'second' });
    expect((await batcher.next(controller.signal)).type).toBe('complete');
    await batcher.close();
  });

  test('flushes a single short delta independently when windowMs elapses without waiting for next chunk', async () => {
    const gate = Promise.withResolvers<void>();
    async function* stream(): AsyncGenerator<HarnessModelStep, void, unknown> {
      yield { type: 'delta', delta: '你好' };
      await gate.promise;
      yield { type: 'delta', delta: '世界' };
      yield completeStep('你好世界');
    }

    const batcher = new ModelDeltaBatcher(stream(), { windowMs: 40, maxUtf8Bytes: 2048 });
    const controller = new AbortController();

    const started = performance.now();
    const first = await batcher.next(controller.signal);
    const elapsed = performance.now() - started;

    expect(first).toEqual({ type: 'delta', delta: '你好' });
    // Must flush around the 40ms window, well before gate is ever resolved.
    expect(elapsed).toBeGreaterThanOrEqual(30);
    expect(elapsed).toBeLessThan(300);

    // Release remaining stream; in-flight iterator.next() must seamlessly deliver the rest.
    gate.resolve();
    const second = await batcher.next(controller.signal);
    expect(second).toEqual({ type: 'delta', delta: '世界' });
    const third = await batcher.next(controller.signal);
    expect(third.type).toBe('complete');
    await batcher.close();
  });

  test('coalesces 200 rapid deltas into bounded batches while preserving exact text and terminal step', async () => {
    const piece = '片段数据1234'; // 16 bytes UTF-8
    const total = 200;
    const expected = piece.repeat(total);

    async function* stream(): AsyncGenerator<HarnessModelStep, void, unknown> {
      for (let i = 0; i < total; i++) {
        yield { type: 'delta', delta: piece };
        await delay(1);
      }
      yield completeStep(expected);
    }

    const batcher = new ModelDeltaBatcher(stream(), { windowMs: 60, maxUtf8Bytes: 512 });
    const controller = new AbortController();
    const batches: string[] = [];
    let terminal: HarnessModelStep | null = null;

    for (;;) {
      const step = await batcher.next(controller.signal);
      if (step.type === 'delta') {
        expect(step.delta.length).toBeLessThanOrEqual(4000);
        batches.push(step.delta);
      } else {
        terminal = step;
        break;
      }
    }

    expect(batches.join('')).toBe(expected);
    // 200 chunks * 16 bytes = 3200 bytes -> bounded by 512 bytes/batch -> far fewer than 200 writes.
    expect(batches.length).toBeLessThan(20);
    expect(batches.length).toBeGreaterThanOrEqual(6);
    expect(terminal?.type).toBe('complete');
    await batcher.close();
  });

  test('aborts immediately during batch accumulation and closes underlying iterator cleanly', async () => {
    let closed = false;
    const controller = new AbortController();
    async function* stream(): AsyncGenerator<HarnessModelStep, void, unknown> {
      try {
        yield { type: 'delta', delta: '先发一点' };
        await new Promise<void>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      } finally {
        closed = true;
      }
    }

    const batcher = new ModelDeltaBatcher(stream(), { windowMs: 5_000, maxUtf8Bytes: 2048 });
    setTimeout(() => controller.abort(), 30);

    await expect(batcher.next(controller.signal)).rejects.toThrow('harness attempt stopped');
    await batcher.close();
    expect(closed).toBe(true);
  });
});
