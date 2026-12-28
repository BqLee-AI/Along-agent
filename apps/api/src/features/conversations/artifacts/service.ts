// Owner-only download & single-chart ephemeral visual inspection loader for `run_artifacts` (#399 Phase 2).
import type { Pool } from 'pg';
import { withOwnerRead } from '../../../db/transaction.js';
import { forbidden, notFound, notReady } from '../../../platform/errors.js';
import { isActiveOwner } from '../../identity/public.js';
import { readStoredBytes, storageEnabled } from '../../storage/public.js';
import { normalizeImageForModel } from '../attachments/image.js';
import { buildAttachmentContentDisposition } from '../attachments/service.js';
import { findRunArtifactWithObject } from './repository.js';

export async function downloadRunArtifact(
  pool: Pool,
  args: { ownerId: string; runId: string; artifactId: string },
): Promise<{
  bytes: Buffer;
  contentType: string;
  contentDisposition: string;
  sha256: string;
}> {
  if (!storageEnabled()) throw notReady('object storage unavailable');
  const row = await withOwnerRead(pool, args.ownerId, async (client) => {
    if (!(await isActiveOwner(client, args.ownerId))) {
      throw forbidden('owner authorization revoked');
    }
    return findRunArtifactWithObject(client, args);
  });
  if (!row) throw notFound('artifact not found');
  const bytes = await readStoredBytes(
    {
      status: row.object_status,
      storage_key: row.storage_key,
      sha256: row.object_sha256,
      byte_size: row.object_byte_size,
    },
    { version_sha256: row.sha256, byte_size: String(row.byte_size) },
  );
  return {
    bytes,
    contentType: row.content_type,
    contentDisposition: buildAttachmentContentDisposition(row.filename),
    sha256: row.sha256,
  };
}

/**
 * Load a single newly generated PNG/JPEG chart artifact strictly into ephemeral memory for
 * one-shot model visual verification. Never persists image base64 to Postgres or snapshots.
 */
export async function loadRunChartImageForInspection(
  pool: Pool,
  args: { ownerId: string; runId: string; artifactId: string },
): Promise<{
  artifactId: string;
  invocationId: string;
  filename: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  data: string;
  byteSize: number;
} | null> {
  if (!storageEnabled()) return null;
  const row = await withOwnerRead(pool, args.ownerId, async (client) => {
    if (!(await isActiveOwner(client, args.ownerId))) return null;
    return findRunArtifactWithObject(client, args);
  });
  if (!row || (row.content_type !== 'image/png' && row.content_type !== 'image/jpeg')) {
    return null;
  }
  const rawBytes = await readStoredBytes(
    {
      status: row.object_status,
      storage_key: row.storage_key,
      sha256: row.object_sha256,
      byte_size: row.object_byte_size,
    },
    { version_sha256: row.sha256, byte_size: String(row.byte_size) },
  );
  const normalized = await normalizeImageForModel(rawBytes, row.content_type);
  return {
    artifactId: row.id,
    invocationId: row.invocation_id,
    filename: row.filename,
    mediaType: normalized.mediaType,
    data: normalized.bytes.toString('base64'),
    byteSize: normalized.bytes.length,
  };
}
