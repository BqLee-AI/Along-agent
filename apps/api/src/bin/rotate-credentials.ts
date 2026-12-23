import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { DEFAULT_POOL_CONNECTION_TIMEOUT_MS } from '../db/pool.js';
import { loadCredentialKeyring } from '../platform/crypto/index.js';
import { sumRotationCounts, type RotationCounts } from '../platform/crypto/rotation.js';
import { rotateModelProviderCredentials } from '../features/model-providers/public.js';
import { rotateEmailCredentials } from '../features/email-connectors/public.js';
import { rotateOfficeCredentials } from '../features/office-connectors/public.js';
import { rotateWechatCredentials } from '../features/news-briefings/public.js';
import { rotateChannelCredentials } from '../features/channels/public.js';
import { rotateMcpServerCredentials } from '../features/remote-mcp/public.js';

interface Options {
  apply: boolean;
  batchSize: number;
}

const defaultBatchSize = 100;
const maxBatchSize = 10_000;
function validateBatchSize(batchSize: number): void {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > maxBatchSize)
    throw new Error('invalid batch size');
}

export function parseRotationArgs(args: readonly string[]): Options {
  let apply: boolean | undefined;
  let batchSize: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply' || arg === '--dry-run') {
      if (apply !== undefined) throw new Error('invalid invocation');
      apply = arg === '--apply';
    } else if (arg === '--batch-size' || arg.startsWith('--batch-size=')) {
      if (batchSize !== undefined) throw new Error('invalid invocation');
      const raw = arg === '--batch-size' ? args[++i] : arg.slice('--batch-size='.length);
      if (!raw || !/^\d+$/.test(raw)) throw new Error('invalid batch size');
      batchSize = Number(raw);
      validateBatchSize(batchSize);
    } else {
      throw new Error('invalid invocation');
    }
  }
  if (apply === undefined) throw new Error('invalid invocation');
  return { apply, batchSize: batchSize ?? defaultBatchSize };
}

/**
 * Dry-run authenticates candidates without generating replacement ciphertext or
 * writing audit events. Apply commits each row together with its audit event.
 * A failed row aborts the run without exposing database/crypto diagnostics;
 * already committed rows remain safe to skip on an idempotent subsequent run.
 */
export async function rotateCredentials(pool: Pool, options: Options): Promise<RotationCounts> {
  validateBatchSize(options.batchSize);
  try {
    const keyring = loadCredentialKeyring();
    if (!keyring) throw new Error('credential keyring required');
    const scan = { ...options, activeKeyId: keyring.active };
    return sumRotationCounts([
      await rotateModelProviderCredentials(pool, scan),
      await rotateEmailCredentials(pool, scan),
      await rotateOfficeCredentials(pool, scan),
      await rotateWechatCredentials(pool, scan),
      await rotateChannelCredentials(pool, scan),
      await rotateMcpServerCredentials(pool, scan),
    ]);
  } catch {
    // PostgreSQL errors can contain entire failing tuples and crypto errors can
    // include sensitive configuration. Never retain original causes in output.
    throw new Error('credential rotation failed');
  }
}

async function main(): Promise<void> {
  const options = parseRotationArgs(process.argv.slice(2));
  // A tenant-scoped connection would silently scan zero rows under forced RLS.
  const connectionString = process.env.WORKER_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error('database unavailable');
  // A dedicated CLI pool has no generic connection-error logger: an idle
  // connection failure must not print potentially sensitive driver diagnostics.
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
  });
  pool.on('error', () => {
    process.exitCode = 1;
  });
  try {
    const result = await rotateCredentials(pool, options);
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => {
    process.exitCode = 1;
  });
}
