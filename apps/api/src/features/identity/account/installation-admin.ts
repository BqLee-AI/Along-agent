import type { Pool, PoolClient } from 'pg';

const installationAdmin = 'SELECT 1 FROM installation_admin WHERE user_id = $1';

export async function isInstallationAdmin(db: Pool | PoolClient, userId: string): Promise<boolean> {
  const { rowCount } = await db.query(installationAdmin, [userId]);
  return Boolean(rowCount);
}

/** Hold the administrator binding for the caller's transaction. */
export async function lockInstallationAdmin(client: PoolClient, userId: string): Promise<boolean> {
  const { rowCount } = await client.query(`${installationAdmin} FOR SHARE`, [userId]);
  return Boolean(rowCount);
}
