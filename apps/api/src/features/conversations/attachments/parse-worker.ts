// Isolated worker_threads entrypoint for bounded office document parsing (#399 Phase 1).
// Runs PDF, XLSX, DOCX, and CSV parsers off the API event loop so pathological inputs
// can be forcefully terminated via worker.terminate() on hard timeout.
import { parentPort, workerData } from 'node:worker_threads';
import type { DocumentAttachmentKind } from '@along/contracts';
import { parseDocumentAttachment } from './parse-document.js';

interface WorkerPayload {
  kind: DocumentAttachmentKind;
  bytes: Uint8Array;
  timeoutMs: number;
}

async function run() {
  if (!parentPort) return;
  const payload = workerData as WorkerPayload;
  try {
    const result = await parseDocumentAttachment(
      payload.kind,
      Buffer.from(payload.bytes.buffer, payload.bytes.byteOffset, payload.bytes.byteLength),
      { timeoutMs: payload.timeoutMs },
    );
    parentPort.postMessage({ ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : 'WORKER_PARSE_FAILED',
    });
  }
}

void run();
