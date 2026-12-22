import type {
  WorkspaceGrant,
  WorkspaceOperationError,
  WorkspaceReadResult,
} from '@along/contracts';
import type { PoolClient } from 'pg';
import { UpstreamHttpError } from '../../../platform/errors.js';
import { readObjectBytes, readStoredBytes } from '../../storage/public.js';
import { assertCloudGrant } from './grant.js';
import { directChild, grepLines, WORKSPACE_MAX_RESULT_BYTES } from '../read/result.js';
import {
  canonicalRelativePath,
  strictUtf8,
  utf8Bytes,
  WorkspaceDeniedError,
} from '../registry/path-policy.js';

export interface CloudFileRow {
  relative_path: string;
  object_id: string;
  version_sha256: string;
  byte_size: string;
  revision: number;
}

export const cloudFileColumns = 'relative_path,object_id,version_sha256,byte_size,revision';

type CloudReadRow = CloudFileRow & {
  storage_key: string;
  status: 'pending' | 'committed' | 'deleted';
  sha256: string;
  object_byte_size: string;
};
const cloudReadColumns = `f.relative_path,f.object_id,f.version_sha256,f.byte_size,f.revision,
  o.storage_key,o.status,o.sha256,o.byte_size AS object_byte_size`;

export async function listCloudRows(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  directory = '',
) {
  canonicalRelativePath(directory, true);
  await assertCloudGrant(client, ownerId, grant);
  const { rows } = await client.query<CloudFileRow>(
    `SELECT ${cloudFileColumns} FROM cloud_workspace_files
     WHERE owner_id=$1 AND workspace_id=$2 AND starts_with(relative_path,$3)
     ORDER BY relative_path`,
    [ownerId, grant.workspace_id, directory ? `${directory}/` : ''],
  );
  return rows;
}

export function cloudDirectChildren(paths: Iterable<string>, directory: string) {
  canonicalRelativePath(directory, true);
  const entries = new Map<string, { path: string; kind: 'file' | 'directory' }>();
  for (const relative of paths) {
    const child = directChild(directory, relative);
    if (child) entries.set(child.path, child);
  }
  return [...entries.values()];
}

export async function listCloudFiles(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  directory: string,
) {
  const rows = await listCloudRows(client, ownerId, grant, directory);
  return {
    kind: 'list' as const,
    path: directory,
    visibility: 'authorized_paths_only' as const,
    entries: cloudDirectChildren(
      rows.map((row) => row.relative_path),
      directory,
    ),
    failures: [],
  };
}

export async function findCloudFile(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
) {
  canonicalRelativePath(relative);
  await assertCloudGrant(client, ownerId, grant);
  const { rows } = await client.query<CloudFileRow>(
    `SELECT ${cloudFileColumns} FROM cloud_workspace_files WHERE owner_id=$1 AND workspace_id=$2 AND relative_path=$3`,
    [ownerId, grant.workspace_id, relative],
  );
  return rows[0];
}

export async function verifiedCloudBytes(
  client: PoolClient,
  ownerId: string,
  row: CloudFileRow,
): Promise<Buffer> {
  return readObjectBytes(client, ownerId, row.object_id, row);
}

async function findCloudReadRow(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
) {
  canonicalRelativePath(relative);
  await assertCloudGrant(client, ownerId, grant);
  const { rows } = await client.query<CloudReadRow>(
    `SELECT ${cloudReadColumns} FROM cloud_workspace_files f
     JOIN stored_objects o ON (o.owner_id,o.id)=(f.owner_id,f.object_id)
     WHERE f.owner_id=$1 AND f.workspace_id=$2 AND f.relative_path=$3`,
    [ownerId, grant.workspace_id, relative],
  );
  return rows[0];
}

async function readCloudText(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  row: CloudReadRow,
  signal?: AbortSignal,
  retry = true,
): Promise<WorkspaceReadResult | WorkspaceOperationError> {
  signal?.throwIfAborted();
  const path = row.relative_path;
  // A single snapshot pairs the path/version and object metadata. Only retirement
  // or a missing physical key can indicate a concurrent replacement; integrity
  // mismatches and unrelated storage errors are never masked by a newer version.
  const refresh = async () => {
    if (!retry) return { kind: 'operation_error', path, reason: 'unreadable' } as const;
    const current = await findCloudReadRow(client, ownerId, grant, path);
    return current
      ? readCloudText(client, ownerId, grant, current, signal, false)
      : ({ kind: 'operation_error', path, reason: 'not_found' } as const);
  };
  if (row.status !== 'committed') return refresh();
  if (Number(row.byte_size) > WORKSPACE_MAX_RESULT_BYTES)
    return { kind: 'operation_error', path, reason: 'range_too_large' };
  let bytes: Buffer;
  try {
    bytes = await readStoredBytes(
      {
        status: row.status,
        storage_key: row.storage_key,
        sha256: row.sha256,
        byte_size: row.object_byte_size,
      },
      row,
      signal,
    );
  } catch (error) {
    // Cancellation is not an unreadable file; stop grep before the next GET.
    signal?.throwIfAborted();
    if (error instanceof WorkspaceDeniedError) throw error;
    if (error instanceof UpstreamHttpError && error.status === 404) return refresh();
    return { kind: 'operation_error', path, reason: 'unreadable' };
  }
  try {
    return {
      kind: 'read',
      path,
      version: row.version_sha256,
      byte_length: bytes.length,
      content: strictUtf8(bytes),
    };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { kind: 'operation_error', path, reason: 'invalid_utf8' };
  }
}

export async function readCloudFile(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
  signal?: AbortSignal,
): Promise<WorkspaceReadResult | WorkspaceOperationError> {
  const row = await findCloudReadRow(client, ownerId, grant, relative);
  return row
    ? readCloudText(client, ownerId, grant, row, signal)
    : { kind: 'operation_error', path: relative, reason: 'not_found' };
}

export async function searchCloudFiles(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  directory: string,
  literal: string,
  signal?: AbortSignal,
) {
  utf8Bytes(literal);
  if (!literal) throw new WorkspaceDeniedError();
  canonicalRelativePath(directory, true);
  await assertCloudGrant(client, ownerId, grant);
  const { rows } = await client.query<CloudReadRow>(
    `SELECT ${cloudReadColumns} FROM cloud_workspace_files f
     JOIN stored_objects o ON (o.owner_id,o.id)=(f.owner_id,f.object_id)
     WHERE f.owner_id=$1 AND f.workspace_id=$2 AND (starts_with(f.relative_path,$3) OR f.relative_path=$4)
     ORDER BY f.relative_path`,
    [ownerId, grant.workspace_id, directory ? `${directory}/` : '', directory],
  );
  // A short repeated line can produce far more metadata than the input size.
  // Stop on the first definite overflow; the gateway checks the complete envelope.
  let remaining = WORKSPACE_MAX_RESULT_BYTES;
  const overflow = { kind: 'operation_error', path: directory, reason: 'range_too_large' } as const;
  const matches: { path: string; line: number; text: string; version: string }[] = [];
  const failures: WorkspaceOperationError[] = [];
  for (const row of rows) {
    const result = await readCloudText(client, ownerId, grant, row, signal);
    if (result.kind === 'operation_error') {
      remaining -= Buffer.byteLength(JSON.stringify(result));
      if (remaining < 0) return overflow;
      failures.push(result);
      continue;
    }
    for (const match of grepLines(result, literal)) {
      remaining -= Buffer.byteLength(JSON.stringify(match));
      if (remaining < 0) return overflow;
      matches.push(match);
    }
  }
  return { kind: 'search' as const, path: directory, matches, failures };
}
