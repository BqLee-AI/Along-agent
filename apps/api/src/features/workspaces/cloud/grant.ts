import type { WorkspaceGrant, WorkspaceSummary } from '@along/contracts';
import type { PoolClient } from 'pg';
import { storageEnabled } from '../../storage/public.js';
import { isUuid } from '../../../platform/errors.js';
import {
  getWorkspaceAccountStatus,
  isWorkspaceReadablePath,
  readWorkspaceBoundary,
  resolveWorkspaceGrants,
  validateWorkspaceGrant,
  isWorkspaceOutputDirectory,
  selected,
} from '../registry/service.js';
import { canonicalRelativePath, hashBytes, WorkspaceDeniedError } from '../registry/path-policy.js';

function backend(): string {
  return (
    process.env.WORKSPACE_BACKEND ||
    (!storageEnabled() ||
    process.env.WORKSPACE_REGISTRY_FILE ||
    getWorkspaceAccountStatus().state !== 'unconfigured'
      ? 'host'
      : 'cloud')
  );
}

export function cloudEnabled(): boolean {
  const mode = backend();
  return storageEnabled() && (mode === 'cloud' || mode === 'hybrid');
}

export function hostEnabled(): boolean {
  const mode = backend();
  return mode === 'host' || mode === 'hybrid';
}

// POSIX identities are numeric dev:ino (possibly exact-prefixed). The disjoint
// namespace preserves the existing grant wire format and historic continuations.
export function isCloudGrant(grant: WorkspaceGrant): boolean {
  return grant.root_identity.startsWith('cloud-object:');
}

export function cloudDirectoryIdentity(grant: WorkspaceGrant, directory: string): string {
  canonicalRelativePath(directory, true);
  return `cloud-directory:${hashBytes(Buffer.from(JSON.stringify([grant.registration_digest, directory])))}`;
}

export function cloudGrant(ownerId: string, id: string): WorkspaceGrant {
  const grant: WorkspaceGrant = {
    owner_id: ownerId,
    workspace_id: id,
    root_identity: `cloud-object:${id}`,
    registration_digest: hashBytes(Buffer.from(JSON.stringify(['cloud-object', ownerId, id]))),
  };
  grant.output_directories = [{ path: '', identity: cloudDirectoryIdentity(grant, '') }];
  return grant;
}

function checkCloudIdentity(ownerId: string, grant: WorkspaceGrant) {
  if (!cloudEnabled() || grant.owner_id !== ownerId || !isUuid(grant.workspace_id))
    throw new WorkspaceDeniedError();
  const current = cloudGrant(ownerId, grant.workspace_id);
  if (
    grant.root_identity !== current.root_identity ||
    grant.registration_digest !== current.registration_digest ||
    (grant.output_directories !== undefined &&
      (grant.output_directories.length > 1 ||
        grant.output_directories.some(
          (entry) =>
            entry.path !== '' || entry.identity !== current.output_directories![0]!.identity,
        )))
  )
    throw new WorkspaceDeniedError();
}

async function qualifiedCloudWorkspace(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  lock = false,
): Promise<string> {
  checkCloudIdentity(ownerId, grant);
  const { rows } = await client.query<{ label: string }>(
    `SELECT label FROM cloud_workspaces WHERE owner_id=$1 AND id=$2 AND status='active' ${lock ? 'FOR UPDATE' : ''}`,
    [ownerId, grant.workspace_id],
  );
  if (!rows[0]) throw new WorkspaceDeniedError();
  return rows[0].label;
}

export async function assertCloudGrant(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
): Promise<void> {
  await qualifiedCloudWorkspace(client, ownerId, grant);
}

// Serialize path/virtual-directory decisions with claims, deletes and archival.
// File uniqueness and the version predicate still arbitrate publication.
export async function lockCloudWorkspace(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
): Promise<void> {
  await qualifiedCloudWorkspace(client, ownerId, grant, true);
}

type CloudWorkspace = { id: string; label: string; paths: string[] };
function cloudSummary(row: CloudWorkspace): WorkspaceSummary {
  return {
    workspace_id: row.id,
    label: row.label,
    readable_paths: row.paths,
    writable_paths: row.paths,
    output_directories: [''],
    source: 'cloud',
  };
}

export async function countCloudWorkspaces(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM cloud_workspaces WHERE owner_id=$1 AND status='active'",
    [ownerId],
  );
  return rows[0]!.count;
}

async function cloudWorkspaces(
  client: PoolClient,
  ownerId: string,
  ids?: string[],
): Promise<CloudWorkspace[]> {
  // Host IDs need not be UUIDs. Filter only the cloud side by UUID while still
  // resolving both backends so an exact ID collision cannot be selected.
  const cloudIds = ids?.filter(isUuid);
  if (cloudIds?.length === 0) return [];
  const { rows } = await client.query<CloudWorkspace>(
    `SELECT w.id,w.label,ARRAY(SELECT f.relative_path FROM cloud_workspace_files f
      WHERE f.owner_id=w.owner_id AND f.workspace_id=w.id ORDER BY f.relative_path) AS paths
      FROM cloud_workspaces w WHERE w.owner_id=$1 AND w.status='active'
      ${cloudIds ? 'AND w.id=ANY($2::uuid[])' : ''} ORDER BY w.id`,
    cloudIds ? [ownerId, cloudIds] : [ownerId],
  );
  return rows;
}

export async function resolveAvailableWorkspaceGrants(
  client: PoolClient,
  ownerId: string,
  ids?: string[],
): Promise<{ grants: WorkspaceGrant[]; summaries: WorkspaceSummary[] }> {
  if (ids && (!ids.length || new Set(ids).size !== ids.length)) throw new WorkspaceDeniedError();
  if (!cloudEnabled()) {
    if (hostEnabled()) return resolveWorkspaceGrants(ownerId, ids);
    if (ids) throw new WorkspaceDeniedError();
    return { grants: [], summaries: [] };
  }
  const host = hostEnabled() ? resolveWorkspaceGrants(ownerId) : { grants: [], summaries: [] };
  const cloud = await cloudWorkspaces(client, ownerId, ids);
  const entries = host.grants.map((grant, index) => ({ grant, summary: host.summaries[index]! }));
  for (const row of cloud)
    entries.push({ grant: cloudGrant(ownerId, row.id), summary: cloudSummary(row) });
  const counts = new Map<string, number>();
  for (const { grant } of entries)
    counts.set(grant.workspace_id, (counts.get(grant.workspace_id) ?? 0) + 1);
  // Ambiguous IDs cannot be selected or silently resolved to a different backend.
  const selected = entries.filter(
    ({ grant }) =>
      counts.get(grant.workspace_id) === 1 && (!ids || ids.includes(grant.workspace_id)),
  );
  if (ids && selected.length !== ids.length) throw new WorkspaceDeniedError();
  selected.sort((a, b) =>
    a.grant.workspace_id < b.grant.workspace_id
      ? -1
      : a.grant.workspace_id > b.grant.workspace_id
        ? 1
        : 0,
  );
  return {
    grants: selected.map(({ grant }) => grant),
    summaries: selected.map(({ summary }) => summary),
  };
}

export async function listAvailableWorkspaces(
  client: PoolClient,
  ownerId: string,
): Promise<WorkspaceSummary[]> {
  return (await resolveAvailableWorkspaceGrants(client, ownerId)).summaries;
}

export async function validateCurrentWorkspaceGrant(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
): Promise<WorkspaceSummary> {
  if (!isCloudGrant(grant)) {
    if (!hostEnabled()) throw new WorkspaceDeniedError();
    return validateWorkspaceGrant(ownerId, grant);
  }
  const label = await qualifiedCloudWorkspace(client, ownerId, grant);
  const { rows } = await client.query<{ relative_path: string }>(
    `SELECT relative_path FROM cloud_workspace_files WHERE owner_id=$1 AND workspace_id=$2 ORDER BY relative_path`,
    [ownerId, grant.workspace_id],
  );
  const result = cloudSummary({
    id: grant.workspace_id,
    label,
    paths: rows.map((row) => row.relative_path),
  });
  if (grant.output_directories === undefined) delete result.output_directories;
  else result.output_directories = grant.output_directories.map((entry) => entry.path);
  return result;
}

export async function assertCurrentWorkspaceGrant(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
): Promise<void> {
  if (isCloudGrant(grant)) return assertCloudGrant(client, ownerId, grant);
  if (!hostEnabled()) throw new WorkspaceDeniedError();
  selected(ownerId, grant);
}

/**
 * Revalidate current workspace grant and writable paths.
 * For cloud workspaces, acquires the same lockCloudWorkspace FOR UPDATE lock used by
 * archiveCloudWorkspace and deleteCloudFile BEFORE reading current grant/paths so
 * concurrent archival or deletion serializes cleanly. Host workspaces validate via
 * registry checks only (PG row locks do not serialize external filesystem mutations).
 */
export async function lockCurrentWorkspaceGrant(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
): Promise<WorkspaceSummary> {
  if (isCloudGrant(grant)) {
    await lockCloudWorkspace(client, ownerId, grant);
  }
  return validateCurrentWorkspaceGrant(client, ownerId, grant);
}

export async function resolveCurrentFrozenWorkspaceGrant(
  client: PoolClient,
  ownerId: string,
  grants: WorkspaceGrant[],
  id: string,
): Promise<WorkspaceGrant> {
  const matches = grants.filter((grant) => grant.workspace_id === id);
  if (matches.length !== 1) throw new WorkspaceDeniedError();
  await assertCurrentWorkspaceGrant(client, ownerId, matches[0]!);
  return matches[0]!;
}

export async function currentReadableWorkspaceLabel(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  path: string,
): Promise<string | null> {
  if (!isCloudGrant(grant)) {
    if (!hostEnabled()) throw new WorkspaceDeniedError();
    return isWorkspaceReadablePath(ownerId, grant, path) ? selected(ownerId, grant).label : null;
  }
  canonicalRelativePath(path);
  checkCloudIdentity(ownerId, grant);
  // Check the active grant and the exact path in one snapshot. A missing file
  // does not revoke the workspace, but an archived workspace invalidates the grant.
  const { rows } = await client.query<{ label: string | null }>(
    `SELECT CASE WHEN EXISTS (
       SELECT FROM cloud_workspace_files WHERE owner_id=$1 AND workspace_id=$2 AND relative_path=$3
     ) THEN label END AS label FROM cloud_workspaces WHERE owner_id=$1 AND id=$2 AND status='active'`,
    [ownerId, grant.workspace_id, path],
  );
  if (!rows[0]) throw new WorkspaceDeniedError();
  return rows[0].label;
}

export async function isCurrentWorkspaceWritablePath(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  path: string,
): Promise<boolean> {
  // Cloud files have one shared read/write scope; host registrations can be read-only.
  if (isCloudGrant(grant))
    return (await currentReadableWorkspaceLabel(client, ownerId, grant, path)) !== null;
  if (!hostEnabled()) throw new WorkspaceDeniedError();
  canonicalRelativePath(path);
  return selected(ownerId, grant).writable_paths.includes(path);
}

export async function readCurrentWorkspaceBoundary(client: PoolClient, ownerId: string) {
  const host = hostEnabled()
    ? await readWorkspaceBoundary(ownerId)
    : { available: 0, unverifiable: false };
  if (!cloudEnabled()) return host;
  return {
    available: host.available + (await countCloudWorkspaces(client, ownerId)),
    unverifiable: host.unverifiable,
  };
}

export async function currentCloudOutputIdentity(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
  directory: string,
): Promise<string> {
  await assertCloudGrant(client, ownerId, grant);
  if (!isWorkspaceOutputDirectory(grant, directory)) throw new WorkspaceDeniedError();
  return cloudDirectoryIdentity(grant, directory);
}
