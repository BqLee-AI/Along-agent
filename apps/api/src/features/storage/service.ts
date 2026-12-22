import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { createPool } from '../../db/pool.js';
import {
  onRollback,
  withOwnerRead,
  withOwnerTransaction,
  withSystemTransaction,
} from '../../db/transaction.js';
import { ApplicationError, notFound, notReady, stateConflict } from '../../platform/errors.js';
import { runBounded } from '../../platform/scheduling/fairness.js';
import { assertStorageBytesAllowed, isBillingEnabled } from '../entitlements/public.js';
import {
  clientStorageCategories,
  configuredStorage,
  storageKey,
  type ObjectStorage,
  type StorageCategory,
} from '../../platform/object-storage/index.js';

const uploadTtl = 300;
const downloadTtl = 120;
const images = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const allowedTypes = new Set([
  ...images,
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/pdf',
  'application/zip',
  'application/octet-stream',
  'audio/mpeg',
  'audio/wav',
  'video/mp4',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]);
export const uploadSchema = z
  .strictObject({
    // Clients may never reserve internal server-only categories such as `sandbox_artifact`.
    category: z.enum(clientStorageCategories),
    filename: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .refine((name) => name !== '.' && name !== '..' && !/[\\/\p{Cc}\p{Cs}]/u.test(name)),
    content_type: z.string().refine((type) => allowedTypes.has(type)),
    byte_size: z
      .number()
      .int()
      .nonnegative()
      .max(5 * 1024 ** 3),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .refine((input) => input.category !== 'avatar' || images.includes(input.content_type));

type Upload = z.infer<typeof uploadSchema>;
interface Usage {
  committed_bytes: string;
  pending_bytes: string;
  object_count: number;
}
interface StoredObject {
  id: string;
  storage_key: string;
  original_filename: string | null;
  byte_size: string;
  sha256: string;
  status: 'pending' | 'committed' | 'deleted';
  bound: boolean;
  category: StorageCategory;
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function storageEnabled() {
  return !!configuredStorage();
}
function requiredStorage() {
  const storage = configuredStorage();
  if (!storage) throw notReady('object storage unavailable');
  return storage;
}

function totalBytes(usage: Pick<Usage, 'committed_bytes' | 'pending_bytes'>) {
  return Number(usage.committed_bytes) + Number(usage.pending_bytes);
}

// Serialize allocation, including the first upload, before consulting entitlements.
async function allocate(
  client: PoolClient,
  ownerId: string,
  size: number,
  category: StorageCategory,
  creditBytes: number,
) {
  await client.query(
    'INSERT INTO owner_storage_usage(owner_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [ownerId],
  );
  const { rows } = await client.query<Usage>(
    'SELECT committed_bytes,pending_bytes FROM owner_storage_usage WHERE owner_id=$1 FOR UPDATE',
    [ownerId],
  );
  // A CAS replacement retires the locked predecessor in the same transaction.
  // Charge both objects until the swap succeeds, but check quota on net growth.
  const growth = size - creditBytes;
  const current = totalBytes(rows[0]!);
  if (isBillingEnabled()) {
    await assertStorageBytesAllowed(
      client,
      ownerId,
      current,
      growth,
      category === 'attachment' ? size : 0,
    );
  } else {
    const limit = Number(process.env.MAX_STORAGE_BYTES_PER_OWNER || 1024 ** 3);
    if (!Number.isSafeInteger(limit) || limit < 0) throw notReady('invalid storage limit');
    if (current + growth > limit)
      throw new ApplicationError(429, 'BUDGET', 'storage quota exceeded');
  }
  await client.query(
    `UPDATE owner_storage_usage SET pending_bytes=pending_bytes+$2,updated_at=now() WHERE owner_id=$1`,
    [ownerId, size],
  );
}

async function insertPending(
  client: PoolClient,
  ownerId: string,
  input: Omit<Upload, 'filename' | 'category'> & {
    category: StorageCategory;
    filename: string | undefined;
  },
  creditBytes = 0,
) {
  await allocate(client, ownerId, input.byte_size, input.category, creditBytes);
  const id = randomUUID();
  const key = storageKey(ownerId, input.category, id);
  const { rows } = await client.query<{ expires_at: Date }>(
    `INSERT INTO stored_objects
     (id,owner_id,category,storage_key,original_filename,content_type,byte_size,sha256,status,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',clock_timestamp()+$9*interval '1 second') RETURNING expires_at`,
    [
      id,
      ownerId,
      input.category,
      key,
      input.filename,
      input.content_type,
      input.byte_size,
      input.sha256,
      uploadTtl,
    ],
  );
  return { id, key, expiresAt: rows[0]!.expires_at };
}

export async function reserveUpload(pool: Pool, ownerId: string, input: Upload) {
  const storage = requiredStorage();
  return withOwnerTransaction(pool, ownerId, async (client) => {
    const { id, key, expiresAt } = await insertPending(client, ownerId, input);
    const signed = storage.presignPut(
      key,
      input.byte_size,
      input.content_type,
      input.sha256,
      uploadTtl,
    );
    return {
      object_id: id,
      upload_url: signed.url,
      method: 'PUT' as const,
      headers: signed.headers,
      expires_at: expiresAt.toISOString(),
    };
  });
}

async function findObject(client: PoolClient, ownerId: string, id: string) {
  const { rows } = await client.query<StoredObject>(
    `SELECT id,storage_key,original_filename,byte_size,sha256,status,bound,category
    FROM stored_objects WHERE owner_id=$1 AND id=$2`,
    [ownerId, id],
  );
  if (!rows[0]) throw notFound();
  return rows[0];
}

export async function commitUpload(pool: Pool, ownerId: string, id: string) {
  const storage = requiredStorage();
  const object = await withOwnerRead(pool, ownerId, (client) => findObject(client, ownerId, id));
  if (object.category === 'sandbox_artifact') throw notFound();
  if (object.status !== 'pending') throw stateConflict('upload is not pending');
  const head = await storage.head(object.storage_key);
  if (
    !head ||
    head.byteSize !== Number(object.byte_size) ||
    (head.sha256 !== null && head.sha256 !== object.sha256)
  )
    throw stateConflict('uploaded object does not match reservation');
  // No transaction is held across HEAD. Recheck expiry and state in the winning UPDATE.
  return withOwnerTransaction(pool, ownerId, async (client) => {
    await commitPending(client, ownerId, [id], false, head.etag);
    return { object_id: id, status: 'committed' as const };
  });
}

export async function downloadUrl(pool: Pool, ownerId: string, id: string) {
  const storage = requiredStorage();
  const object = await withOwnerRead(pool, ownerId, (client) => findObject(client, ownerId, id));
  // Drafts, browser artifacts, and sandbox artifacts require live route-level authorization.
  if (
    object.category === 'sandbox_artifact' ||
    object.status !== 'committed' ||
    (object.bound && object.category !== 'workspace_file')
  )
    throw notFound();
  return {
    download_url: storage.presignGet(
      object.storage_key,
      object.original_filename ?? id,
      downloadTtl,
    ),
    expires_in: downloadTtl,
  };
}

async function readUsage(client: PoolClient, ownerId: string) {
  const { rows } = await client.query<Usage>(
    'SELECT committed_bytes,pending_bytes,object_count FROM owner_storage_usage WHERE owner_id=$1',
    [ownerId],
  );
  return rows[0];
}

export async function storageBytesUsed(client: PoolClient, ownerId: string) {
  const usage = await readUsage(client, ownerId);
  return usage ? totalBytes(usage) : 0;
}

export async function storageUsage(pool: Pool, ownerId: string) {
  const usage = await withOwnerRead(pool, ownerId, (client) => readUsage(client, ownerId));
  return {
    committed_bytes: Number(usage?.committed_bytes ?? 0),
    pending_bytes: Number(usage?.pending_bytes ?? 0),
    object_count: usage?.object_count ?? 0,
  };
}

export interface ClaimedAttachmentObject {
  id: string;
  storage_key: string;
  original_filename: string | null;
  content_type: string;
  byte_size: number;
  sha256: string;
}

// Atomically bind committed unbound attachment objects inside the admitting message
// transaction and return them in the caller's exact submitted order. Any missing,
// foreign, uncommitted, wrong-category, or already-bound ID rolls back with 404.
export async function claimAttachmentObjects(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
): Promise<ClaimedAttachmentObject[]> {
  if (!ids.length || new Set(ids).size !== ids.length) throw notFound();
  const { rows } = await client.query<{
    id: string;
    storage_key: string;
    original_filename: string | null;
    content_type: string;
    byte_size: string;
    sha256: string;
  }>(
    `UPDATE stored_objects SET bound=true
     WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND category='attachment' AND status='committed' AND NOT bound
     RETURNING id,storage_key,original_filename,content_type,byte_size,sha256`,
    [ownerId, ids],
  );
  if (rows.length !== ids.length) throw notFound();
  const byId = new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        storage_key: row.storage_key,
        original_filename: row.original_filename,
        content_type: row.content_type,
        byte_size: Number(row.byte_size),
        sha256: row.sha256,
      },
    ]),
  );
  return ids.map((id) => byId.get(id)!);
}

/** Read committed, unbound attachment metadata for pre-transaction parsing without mutating bound. */
export async function readUnboundAttachmentObjects(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
): Promise<ClaimedAttachmentObject[]> {
  if (!ids.length || new Set(ids).size !== ids.length) return [];
  const { rows } = await client.query<{
    id: string;
    storage_key: string;
    original_filename: string | null;
    content_type: string;
    byte_size: string;
    sha256: string;
  }>(
    `SELECT id,storage_key,original_filename,content_type,byte_size,sha256
     FROM stored_objects
     WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND category='attachment' AND status='committed' AND NOT bound`,
    [ownerId, ids],
  );
  const byId = new Map(
    rows.map((row) => [
      row.id,
      {
        id: row.id,
        storage_key: row.storage_key,
        original_filename: row.original_filename,
        content_type: row.content_type,
        byte_size: Number(row.byte_size),
        sha256: row.sha256,
      },
    ]),
  );
  return ids.flatMap((id) => {
    const found = byId.get(id);
    return found ? [found] : [];
  });
}

// Binding and generic deletion compete on the same row. Referenced bytes can only
// be retired by the feature replacing/removing their reference in this transaction.
export async function claimWorkspaceObject(client: PoolClient, ownerId: string, id: string) {
  const { rows } = await client.query<Pick<StoredObject, 'sha256' | 'byte_size'>>(
    `UPDATE stored_objects SET bound=true
    WHERE owner_id=$1 AND id=$2 AND category='workspace_file' AND status='committed' AND NOT bound RETURNING sha256,byte_size`,
    [ownerId, id],
  );
  if (!rows[0]) throw notFound();
  return { sha256: rows[0].sha256, byte_size: Number(rows[0].byte_size) };
}

export async function deleteObjectsInTx(
  client: PoolClient,
  ownerId: string,
  ids: string[],
  bound = true,
) {
  if (!ids.length) return;
  const { rows } = await client.query<{ count: number }>(
    `WITH retired AS (
       UPDATE stored_objects SET status='deleted',deleted_at=now()
       WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND status='committed' AND bound=$3 RETURNING byte_size
     ), delta AS (SELECT sum(byte_size) AS bytes,count(*)::int AS count FROM retired)
     UPDATE owner_storage_usage SET committed_bytes=committed_bytes-delta.bytes,object_count=object_count-delta.count,
       updated_at=now() FROM delta WHERE owner_id=$1 AND delta.count>0 RETURNING delta.count`,
    [ownerId, ids, bound],
  );
  if (rows[0]?.count !== ids.length) throw notFound();
}

const reservationPools = new WeakMap<Pool, Pool>();

function reservationPool(pool: Pool) {
  const existing = reservationPools.get(pool);
  if (existing) return existing;
  // Business transactions can occupy every parent connection. Reserve independently
  // with the same startup role/search_path and pg's non-enumerable password.
  if (pool.ending) throw notReady('storage pool closing');
  const reservations = createPool({
    ...pool.options,
    password: pool.options.password,
    connectionTimeoutMillis: pool.options.connectionTimeoutMillis ?? 0,
    max: 2,
  })!;
  reservationPools.set(pool, reservations);
  // Drain business clients first: an in-flight batch may still need another reservation.
  const endParent = pool.end.bind(pool);
  function end(): Promise<void>;
  function end(callback: () => void): void;
  function end(callback?: (error?: unknown) => void) {
    const closed = endParent().then(() => reservations.end());
    if (callback) void closed.then(() => callback(), callback);
    else return closed;
  }
  pool.end = end;
  return reservations;
}

/** Durable reservation first, even if the business transaction or process never finishes. */
export async function reserveStoredBytes(
  pool: Pool,
  client: PoolClient,
  ownerId: string,
  category: StorageCategory,
  bytes: Buffer,
  contentType: string,
  { filename, creditBytes, expectedSha256 }: StoreOptions = {},
) {
  const storage = requiredStorage();
  const sha256 = digest(bytes);
  if (expectedSha256 !== undefined && sha256 !== expectedSha256)
    throw new Error('Invalid frozen document target');
  const byteSize = bytes.length;
  const { id, key } = await withOwnerTransaction(reservationPool(pool), ownerId, (tx) =>
    insertPending(
      tx,
      ownerId,
      { category, filename, content_type: contentType, byte_size: byteSize, sha256 },
      creditBytes,
    ),
  );
  // A known rollback has released the business locks; reuse its connection to
  // retire the reservation. A lost COMMIT or failed cleanup leaves expiry to GC.
  onRollback(client, () =>
    withOwnerTransaction(client, ownerId, async (tx) => {
      const result = await tx.query(
        `UPDATE stored_objects SET status='deleted',deleted_at=now()
         WHERE owner_id=$1 AND id=$2 AND status='pending'`,
        [ownerId, id],
      );
      if (result.rowCount)
        await tx.query(
          `UPDATE owner_storage_usage SET pending_bytes=pending_bytes-$2,updated_at=now()
           WHERE owner_id=$1`,
          [ownerId, byteSize],
        );
    }),
  );
  await storage.put(key, bytes, contentType, sha256);
  return { id, sha256, byteSize };
}

/**
 * Stage a server-side pending object outside any business DB transaction (uses `reservationPool`
 * so S3 uploads never hold business row locks). If `storage.put` fails after reserving quota,
 * immediately retires the pending row and returns `pending_bytes`.
 */
export async function stagePendingBytes(
  pool: Pool,
  ownerId: string,
  category: StorageCategory,
  bytes: Buffer,
  contentType: string,
  { filename, creditBytes, expectedSha256 }: StoreOptions = {},
): Promise<{ id: string; sha256: string; byteSize: number }> {
  const storage = requiredStorage();
  const sha256 = digest(bytes);
  if (expectedSha256 !== undefined && sha256 !== expectedSha256)
    throw new Error('Invalid frozen document target');
  const byteSize = bytes.length;
  const { id, key } = await withOwnerTransaction(reservationPool(pool), ownerId, (tx) =>
    insertPending(
      tx,
      ownerId,
      { category, filename, content_type: contentType, byte_size: byteSize, sha256 },
      creditBytes,
    ),
  );
  try {
    await storage.put(key, bytes, contentType, sha256);
  } catch (error) {
    // Best-effort immediate retirement on upload failure; GC remains the durable fallback.
    await releasePendingObjects(pool, ownerId, [id]).catch(() => undefined);
    throw error;
  }
  return { id, sha256, byteSize };
}

/**
 * Idempotently retire pending objects outside business row locks and refund `pending_bytes`.
 * Locks `stored_objects` rows in sorted UUID order before updating `owner_storage_usage` so
 * concurrent commits/GC cannot deadlock; already-committed objects are never touched.
 */
export async function releasePendingObjects(
  pool: Pool,
  ownerId: string,
  ids: readonly string[],
): Promise<void> {
  const uniqueSorted = [...new Set(ids)].sort();
  if (!uniqueSorted.length) return;
  await withOwnerTransaction(reservationPool(pool), ownerId, async (tx) => {
    await tx.query(
      `SELECT id FROM stored_objects
       WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND status='pending'
       ORDER BY id FOR UPDATE`,
      [ownerId, uniqueSorted],
    );
    const { rows } = await tx.query<{ bytes: string | null }>(
      `WITH retired AS (
         UPDATE stored_objects SET status='deleted',deleted_at=now()
         WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND status='pending'
         RETURNING byte_size
       )
       SELECT sum(byte_size)::text AS bytes FROM retired`,
      [ownerId, uniqueSorted],
    );
    const bytes = rows[0]?.bytes;
    if (bytes && BigInt(bytes) > 0n) {
      await tx.query(
        `UPDATE owner_storage_usage SET pending_bytes=pending_bytes-$2,updated_at=now()
         WHERE owner_id=$1`,
        [ownerId, bytes],
      );
    }
  });
}

async function commitPending(
  client: PoolClient,
  ownerId: string,
  ids: string[],
  bound: boolean,
  etag: string | null,
) {
  if (!ids.length) return;
  // PostgreSQL does not guarantee UPDATE ... WHERE id = ANY(...) lock order;
  // explicitly lock all target rows in deterministic sorted UUID order first.
  const sortedIds = [...new Set(ids)].sort();
  if (sortedIds.length !== ids.length) throw stateConflict('duplicate storage object id');
  await client.query(
    `SELECT id FROM stored_objects
     WHERE owner_id=$1 AND id=ANY($2::uuid[])
     ORDER BY id FOR UPDATE`,
    [ownerId, sortedIds],
  );
  const { rows } = await client.query<{ byte_size: string }>(
    `UPDATE stored_objects SET status='committed',committed_at=now(),bound=$3,etag=$4
     WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND status='pending' AND expires_at>clock_timestamp()
     RETURNING byte_size`,
    [ownerId, sortedIds, bound, etag],
  );
  if (rows.length !== sortedIds.length)
    throw stateConflict(
      bound ? 'internal storage reservation expired' : 'upload expired or already committed',
    );
  // As with upload commit/deletion, lock object rows before the usage aggregate.
  const size = rows.reduce((sum, row) => sum + Number(row.byte_size), 0);
  await client.query(
    `UPDATE owner_storage_usage SET pending_bytes=pending_bytes-$2,committed_bytes=committed_bytes+$2,
     object_count=object_count+$3,updated_at=now() WHERE owner_id=$1`,
    [ownerId, size, sortedIds.length],
  );
}

/** Finalize only inside the transaction that publishes the owning feature reference. */
export function commitStoredBytes(client: PoolClient, ownerId: string, ids: string[]) {
  return commitPending(client, ownerId, ids, true, null);
}

interface StoreOptions {
  filename?: string | undefined;
  creditBytes?: number;
  expectedSha256?: string;
}

export async function storeBytes(
  pool: Pool,
  client: PoolClient,
  ownerId: string,
  category: StorageCategory,
  bytes: Buffer,
  contentType: string,
  options?: StoreOptions,
) {
  const stored = await reserveStoredBytes(
    pool,
    client,
    ownerId,
    category,
    bytes,
    contentType,
    options,
  );
  await commitStoredBytes(client, ownerId, [stored.id]);
  return stored;
}

export async function readObjectBytes(
  client: PoolClient,
  ownerId: string,
  id: string,
  expectedSha256?: string | { version_sha256: string; byte_size: string },
) {
  const object = await findObject(client, ownerId, id);
  // Drafts freeze a digest only; cloud files additionally freeze the length.
  if (typeof expectedSha256 === 'string') {
    if (expectedSha256 !== object.sha256) throw notFound();
    return readStoredBytes(object);
  }
  return readStoredBytes(object, expectedSha256);
}

export async function readStoredBytes(
  object: Pick<StoredObject, 'status' | 'storage_key' | 'sha256' | 'byte_size'>,
  expected?: { version_sha256: string; byte_size: string },
  signal?: AbortSignal,
) {
  if (object.status !== 'committed') throw notFound();
  // Check the caller's frozen version against storage metadata before fetching;
  // the byte digest below then verifies both contracts in one pass.
  if (
    expected &&
    (expected.version_sha256 !== object.sha256 || expected.byte_size !== object.byte_size)
  )
    throw new Error('Stored object version mismatch');
  const bytes = await requiredStorage().get(object.storage_key, signal);
  if (bytes.length !== Number(object.byte_size) || digest(bytes) !== object.sha256)
    throw new Error('Stored object integrity mismatch');
  return bytes;
}

export async function runStorageGcTick(
  pool: Pool,
  storage: ObjectStorage,
  options: { deleteGraceSeconds?: number } = {},
) {
  // Release expired reservations before S3 IO: an outage must not block the
  // owner's next allocation. All workers lock usage rows in the same order.
  await withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{ owner_id: string; bytes: string }>(`
      WITH due AS (
        SELECT id FROM stored_objects WHERE status='pending' AND expires_at<=now()
        ORDER BY expires_at,id LIMIT 50 FOR UPDATE SKIP LOCKED
      ), expired AS (
        UPDATE stored_objects SET status='deleted',deleted_at=now()
        FROM due WHERE stored_objects.id=due.id RETURNING owner_id,byte_size
      )
      SELECT owner_id,sum(byte_size) AS bytes FROM expired GROUP BY owner_id ORDER BY owner_id`);
    for (const row of rows)
      await client.query(
        `UPDATE owner_storage_usage SET pending_bytes=pending_bytes-$2,updated_at=now() WHERE owner_id=$1`,
        [row.owner_id, row.bytes],
      );
  });
  // Only acknowledge successful deletions. An earlier signed PUT can still
  // recreate the same bytes after early deletion, so purge again at expiry.
  const failures = await withSystemTransaction(pool, async (client) => {
    // A path reader may still be fetching the previous version of a file.
    // Keep retired keys briefly without keeping their bytes billable.
    const { rows } = await client.query<{ id: string; storage_key: string }>(
      `SELECT id,storage_key FROM stored_objects WHERE status='deleted'
        AND deleted_at<=now()-$1*interval '1 second'
        AND (purged_at IS NULL OR (purged_at<expires_at AND expires_at<=now()))
      ORDER BY deleted_at,id LIMIT 50 FOR UPDATE SKIP LOCKED`,
      [options.deleteGraceSeconds ?? 60],
    );
    if (!rows.length) return [];
    const results = await runBounded(rows, 4, async (row) => {
      await storage.delete(row.storage_key);
      return row.id;
    });
    const purged = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    if (purged.length)
      await client.query('UPDATE stored_objects SET purged_at=now() WHERE id=ANY($1::uuid[])', [
        purged,
      ]);
    return results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  });
  if (failures.length) throw new AggregateError(failures, 'object storage purge failed');
}
