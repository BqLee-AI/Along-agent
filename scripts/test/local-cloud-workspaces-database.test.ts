import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { deployment, sql } from './fixtures/deployment-database.js';
import { isolatedAtRepoVersion } from './fixtures/history-template.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;

databaseTests('cloud workspace schema admission against PG16', () => {
  it('upgrades 0078 and enforces tenant-scoped, normalized, single-use object references', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0078',
      async (url) => {
        // Direct SQL deployments must reject the same gap as the local upgrade inventory.
        const billing = new URL(
          '../../infra/migrations/0080_entitlements_and_billing.sql',
          import.meta.url,
        );
        await sql(url, async (client) => {
          await expect(client.query(await readFile(billing, 'utf8'))).rejects.toThrow(
            '0079 must be applied before 0080',
          );
        });
        const [ownerA, ownerB, workspaceA, workspaceB, objectA, objectB] = [
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
          randomUUID(),
        ] as const;
        const objects = await sql(url, async (client) => {
          for (const [owner, object] of [
            [ownerA, objectA],
            [ownerB, objectB],
          ]) {
            await client.query(
              `INSERT INTO stored_objects(id,owner_id,category,storage_key,content_type,byte_size,sha256,status)
               VALUES($1,$2,'workspace_file',$3,'text/plain',1,repeat('a',64),'committed')`,
              [object, owner, `owners/${owner}/workspace_file/${object}`],
            );
          }
          return (await client.query('SELECT * FROM stored_objects ORDER BY id')).rows;
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0078' });
          expect((await db.upgrade()).version).toBe('0093');
          expect((await db.initialize()).version).toBe('0093');
        });
        await sql(url, async (client) => {
          expect((await client.query('SELECT * FROM stored_objects ORDER BY id')).rows).toEqual(
            objects,
          );
          await client.query(
            "INSERT INTO cloud_workspaces(id,owner_id,label) VALUES($1,$2,'same label'),($3,$4,'same label')",
            [workspaceA, ownerA, workspaceB, ownerB],
          );
          await expect(
            client.query(
              "INSERT INTO cloud_workspaces(id,owner_id,label) VALUES(gen_random_uuid(),$1,'same label')",
              [ownerA],
            ),
          ).rejects.toMatchObject({
            code: '23505',
            constraint: 'cloud_workspaces_active_label_idx',
          });
          const addFile = (workspace: string, owner: string, object: string, path: string) =>
            client.query(
              `INSERT INTO cloud_workspace_files(id,workspace_id,owner_id,relative_path,object_id,version_sha256,byte_size)
             VALUES(gen_random_uuid(),$1,$2,$3,$4,repeat('a',64),1)`,
              [workspace, owner, path, object],
            );
          await expect(addFile(workspaceA, ownerB, objectB, 'file.txt')).rejects.toMatchObject({
            code: '23503',
            constraint: 'cloud_workspace_files_owner_id_workspace_id_fkey',
          });
          await expect(addFile(workspaceA, ownerA, objectB, 'file.txt')).rejects.toMatchObject({
            code: '23503',
            constraint: 'cloud_workspace_files_owner_id_object_id_fkey',
          });
          for (const path of [
            '',
            '/leading',
            'double//slash',
            'trailing/',
            '.',
            'dir/../file',
            'dir/./file',
            'back\\slash',
            'line\nbreak',
          ]) {
            await expect(addFile(workspaceA, ownerA, objectA, path)).rejects.toMatchObject({
              code: '23514',
              constraint: 'cloud_workspace_files_relative_path_check',
            });
          }
          await addFile(workspaceA, ownerA, objectA, 'dir/file..txt');
          await expect(addFile(workspaceA, ownerA, objectA, 'other.txt')).rejects.toMatchObject({
            code: '23505',
            constraint: 'cloud_workspace_files_object_id_key',
          });
          await client.query(
            'ALTER TABLE cloud_workspace_files DROP CONSTRAINT cloud_workspace_files_object_id_key',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0093',
            reason: 'baseline_additional_constraints_mismatch',
          });
        });
      },
      { databasePrefix: 'cloud_workspaces' },
    );
  }, 90_000);
});
