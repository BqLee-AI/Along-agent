// Bounded delta batcher for streaming model output.
// Separates raw provider chunk arrival from persisted `message.delta` batches:
// - Coalesces adjacent deltas up to `windowMs` or `maxUtf8Bytes` (hard cap 4000 UTF-16 code units).
// - Never splits UTF-16 surrogate pairs.
// - Flushes any non-empty batch independently when `windowMs` elapses, without waiting for the
//   next provider chunk or terminal usage, preserving live incremental streaming.
import { HarnessModelStepSchema, type HarnessModelStep } from '../../platform/harness-contracts';
import { ApplicationError, stateConflict } from '../../platform/errors.js';

export const DEFAULT_DELTA_BATCH_WINDOW_MS = 100;
export const DEFAULT_DELTA_BATCH_MAX_BYTES = 2048;
export const MAX_DELTA_UTF16_UNITS = 4000;

export interface DeltaBatchOptions {
  windowMs?: number;
  maxUtf8Bytes?: number;
  maxUtf16Units?: number;
}

/**
 * Split a string into chunks respecting BOTH UTF-8 byte budget and UTF-16 code unit
 * budget without ever bisecting a UTF-16 surrogate pair (design/09 §8).
 */
export function splitSafeDeltaChunks(
  text: string,
  maxUtf8Bytes = DEFAULT_DELTA_BATCH_MAX_BYTES,
  maxUtf16Units = MAX_DELTA_UTF16_UNITS,
): string[] {
  if (text.length === 0) return [];
  // Floor at 4 UTF-8 bytes / 2 UTF-16 units so a single 4-byte Unicode scalar always fits.
  const effectiveMaxUnits = Math.max(2, Math.min(maxUtf16Units, MAX_DELTA_UTF16_UNITS));
  const effectiveMaxBytes = Math.max(4, maxUtf8Bytes);
  if (text.length <= effectiveMaxUnits && Buffer.byteLength(text, 'utf8') <= effectiveMaxBytes) {
    return [text];
  }

  const chunks: string[] = [];
  let start = 0;
  let chunkBytes = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    let stepUnits = 1;
    let stepBytes = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        stepUnits = 2;
        stepBytes = 4;
      } else {
        stepBytes = 3;
      }
    } else if (code <= 0x7f) {
      stepBytes = 1;
    } else if (code <= 0x7ff) {
      stepBytes = 2;
    } else {
      stepBytes = 3;
    }

    const currentUnits = i - start;
    if (
      currentUnits > 0 &&
      (currentUnits + stepUnits > effectiveMaxUnits || chunkBytes + stepBytes > effectiveMaxBytes)
    ) {
      chunks.push(text.slice(start, i));
      start = i;
      chunkBytes = 0;
    }
    i += stepUnits;
    chunkBytes += stepBytes;
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

/**
 * Split a string into chunks of at most `maxUnits` UTF-16 code units without
 * ever bisecting a UTF-16 surrogate pair (design/09 §8).
 */
export function splitSafeUtf16Chunks(text: string, maxUnits = MAX_DELTA_UTF16_UNITS): string[] {
  return splitSafeDeltaChunks(text, Number.MAX_SAFE_INTEGER, maxUnits);
}

function parseBatchEnvInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export class ModelDeltaBatcher {
  private readonly windowMs: number;
  private readonly maxUtf8Bytes: number;
  private readonly maxUtf16Units: number;
  private readonly pendingDeltas: string[] = [];
  private pendingTerminal: Exclude<HarnessModelStep, { type: 'delta' }> | null = null;
  private inFlight: Promise<IteratorResult<HarnessModelStep, void>> | null = null;
  private closed = false;

  constructor(
    private readonly iterator: AsyncGenerator<HarnessModelStep, void, unknown>,
    options: DeltaBatchOptions = {},
  ) {
    this.windowMs =
      options.windowMs ??
      parseBatchEnvInt('ALONG_DELTA_BATCH_WINDOW_MS', DEFAULT_DELTA_BATCH_WINDOW_MS, 0, 5_000);
    this.maxUtf8Bytes = Math.max(
      4,
      options.maxUtf8Bytes ??
        parseBatchEnvInt('ALONG_DELTA_BATCH_MAX_BYTES', DEFAULT_DELTA_BATCH_MAX_BYTES, 4, 16_384),
    );
    this.maxUtf16Units = Math.max(
      2,
      Math.min(options.maxUtf16Units ?? MAX_DELTA_UTF16_UNITS, MAX_DELTA_UTF16_UNITS),
    );
  }

  private pullRaw(): Promise<IteratorResult<HarnessModelStep, void>> {
    if (!this.inFlight) {
      this.inFlight = this.iterator.next();
    }
    return this.inFlight;
  }

  private validateStep(result: IteratorResult<HarnessModelStep, void>): HarnessModelStep {
    if (result.done) {
      throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', 'model ended without completion');
    }
    const parsed = HarnessModelStepSchema.safeParse(result.value);
    if (!parsed.success) {
      throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', 'model step rejected');
    }
    return parsed.data;
  }

  private enqueueDeltaText(text: string): void {
    for (const chunk of splitSafeDeltaChunks(text, this.maxUtf8Bytes, this.maxUtf16Units)) {
      this.pendingDeltas.push(chunk);
    }
  }

  private canFit(currentText: string, currentBytes: number, addition: string): boolean {
    const addBytes = Buffer.byteLength(addition, 'utf8');
    if (currentText.length === 0) {
      return addition.length <= this.maxUtf16Units && addBytes <= this.maxUtf8Bytes;
    }
    if (currentText.length + addition.length > this.maxUtf16Units) return false;
    return currentBytes + addBytes <= this.maxUtf8Bytes;
  }

  async next(signal: AbortSignal): Promise<HarnessModelStep> {
    if (this.closed || signal.aborted) throw stateConflict('harness attempt stopped');

    // Drain any already-buffered deltas first (for example, overflow from a large chunk).
    let accumulated = '';
    let accumulatedBytes = 0;
    while (this.pendingDeltas.length > 0) {
      const head = this.pendingDeltas[0]!;
      if (!this.canFit(accumulated, accumulatedBytes, head)) {
        return { type: 'delta', delta: accumulated };
      }
      this.pendingDeltas.shift();
      accumulated += head;
      accumulatedBytes += Buffer.byteLength(head, 'utf8');
      if (
        this.windowMs <= 0 ||
        accumulatedBytes >= this.maxUtf8Bytes ||
        accumulated.length >= this.maxUtf16Units
      ) {
        return { type: 'delta', delta: accumulated };
      }
    }

    // If a terminal step was already received behind buffered deltas, flush any remaining text first.
    if (this.pendingTerminal) {
      if (accumulated.length > 0) return { type: 'delta', delta: accumulated };
      const terminal = this.pendingTerminal;
      this.pendingTerminal = null;
      return terminal;
    }

    // Pull at least one step if we have nothing accumulated yet.
    if (accumulated.length === 0) {
      const firstResult = await this.pullRaw();
      this.inFlight = null;
      const step = this.validateStep(firstResult);
      if (step.type !== 'delta') return step;
      this.enqueueDeltaText(step.delta);
      const head = this.pendingDeltas.shift()!;
      accumulated = head;
      accumulatedBytes = Buffer.byteLength(head, 'utf8');
      if (
        this.windowMs <= 0 ||
        this.pendingDeltas.length > 0 ||
        accumulatedBytes >= this.maxUtf8Bytes ||
        accumulated.length >= this.maxUtf16Units
      ) {
        return { type: 'delta', delta: accumulated };
      }
    }

    // Coalesce subsequent deltas up to the bounded window or size cap.
    // Crucially, the timer races independently against `inFlight` so a single short chunk
    // flushes as soon as `windowMs` expires without waiting for another chunk or usage.
    const deadline = Date.now() + this.windowMs;
    while (
      this.windowMs > 0 &&
      accumulatedBytes < this.maxUtf8Bytes &&
      accumulated.length < this.maxUtf16Units &&
      !signal.aborted
    ) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const nextPromise = this.pullRaw();
      const outcome = await raceWithDeadline(nextPromise, remaining, signal);
      if (outcome.kind === 'aborted') throw stateConflict('harness attempt stopped');
      if (outcome.kind === 'timeout') {
        // Leave `this.inFlight` intact so the next call resumes awaiting the exact same chunk.
        break;
      }

      this.inFlight = null;
      const step = this.validateStep(outcome.result);
      if (step.type !== 'delta') {
        this.pendingTerminal = step;
        break;
      }

      const pieces = splitSafeDeltaChunks(step.delta, this.maxUtf8Bytes, this.maxUtf16Units);
      let overflow = false;
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!;
        if (!this.canFit(accumulated, accumulatedBytes, piece)) {
          for (let j = i; j < pieces.length; j++) this.pendingDeltas.push(pieces[j]!);
          overflow = true;
          break;
        }
        accumulated += piece;
        accumulatedBytes += Buffer.byteLength(piece, 'utf8');
      }
      if (overflow) break;
    }

    return { type: 'delta', delta: accumulated };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.inFlight) {
      // Prevent unhandled rejection if closing cancels an in-flight provider read.
      void this.inFlight.catch(() => undefined);
      this.inFlight = null;
    }
    await this.iterator.return().catch(() => undefined);
  }
}

async function raceWithDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ kind: 'value'; result: T } | { kind: 'timeout' } | { kind: 'aborted' }> {
  if (signal.aborted) return { kind: 'aborted' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then((result) => ({ kind: 'value' as const, result })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
        timer.unref?.();
      }),
      new Promise<{ kind: 'aborted' }>((resolve) => {
        onAbort = () => resolve({ kind: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
