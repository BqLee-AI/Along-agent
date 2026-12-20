import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployment, sql } from './fixtures/deployment-database.js';
import { isolatedAtRepoVersion } from './fixtures/history-template.js';
import { copyMigrationsThrough } from './fixtures/migrations.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;

databaseTests('storage schema admission against PG16', () => {
  it('upgrades 0077 without rewriting inline artifact bytes and rejects damaged dual-storage constraints', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'storage-0078-'));
    try {
      await copyMigrationsThrough(directory, '0078');
      await isolatedAtRepoVersion(
        connectionString!,
        '0077',
        async (url) => {
          const owner = randomUUID();
          const artifact = randomUUID();
          const bytes = Buffer.from('legacy artifact');
          const invocationIds = await sql(url, async (client) => {
            const { rows } = await client.query<{ invocation_id: string }>(
              `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
                first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
              SELECT gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),'artifact',
                gen_random_uuid(),'request','browser',repeat('a',64),0,'local','{}'
              FROM generate_series(1,2) RETURNING invocation_id`,
              [owner],
            );
            await client.query(
              'INSERT INTO browser_use_artifacts(file_id,invocation_id,name,content) VALUES($1,$2,$3,$4)',
              [artifact, rows[0]!.invocation_id, 'legacy.txt', bytes],
            );
            return rows.map((row) => row.invocation_id);
          });
          await deployment(
            url,
            async (db) => {
              expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0077' });
              expect((await db.upgrade()).version).toBe('0078');
              expect((await db.initialize()).version).toBe('0078');
            },
            directory,
          );
          await sql(url, async (client) => {
            expect(
              (
                await client.query(
                  'SELECT file_id,name,content,object_id FROM browser_use_artifacts',
                )
              ).rows,
            ).toEqual([{ file_id: artifact, name: 'legacy.txt', content: bytes, object_id: null }]);
            const newFile = randomUUID();
            const invocation = invocationIds[1]!;
            await expect(
              client.query(
                'INSERT INTO browser_use_artifacts(file_id,invocation_id,name) VALUES($1,$2,$3)',
                [newFile, invocation, 'missing.txt'],
              ),
            ).rejects.toMatchObject({
              code: '23514',
              constraint: 'browser_use_artifacts_content_or_object_check',
            });
            const object = randomUUID();
            await client.query(
              `INSERT INTO stored_objects(id,owner_id,category,storage_key,content_type,byte_size,sha256,status,bound)
                VALUES($1,$2,'browser_artifact',$3,'text/plain',1,repeat('a',64),'committed',true)`,
              [object, owner, `owners/${owner}/browser_artifact/${object}`],
            );
            await expect(
              client.query(
                'INSERT INTO browser_use_artifacts(file_id,invocation_id,name,content,object_id) VALUES($1,$2,$3,$4,$5)',
                [newFile, invocation, 'oversized.txt', Buffer.alloc(1048577), object],
              ),
            ).rejects.toMatchObject({
              code: '23514',
              constraint: 'browser_use_artifacts_size_check',
            });
            await client.query(
              'INSERT INTO browser_use_artifacts(file_id,invocation_id,name,object_id) VALUES($1,$2,$3,$4)',
              [newFile, invocation, 'object.txt', object],
            );
            expect(
              (
                await client.query(
                  'SELECT content,object_id FROM browser_use_artifacts WHERE file_id=$1',
                  [newFile],
                )
              ).rows,
            ).toEqual([{ content: null, object_id: object }]);
            await client.query(
              'ALTER TABLE standing_task_drafts DROP CONSTRAINT standing_task_drafts_content_or_object_check',
            );
          });
          await deployment(
            url,
            async (db) =>
              expect(await db.classify()).toMatchObject({
                kind: 'unknown',
                version: '0078',
                reason: 'baseline_additional_constraints_mismatch',
              }),
            directory,
          );
        },
        { databasePrefix: 'storage' },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});
