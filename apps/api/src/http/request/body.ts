import { MAX_HTTP_BODY_BYTES as MAX_BODY_BYTES } from '@along/contracts';
import { ApplicationError, validationError } from '../../platform/errors.js';

/** Signed webhooks must authenticate the exact bytes, with the same streaming cap as JSON. */
export async function readRawBody(request: Request): Promise<Buffer | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        throw new ApplicationError(413, 'PAYLOAD_TOO_LARGE', 'request body too large');
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, bytes);
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    return null;
  } finally {
    reader.releaseLock();
  }
}

export async function readBody(request: Request): Promise<{ body: unknown } | null> {
  const bytes = await readRawBody(request);
  if (!bytes) return null;
  try {
    return { body: JSON.parse(bytes.toString('utf8')) as unknown };
  } catch {
    throw validationError('invalid JSON body');
  }
}

export function checkDeclaredBodySize(length: string | string[] | undefined): void {
  if (typeof length === 'string' && Number(length) > MAX_BODY_BYTES)
    throw new ApplicationError(413, 'PAYLOAD_TOO_LARGE', 'request body too large');
}
