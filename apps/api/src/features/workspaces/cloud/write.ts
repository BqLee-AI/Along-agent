import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { WorkspaceGrant } from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { claimWorkspaceObject, deleteObjectsInTx, storeBytes } from '../../storage/public.js';
import { cloudDirectoryIdentity, lockCloudWorkspace } from './grant.js';
import { isWorkspaceOutputDirectory } from '../registry/service.js';
import { cloudFileColumns, findCloudFile, verifiedCloudBytes, type CloudFileRow } from './files.js';
import {
  canonicalRelativePath,
  canonicalWorkspaceFilename,
  utf8Bytes,
  WorkspaceDeniedError,
} from '../registry/path-policy.js';
import type {
  WorkspaceCreatePublicationResult,
  WorkspaceCreateTarget,
  WorkspacePublicationResult,
  WorkspaceReplaceTarget,
} from '../write/publication.js';
import { notFound, stateConflict } from '../../../platform/errors.js';

async function pathOccupied(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM cloud_workspace_files WHERE owner_id=$1 AND workspace_id=$2
     AND (relative_path=$3 OR starts_with(relative_path,$3||'/') OR starts_with($3,relative_path||'/')) LIMIT 1`,
    [ownerId, grant.workspace_id, relative],
  );
  return Boolean(rowCount);
}

async function insertFile(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
  objectId: string,
  version: string,
  byteSize: number,
) {
  const { rows } = await client.query<CloudFileRow>(
    `INSERT INTO cloud_workspace_files(id,workspace_id,owner_id,relative_path,object_id,version_sha256,byte_size)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id,relative_path) DO NOTHING
     RETURNING ${cloudFileColumns}`,
    [randomUUID(), grant.workspace_id, ownerId, relative, objectId, version, byteSize],
  );
  return rows[0];
}

export async function publishCloudCreate(
  pool: Pool,
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  target: WorkspaceCreateTarget,
  bytes: Buffer,
): Promise<WorkspaceCreatePublicationResult> {
  return withOwnerTransaction(
    client,
    ownerId,
    async (tx): Promise<WorkspaceCreatePublicationResult> => {
      await lockCloudWorkspace(tx, ownerId, grant);
      if (
        !isWorkspaceOutputDirectory(grant, target.output_directory) ||
        cloudDirectoryIdentity(grant, target.output_directory) !== target.directory_identity
      )
        throw new WorkspaceDeniedError();
      if (await pathOccupied(tx, ownerId, grant, target.path))
        return { kind: 'conflict', reason: 'already_exists', zero_write: true };
      const stored = await storeBytes(
        pool,
        tx,
        ownerId,
        'workspace_file',
        bytes,
        'text/plain; charset=utf-8',
        { filename: target.path.split('/').at(-1), expectedSha256: target.new_version },
      );
      const row = await insertFile(
        tx,
        ownerId,
        grant,
        target.path,
        stored.id,
        stored.sha256,
        stored.byteSize,
      );
      if (!row) {
        await deleteObjectsInTx(tx, ownerId, [stored.id]);
        return { kind: 'conflict', reason: 'already_exists', zero_write: true };
      }
      const observed = await verifiedCloudBytes(tx, ownerId, row);
      if (!observed.equals(bytes)) throw new Error('Cloud workspace creation readback uncertain');
      return {
        kind: 'applied',
        version: row.version_sha256,
        byte_length: observed.length,
        file_identity: `cloud-object:${row.object_id}`,
      };
    },
  );
}

export async function publishCloudReplace(
  pool: Pool,
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  target: WorkspaceReplaceTarget,
  bytes: Buffer,
): Promise<WorkspacePublicationResult> {
  canonicalRelativePath(target.path);
  return withOwnerTransaction(client, ownerId, async (tx): Promise<WorkspacePublicationResult> => {
    await lockCloudWorkspace(tx, ownerId, grant);
    const base = await findCloudFile(tx, ownerId, grant, target.path);
    if (!base)
      return { kind: 'conflict', reason: 'not_found', actual_version: null, zero_write: true };
    if (base.version_sha256 !== target.base_version)
      return {
        kind: 'conflict',
        reason: 'version_changed',
        actual_version: base.version_sha256,
        zero_write: true,
      };
    try {
      await verifiedCloudBytes(tx, ownerId, base);
    } catch (error) {
      if (error instanceof WorkspaceDeniedError) throw error;
      return { kind: 'conflict', reason: 'unreadable', actual_version: null, zero_write: true };
    }
    const stored = await storeBytes(
      pool,
      tx,
      ownerId,
      'workspace_file',
      bytes,
      'text/plain; charset=utf-8',
      {
        filename: target.path.split('/').at(-1),
        creditBytes: Number(base.byte_size),
        expectedSha256: target.new_version,
      },
    );
    const { rows } = await tx.query<CloudFileRow>(
      `UPDATE cloud_workspace_files SET object_id=$4,version_sha256=$5,byte_size=$6,revision=revision+1,updated_at=now()
       WHERE workspace_id=$1 AND owner_id=$2 AND relative_path=$3 AND version_sha256=$7 AND object_id=$8
       RETURNING ${cloudFileColumns}`,
      [
        grant.workspace_id,
        ownerId,
        target.path,
        stored.id,
        stored.sha256,
        stored.byteSize,
        target.base_version,
        base.object_id,
      ],
    );
    const row = rows[0];
    if (!row) {
      await deleteObjectsInTx(tx, ownerId, [stored.id]);
      const actual = await findCloudFile(tx, ownerId, grant, target.path);
      return {
        kind: 'conflict',
        reason: !actual
          ? 'not_found'
          : actual.version_sha256 === target.base_version
            ? 'identity_changed'
            : 'version_changed',
        actual_version: actual?.version_sha256 ?? null,
        zero_write: true,
      };
    }
    await deleteObjectsInTx(tx, ownerId, [base.object_id]);
    const observed = await verifiedCloudBytes(tx, ownerId, row);
    if (!observed.equals(bytes)) throw new Error('Cloud workspace replacement readback uncertain');
    return { kind: 'applied', version: row.version_sha256, byte_length: observed.length };
  });
}

export async function registerCloudFile(
  pool: Pool,
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
  input: { content: string } | { object_id: string },
) {
  canonicalRelativePath(relative);
  const filename = canonicalWorkspaceFilename(relative.split('/').at(-1)!);
  await lockCloudWorkspace(client, ownerId, grant);
  if (await pathOccupied(client, ownerId, grant, relative))
    throw stateConflict('Workspace path already exists');
  let row: CloudFileRow | undefined;
  if ('content' in input) {
    const bytes = utf8Bytes(input.content);
    const stored = await storeBytes(
      pool,
      client,
      ownerId,
      'workspace_file',
      bytes,
      'text/plain; charset=utf-8',
      { filename },
    );
    row = await insertFile(
      client,
      ownerId,
      grant,
      relative,
      stored.id,
      stored.sha256,
      stored.byteSize,
    );
  } else {
    const claimed = await claimWorkspaceObject(client, ownerId, input.object_id);
    row = await insertFile(
      client,
      ownerId,
      grant,
      relative,
      input.object_id,
      claimed.sha256,
      claimed.byte_size,
    );
  }
  if (!row) throw stateConflict('Workspace path already exists');
  return row;
}

export async function deleteCloudFile(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  relative: string,
) {
  canonicalRelativePath(relative);
  await lockCloudWorkspace(client, ownerId, grant);
  const { rows } = await client.query<{ object_id: string }>(
    `DELETE FROM cloud_workspace_files WHERE workspace_id=$1 AND owner_id=$2 AND relative_path=$3 RETURNING object_id`,
    [grant.workspace_id, ownerId, relative],
  );
  if (!rows[0]) throw notFound();
  await deleteObjectsInTx(client, ownerId, [rows[0].object_id]);
}
