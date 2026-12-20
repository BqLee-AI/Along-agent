import type { WorkspaceGrant } from '@along/contracts';
import type { PoolClient } from 'pg';
import { deleteObjectsInTx } from '../../storage/public.js';
import { lockCloudWorkspace } from './grant.js';

export async function archiveCloudWorkspace(
  client: PoolClient,
  ownerId: string,
  grant: WorkspaceGrant,
) {
  // Every publication or binding takes the same active-workspace lock. Retire
  // references, usage and the workspace together so no stale grant can publish.
  await lockCloudWorkspace(client, ownerId, grant);
  const { rows } = await client.query<{ object_id: string }>(
    `DELETE FROM cloud_workspace_files WHERE owner_id=$1 AND workspace_id=$2 RETURNING object_id`,
    [ownerId, grant.workspace_id],
  );
  await deleteObjectsInTx(
    client,
    ownerId,
    rows.map((row) => row.object_id),
  );
  await client.query(
    `UPDATE cloud_workspaces SET status='archived',updated_at=now() WHERE owner_id=$1 AND id=$2`,
    [ownerId, grant.workspace_id],
  );
}
