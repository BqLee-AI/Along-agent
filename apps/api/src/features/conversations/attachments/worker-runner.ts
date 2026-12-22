// Bounded-concurrency terminable Worker runner for office document parsing (#399 Phase 1).
// Isolates PDF/XLSX/DOCX/CSV parsing off the main API event loop and guarantees real
// CPU termination via `worker.terminate()` when `timeoutMs` elapses.
import { Worker } from 'node:worker_threads';
import type { DocumentAttachmentKind } from '@along/contracts';
import {
  ATTACHMENT_DOC_MAX_BYTES,
  ATTACHMENT_PARSE_MAX_CONCURRENCY,
  ATTACHMENT_PARSE_TIMEOUT_MS,
} from './constants.js';
import type { ParsedDocument } from './parse-document.js';

const defaultWorkerUrl = new URL(
  import.meta.url.endsWith('.ts') ? './parse-worker.ts' : './parse-worker.js',
  import.meta.url,
);

let activeWorkers = 0;
const waiters: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activeWorkers < ATTACHMENT_PARSE_MAX_CONCURRENCY) {
    activeWorkers++;
    return;
  }
  // Slot ownership is transferred directly by releaseSlot(), so activeWorkers never dips or overshoots.
  await new Promise<void>((resolve) => {
    waiters.push(resolve);
  });
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    next();
  } else {
    activeWorkers = Math.max(0, activeWorkers - 1);
  }
}

export interface ParseWorkerOptions {
  timeoutMs?: number;
  /** Optional worker module URL override for deterministic timeout/termination tests. */
  workerUrl?: URL;
}

type WorkerResponse = { ok: true; result: ParsedDocument } | { ok: false; error: string };

/**
 * Parse an office document inside an isolated terminable worker thread under
 * bounded concurrency and a real hard timeout.
 */
export async function parseDocumentInWorker(
  kind: DocumentAttachmentKind,
  bytes: Buffer,
  options?: ParseWorkerOptions,
): Promise<ParsedDocument> {
  if (bytes.length === 0 || bytes.length > ATTACHMENT_DOC_MAX_BYTES) {
    return {
      kind,
      parseStatus: 'failed',
      errorCode: 'DOC_SIZE_LIMIT',
      securityViolation: true,
      meta: { error_code: 'DOC_SIZE_LIMIT' },
    };
  }

  const timeoutMs = options?.timeoutMs ?? ATTACHMENT_PARSE_TIMEOUT_MS;
  const workerUrl = options?.workerUrl ?? defaultWorkerUrl;

  await acquireSlot();
  try {
    // Copy into a dedicated ArrayBuffer so transferList never detaches the caller's Buffer.
    const transferred = new Uint8Array(bytes.byteLength);
    transferred.set(bytes);

    return await new Promise<ParsedDocument>((resolve) => {
      let settled = false;
      const worker = new Worker(workerUrl, {
        workerData: { kind, bytes: transferred, timeoutMs },
        transferList: [transferred.buffer],
      });

      const finish = (doc: ParsedDocument) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void worker
          .terminate()
          .catch(() => undefined)
          .finally(() => resolve(doc));
      };

      const timer = setTimeout(() => {
        finish({
          kind,
          parseStatus: 'failed',
          errorCode: 'PARSE_TIMEOUT',
          securityViolation: true,
          meta: { error_code: 'PARSE_TIMEOUT' },
        });
      }, timeoutMs);

      worker.once('message', (msg: WorkerResponse) => {
        if (msg && msg.ok) {
          finish(msg.result);
        } else {
          finish({
            kind,
            parseStatus: 'failed',
            errorCode: 'DOC_PARSE_WORKER_FAILED',
            securityViolation: false,
            meta: { error_code: 'DOC_PARSE_WORKER_FAILED' },
          });
        }
      });

      worker.once('error', () => {
        finish({
          kind,
          parseStatus: 'failed',
          errorCode: 'DOC_PARSE_WORKER_CRASHED',
          securityViolation: true,
          meta: { error_code: 'DOC_PARSE_WORKER_CRASHED' },
        });
      });

      worker.once('exit', (code) => {
        if (!settled) {
          finish({
            kind,
            parseStatus: 'failed',
            errorCode: code === 0 ? 'DOC_PARSE_EMPTY_EXIT' : 'DOC_PARSE_WORKER_CRASHED',
            securityViolation: code !== 0,
            meta: {
              error_code: code === 0 ? 'DOC_PARSE_EMPTY_EXIT' : 'DOC_PARSE_WORKER_CRASHED',
            },
          });
        }
      });
    });
  } finally {
    releaseSlot();
  }
}
