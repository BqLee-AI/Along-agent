import pg from 'pg';
import { DeploymentDatabase } from '../../local/database.mjs';

export async function deployment<T>(
  url: string,
  use: (database: DeploymentDatabase) => Promise<T>,
  migrationsDirectory?: string,
): Promise<T> {
  const database = new DeploymentDatabase({ connectionString: url, migrationsDirectory });
  try {
    await database.connect();
    await database.acquireLease();
    return await use(database);
  } finally {
    await database.close();
  }
}

export async function sql<T>(url: string, use: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    return await use(client);
  } finally {
    await client.end();
  }
}
