import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../../db/transaction.js';

/** Do not revive an observed remote denial if the same path is later granted again. */
export async function retireDocumentPermission(
  pool: Pool,
  ownerId: string,
  grantRevision: string,
  rootId: string,
  permissionVersion: string,
) {
  await withOwnerTransaction(pool, ownerId, async (client) => {
    const grant = await client.query(
      `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents' AND revision=$2 FOR UPDATE`,
      [ownerId, grantRevision],
    );
    if (!grant.rowCount) return;
    const retired = await client.query(
      `UPDATE office_learning_evidence SET status='permission_denied',version=NULL,paragraphs=NULL,
         permission_version=gen_random_uuid() WHERE root_id=$1 AND permission_version=$2`,
      [rootId, permissionVersion],
    );
    if (retired.rowCount)
      await client.query(
        `UPDATE office_learning_grants SET source_stamp=gen_random_uuid() WHERE owner_id=$1 AND purpose='documents'`,
        [ownerId],
      );
  });
}

export async function retireCalendarPermission(
  db: Pool | PoolClient,
  ownerId: string,
  grantRevision: string,
) {
  const query = (client: PoolClient) =>
    client.query(
      `UPDATE office_learning_grants SET status='permission_denied',revision=gen_random_uuid(),
       access_ciphertext=NULL,refresh_ciphertext=NULL,access_expires_at=NULL,refresh_expires_at=NULL
     WHERE owner_id=$1 AND purpose='calendar' AND revision=$2`,
      [ownerId, grantRevision],
    );
  await ('release' in db ? query(db) : withOwnerTransaction(db, ownerId, query));
}
