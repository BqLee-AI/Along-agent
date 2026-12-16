import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool } from '../db/pool.js';
import { isUuid } from '../platform/errors.js';
import { importLegacyProvider } from '../features/model-providers/public.js';

export const MAX_PROVIDER_IMPORT_STDIN_BYTES = 32768;

export interface ProviderImportPayload {
  name: string;
  base_url: string;
  model_id: string;
  api_key: string | null;
}

// Validate CLI positional arguments and non-TTY stdin requirement before reading payload bytes.
export function parseImportOwnerId(argv: readonly string[], isTTY: boolean | undefined): string {
  const ownerId = argv[2];
  if (!ownerId || !isUuid(ownerId) || argv.length !== 3 || isTTY)
    throw new Error('invalid invocation');
  return ownerId;
}

// Read a bounded UTF-8 JSON stream (<=32 KiB) and validate the closed four-field provider payload.
export async function readProviderImportPayload(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
): Promise<ProviderImportPayload> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_PROVIDER_IMPORT_STDIN_BYTES) throw new Error('input too large');
    chunks.push(bytes);
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid input');
  const fields = input as Record<string, unknown>;
  if (
    Object.keys(fields).sort().join(',') !== 'api_key,base_url,model_id,name' ||
    typeof fields.name !== 'string' ||
    fields.name.length > 200 ||
    typeof fields.base_url !== 'string' ||
    fields.base_url.length > 2048 ||
    typeof fields.model_id !== 'string' ||
    (fields.api_key !== null &&
      (typeof fields.api_key !== 'string' || fields.api_key.length > 16384))
  )
    throw new Error('invalid input');
  return {
    name: fields.name,
    base_url: fields.base_url,
    model_id: fields.model_id,
    api_key: fields.api_key as string | null,
  };
}

// Administrator supplies the target user as argv[2], and JSON {name,base_url,
// api_key,model_id} via a protected stdin. No deployed model config is read.
async function main(): Promise<void> {
  const ownerId = parseImportOwnerId(process.argv, process.stdin.isTTY);
  const payload = await readProviderImportPayload(process.stdin);
  const pool = createPool();
  if (!pool) throw new Error('database unavailable');
  try {
    const provider = await importLegacyProvider(pool, ownerId, payload);
    console.log(`Imported provider ${provider.id} for the specified owner`);
  } finally {
    await pool.end();
  }
}

// Keep CLI side effects gated on direct execution so pure parsing helpers can be unit-tested safely.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => {
    console.error('Provider import failed');
    process.exitCode = 1;
  });
}
