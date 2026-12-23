import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { readFile, readdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { PNG } from 'pngjs';
import { withOwnerRead, withOwnerTransaction } from '../../src/db/transaction.js';
import {
  downloadRunArtifact,
  insertRunArtifacts,
  listInspectedChartArtifactIds,
  recordChartInspection,
} from '../../src/features/conversations/public.js';
import { updatePersonalBot } from '../../src/features/bots/public.js';
import {
  commitStoredBytes,
  releasePendingObjects,
  runStorageGcTick,
  stagePendingBytes,
} from '../../src/features/storage/public.js';
import { commitUpload, downloadUrl } from '../../src/features/storage/service.js';
import { prepareRunWechatResult } from '../../src/agent/execution/result/wechat-summary.js';
import {
  digestInvocationArgs,
  executeNonTransactionalInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import {
  acquireOwnerSandboxSlot,
  invokeSandboxRun,
  ownerSandboxLockKeys,
} from '../../src/agent/tools/sandbox-run.js';
import { liveBotAllows } from '../../src/agent/tools/invocations/binding.js';
import { createModelHandlers } from '../../src/agent/runtime/model.js';
import { closeSignalHub } from '../../src/db/signal-hub.js';
import type { ObjectStorage } from '../../src/platform/object-storage/index.js';
import { RunOwnership } from '../../src/agent/execution/driver/ownership.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { SANDBOX_MAX_CALLS_PER_RUN } from '@along/contracts';

const connectionString = process.env.DATABASE_URL;
const dbTests = connectionString ? describe : describe.skip;

function makePng(): Buffer {
  const png = new PNG({ width: 8, height: 8 });
  png.data.fill(128);
  return PNG.sync.write(png);
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

class MemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string; sha256: string }>();
  async put(key: string, bytes: Buffer, contentType: string, digest: string): Promise<void> {
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType, sha256: digest });
  }
  async get(key: string): Promise<Buffer<ArrayBuffer>> {
    const found = this.objects.get(key);
    if (!found) throw new Error('object not found');
    return Buffer.from(found.bytes);
  }
  async head(key: string) {
    const found = this.objects.get(key);
    return found ? { byteSize: found.bytes.length, etag: '"etag"', sha256: found.sha256 } : null;
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  presignPut() {
    return { url: 'http://storage.invalid/put', headers: {} };
  }
  presignGet() {
    return 'http://storage.invalid/get';
  }
}

dbTests(
  'code sandbox PG16 integration (0089, RLS, roles, pending storage, live acceptance, WeChat exclusion)',
  () => {
    const admin = new pg.Pool({ connectionString, max: 4 });
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const dbName = `along_sandbox_int_${suffix}`;
    // P0-1: Create disposable login roles inheriting along_app/along_worker; never ALTER shared cluster roles.
    const appRole = `along_app_sb_${suffix}`;
    const workerRole = `along_worker_sb_${suffix}`;
    const appPw = randomBytes(18).toString('hex');
    const workerPw = randomBytes(18).toString('hex');
    let testUrl: string;
    let appUrl: string;
    let workerUrl: string;
    let pool: pg.Pool;
    let appPool: pg.Pool;
    let workerPool: pg.Pool;
    const memStorage = new MemoryStorage();
    const prevEnv: Record<string, string | undefined> = {};

    beforeAll(async () => {
      await admin.query(`CREATE DATABASE "${dbName}"`);
      const url = new URL(connectionString!);
      url.pathname = `/${dbName}`;
      url.search = '';
      testUrl = url.toString();

      const migrator = new pg.Client({ connectionString: testUrl });
      await migrator.connect();
      try {
        const migrationsDir = new URL('../../../../infra/migrations/', import.meta.url);
        const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
        for (const file of files) {
          await migrator.query(await readFile(new URL(file, migrationsDir), 'utf8'));
        }
        const initRoles = await readFile(
          new URL('../../../../infra/db/init-roles.sql', import.meta.url),
          'utf8',
        );
        await migrator.query(initRoles);
        await migrator.query(
          `CREATE ROLE "${appRole}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN PASSWORD '${appPw}' IN ROLE along_app`,
        );
        await migrator.query(
          `CREATE ROLE "${workerRole}" NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN PASSWORD '${workerPw}' IN ROLE along_worker`,
        );
      } finally {
        await migrator.end();
      }

      const app = new URL(testUrl);
      app.username = appRole;
      app.password = appPw;
      appUrl = app.toString();
      const worker = new URL(testUrl);
      worker.username = workerRole;
      worker.password = workerPw;
      workerUrl = worker.toString();

      pool = new pg.Pool({ connectionString: testUrl, max: 8 });
      appPool = new pg.Pool({ connectionString: appUrl, max: 8 });
      workerPool = new pg.Pool({ connectionString: workerUrl, max: 4 });

      for (const key of [
        'OBJECT_STORAGE_ENDPOINT',
        'OBJECT_STORAGE_BUCKET',
        'OBJECT_STORAGE_ACCESS_KEY_ID',
        'OBJECT_STORAGE_SECRET_ACCESS_KEY',
        'OBJECT_STORAGE_FORCE_PATH_STYLE',
        'SANDBOX_RUNNER_SOCKET',
        'SANDBOX_RUNNER_AUTH_SECRET',
      ]) {
        prevEnv[key] = process.env[key];
      }
    }, 60_000);

    afterAll(async () => {
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      await closeSignalHub(appPool);
      await pool?.end();
      await appPool?.end();
      await workerPool?.end();
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS "${appRole}"`);
      await admin.query(`DROP ROLE IF EXISTS "${workerRole}"`);
      await admin.end();
    });

    async function seedRun(ownerId: string) {
      const botId = randomUUID();
      const convId = randomUUID();
      const msgId = randomUUID();
      const runId = randomUUID();
      const attemptId = randomUUID();
      const invId = randomUUID();
      await withOwnerTransaction(pool, ownerId, async (client) => {
        await client.query(
          'INSERT INTO users(id, auth_email) VALUES ($1, $2) ON CONFLICT DO NOTHING',
          [ownerId, `${ownerId}@sandbox.test`],
        );
        await client.query(
          `INSERT INTO identity_account_admissions(user_id, source, admitted_at)
         VALUES ($1,'installation_admin',now()) ON CONFLICT DO NOTHING`,
          [ownerId],
        );
        await client.query(
          'INSERT INTO personal_bots(id, owner_id, config) VALUES ($1,$2,$3::jsonb)',
          [
            botId,
            ownerId,
            JSON.stringify({
              name: 'Sandbox Bot',
              introduction: '',
              role: '',
              instructions: '',
              model_selection: null,
              tool_ids: ['list_tasks', 'sandbox_run'],
              workspace_ids: [],
            }),
          ],
        );
        await client.query('INSERT INTO conversations(id, owner_id, bot_id) VALUES ($1,$2,$3)', [
          convId,
          ownerId,
          botId,
        ]);
        await client.query(
          `INSERT INTO messages(id, owner_id, conversation_id, role, content, request_id)
         VALUES ($1,$2,$3,'user','make a chart',$4)`,
          [msgId, ownerId, convId, randomUUID()],
        );
        await client.query(
          `INSERT INTO agent_runs
           (id, owner_id, conversation_id, input_message_id, agent_revision, mode, execution, status,
            budget_max_iterations, budget_max_tokens, tools_allowlist, frozen_context)
         VALUES ($1,$2,$3,$4,'v1','chat','harness','running',10,10000,$5::jsonb,$6::jsonb)`,
          [
            runId,
            ownerId,
            convId,
            msgId,
            JSON.stringify(['list_tasks', 'sandbox_run']),
            JSON.stringify({
              authorization_revision: 'delegation/1',
              execution_profile: 'compact-memory/1',
              execution_lifecycle: 'server-owned',
              sandboxEnabled: true,
              confirmedTimezone: null,
              anchorReceivedAtUtc: new Date().toISOString(),
              receivedAtUtc: new Date().toISOString(),
              foldChoice: 'none',
              rulesetId: 'test',
              tzdbVersion: '2025a',
              aliasVersion: null,
            }),
          ],
        );
        await client.query(
          `INSERT INTO run_attempts(id, owner_id, run_id, attempt_no, status)
         VALUES ($1,$2,$3,1,'running')`,
          [attemptId, ownerId, runId],
        );
        await client.query(
          `INSERT INTO tool_invocations
           (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
            first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context, state)
         VALUES ($1,$2,$3,$4,'harness/1',$5,$6,'sandbox_run',$7,2,'non_transactional',$8::jsonb,'reserved')`,
          [
            invId,
            ownerId,
            convId,
            runId,
            attemptId,
            randomUUID(),
            digestInvocationArgs({}).argsHash,
            JSON.stringify({
              confirmedTimezone: null,
              anchorReceivedAtUtc: new Date().toISOString(),
              receivedAtUtc: new Date().toISOString(),
              foldChoice: 'none',
              rulesetId: 'test',
              tzdbVersion: '2025a',
              aliasVersion: 'unavailable',
              available: false,
              workspaceGrant: null,
              authorizationRevision: 'delegation/1',
              sandboxMounts: [],
              sandboxInputSources: [],
            }),
          ],
        );
      });
      return { ownerId, botId, convId, msgId, runId, attemptId, invId };
    }

    it('enforces run_artifacts / run_chart_inspections RLS, composite FKs, and real along_app/along_worker privileges', async () => {
      const a = await seedRun(randomUUID());
      const b = await seedRun(randomUUID());
      const objId = randomUUID();
      const chartBytes = makePng();
      const digest = sha256(chartBytes);

      let artifactId = '';
      await withOwnerTransaction(appPool, a.ownerId, async (client) => {
        await client.query(
          `INSERT INTO stored_objects
           (id, owner_id, category, storage_key, original_filename, content_type, byte_size, sha256, status, bound)
         VALUES ($1,$2,'sandbox_artifact',$3,'chart.png','image/png',$4,$5,'committed',true)`,
          [
            objId,
            a.ownerId,
            `owners/${a.ownerId}/sandbox_artifact/${objId}`,
            chartBytes.length,
            digest,
          ],
        );
        const inserted = await insertRunArtifacts(client, {
          ownerId: a.ownerId,
          conversationId: a.convId,
          runId: a.runId,
          invocationId: a.invId,
          artifacts: [
            {
              objectId: objId,
              filename: 'chart.png',
              contentType: 'image/png',
              byteSize: chartBytes.length,
              sha256: digest,
              kind: 'image',
            },
          ],
        });
        artifactId = inserted[0]!.id;
        await recordChartInspection(client, {
          ownerId: a.ownerId,
          runId: a.runId,
          artifactId,
          invocationId: a.invId,
        });
        const seen = await listInspectedChartArtifactIds(client, a.ownerId, a.runId);
        expect(seen.has(artifactId)).toBe(true);
      });

      // Cross-owner RLS isolation on along_app
      const bRows = await withOwnerRead(
        appPool,
        b.ownerId,
        async (client) =>
          (await client.query('SELECT id FROM run_artifacts WHERE id=$1', [artifactId])).rows,
      );
      expect(bRows).toEqual([]);

      // P2-2: Composite FK precise red tests using a real valid stored_objects.id,
      // mutating ONE FK dimension at a time and asserting SQLSTATE 23503 + exact constraint name.
      const extraObjId = randomUUID();
      await withOwnerTransaction(appPool, a.ownerId, async (client) => {
        await client.query(
          `INSERT INTO stored_objects
           (id, owner_id, category, storage_key, original_filename, content_type, byte_size, sha256, status, bound)
         VALUES ($1,$2,'sandbox_artifact',$3,'extra.png','image/png',$4,$5,'committed',true)`,
          [
            extraObjId,
            a.ownerId,
            `owners/${a.ownerId}/sandbox_artifact/${extraObjId}`,
            chartBytes.length,
            digest,
          ],
        );
      });
      const fkCases: Array<{
        label: string;
        ownerId: string;
        convId: string;
        runId: string;
        invId: string;
        objectId: string;
        constraintMatch: RegExp;
      }> = [
        {
          label: 'wrong run_id',
          ownerId: a.ownerId,
          convId: a.convId,
          runId: b.runId,
          invId: a.invId,
          objectId: extraObjId,
          constraintMatch: /^run_artifacts_run_id_owner_id_conversation_id_fkey$/,
        },
        {
          label: 'wrong invocation_id',
          ownerId: a.ownerId,
          convId: a.convId,
          runId: a.runId,
          invId: b.invId,
          objectId: extraObjId,
          constraintMatch: /^run_artifacts_owner_id_conversation_id_run_id_inv/,
        },
        {
          label: 'cross owner_id',
          ownerId: b.ownerId,
          convId: b.convId,
          runId: b.runId,
          invId: b.invId,
          objectId: extraObjId,
          constraintMatch: /^run_artifacts_owner_id_object_id_fkey$/,
        },
      ];
      for (const tc of fkCases) {
        let caught: { code?: string; constraint?: string } | undefined;
        try {
          await withOwnerTransaction(appPool, tc.ownerId, async (client) => {
            await client.query(
              `INSERT INTO run_artifacts
               (id, owner_id, conversation_id, run_id, invocation_id, object_id,
                filename, content_type, byte_size, sha256, kind)
             VALUES ($1,$2,$3,$4,$5,$6,'x.png','image/png',$7,$8,'image')`,
              [
                randomUUID(),
                tc.ownerId,
                tc.convId,
                tc.runId,
                tc.invId,
                tc.objectId,
                chartBytes.length,
                digest,
              ],
            );
          });
        } catch (err) {
          caught = err as { code?: string; constraint?: string };
        }
        expect(caught?.code, tc.label).toBe('23503');
        expect(caught?.constraint, tc.label).toMatch(tc.constraintMatch);
      }

      // along_app cannot UPDATE or DELETE run_artifacts
      await expect(
        withOwnerTransaction(appPool, a.ownerId, (client) =>
          client.query("UPDATE run_artifacts SET filename='hack.png' WHERE id=$1", [artifactId]),
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        withOwnerTransaction(appPool, a.ownerId, (client) =>
          client.query('DELETE FROM run_artifacts WHERE id=$1', [artifactId]),
        ),
      ).rejects.toThrow(/permission denied/i);

      // along_worker can SELECT but cannot INSERT run_artifacts
      const workerSeen = await withOwnerRead(
        workerPool,
        a.ownerId,
        async (client) =>
          (await client.query('SELECT id FROM run_artifacts WHERE id=$1', [artifactId])).rows,
      );
      expect(workerSeen).toHaveLength(1);
      await expect(
        withOwnerTransaction(workerPool, a.ownerId, (client) =>
          client.query(
            `INSERT INTO run_artifacts
             (id, owner_id, conversation_id, run_id, invocation_id, object_id,
              filename, content_type, byte_size, sha256, kind)
           VALUES ($1,$2,$3,$4,$5,$6,'w.png','image/png',10,$7,'image')`,
            [randomUUID(), a.ownerId, a.convId, a.runId, a.invId, randomUUID(), digest],
          ),
        ),
      ).rejects.toThrow(/permission denied/i);
    });

    it('excludes sandbox_run, run_artifacts, and message_attachments from WeChat terminal summary (with positive control)', async () => {
      const seedDoneRun = async () => {
        const s = await seedRun(randomUUID());
        await withOwnerTransaction(appPool, s.ownerId, async (client) => {
          await client.query(
            `UPDATE agent_runs SET status='done', goal_result=$2::jsonb WHERE id=$1`,
            [
              s.runId,
              JSON.stringify({
                status: 'completed',
                answer: '任务已完成，共整理 3 条结果。',
                outcomes: [
                  {
                    description: '已核对并汇总结果',
                    status: 'achieved',
                    receipt_refs: [],
                  },
                ],
                clarification: null,
              }),
            ],
          );
        });
        return s;
      };

      // P2-1: True positive control — clean done Run MUST produce a non-null summary.
      const clean = await seedDoneRun();
      const positive = await withOwnerRead(appPool, clean.ownerId, (client) =>
        prepareRunWechatResult(
          client,
          { ownerId: clean.ownerId, conversationId: clean.convId, runId: clean.runId },
          'Sandbox Bot',
        ),
      );
      expect(positive).not.toBeNull();
      expect(positive).toContain('任务已完成');

      // Negative control 1: completed artifact-less failed sandbox_run call.
      const withFailedSandbox = await seedDoneRun();
      await withOwnerTransaction(appPool, withFailedSandbox.ownerId, async (client) => {
        await client.query(`UPDATE tool_invocations SET state='unknown' WHERE invocation_id=$1`, [
          withFailedSandbox.invId,
        ]);
        await client.query(
          `UPDATE tool_invocations
           SET state='completed', outcome_kind='failed', result_version=1,
               accepted_result=$2::jsonb, accepted_attempt_id=$3,
               accepted_request_id=$4, accepted_at=now()
         WHERE invocation_id=$1`,
          [
            withFailedSandbox.invId,
            JSON.stringify({
              status: 'failed',
              error: { code: 'SANDBOX_RUNTIME_ERROR', message: 'boom' },
            }),
            withFailedSandbox.attemptId,
            randomUUID(),
          ],
        );
      });
      expect(
        await withOwnerRead(appPool, withFailedSandbox.ownerId, (client) =>
          prepareRunWechatResult(
            client,
            {
              ownerId: withFailedSandbox.ownerId,
              conversationId: withFailedSandbox.convId,
              runId: withFailedSandbox.runId,
            },
            'Sandbox Bot',
          ),
        ),
      ).toBeNull();

      // Negative control 2: run_artifacts row alone (without changing tool_invocations state).
      const withArtifact = await seedDoneRun();
      const artObjId = randomUUID();
      const pngBytes = makePng();
      const pngDigest = sha256(pngBytes);
      await withOwnerTransaction(appPool, withArtifact.ownerId, async (client) => {
        await client.query(
          `INSERT INTO stored_objects
           (id, owner_id, category, storage_key, original_filename, content_type, byte_size, sha256, status, bound)
         VALUES ($1,$2,'sandbox_artifact',$3,'a.png','image/png',$4,$5,'committed',true)`,
          [
            artObjId,
            withArtifact.ownerId,
            `owners/${withArtifact.ownerId}/sandbox_artifact/${artObjId}`,
            pngBytes.length,
            pngDigest,
          ],
        );
        await insertRunArtifacts(client, {
          ownerId: withArtifact.ownerId,
          conversationId: withArtifact.convId,
          runId: withArtifact.runId,
          invocationId: withArtifact.invId,
          artifacts: [
            {
              objectId: artObjId,
              filename: 'a.png',
              contentType: 'image/png',
              byteSize: pngBytes.length,
              sha256: pngDigest,
              kind: 'image',
            },
          ],
        });
      });
      expect(
        await withOwnerRead(appPool, withArtifact.ownerId, (client) =>
          prepareRunWechatResult(
            client,
            {
              ownerId: withArtifact.ownerId,
              conversationId: withArtifact.convId,
              runId: withArtifact.runId,
            },
            'Sandbox Bot',
          ),
        ),
      ).toBeNull();

      // Negative control 3: message_attachments on input message.
      const withAttachment = await seedDoneRun();
      const attObjId = randomUUID();
      await withOwnerTransaction(appPool, withAttachment.ownerId, async (client) => {
        await client.query(
          `INSERT INTO stored_objects
           (id, owner_id, category, storage_key, original_filename, content_type, byte_size, sha256, status, bound)
         VALUES ($1,$2,'attachment',$3,'in.pdf','application/pdf',16,$4,'committed',true)`,
          [
            attObjId,
            withAttachment.ownerId,
            `owners/${withAttachment.ownerId}/attachment/${attObjId}`,
            pngDigest,
          ],
        );
        await client.query(
          `INSERT INTO message_attachments
           (id, owner_id, conversation_id, message_id, object_id, position, filename, content_type, byte_size, sha256, kind, parse_status, extracted_meta)
         VALUES ($1,$2,$3,$4,$5,0,'in.pdf','application/pdf',16,$6,'pdf','ready','{}'::jsonb)`,
          [
            randomUUID(),
            withAttachment.ownerId,
            withAttachment.convId,
            withAttachment.msgId,
            attObjId,
            pngDigest,
          ],
        );
      });
      expect(
        await withOwnerRead(appPool, withAttachment.ownerId, (client) =>
          prepareRunWechatResult(
            client,
            {
              ownerId: withAttachment.ownerId,
              conversationId: withAttachment.convId,
              runId: withAttachment.runId,
            },
            'Sandbox Bot',
          ),
        ),
      ).toBeNull();
    });

    it('stages, batch-commits in sorted lock order, idempotently releases pending, GCs expired, and blocks client commit/downloadUrl', async () => {
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const key = new URL(req.url).pathname.replace(/^\/bucket\//, '');
          if (req.method === 'PUT') {
            const bytes = Buffer.from(await req.arrayBuffer());
            await memStorage.put(
              key,
              bytes,
              req.headers.get('content-type') || 'application/octet-stream',
              sha256(bytes),
            );
            return new Response(null, { status: 200, headers: { etag: '"e1"' } });
          }
          if (req.method === 'HEAD') {
            const meta = await memStorage.head(key);
            if (!meta) return new Response(null, { status: 404 });
            return new Response(null, {
              status: 200,
              headers: { 'content-length': String(meta.byteSize), etag: meta.etag! },
            });
          }
          if (req.method === 'DELETE') {
            await memStorage.delete(key);
            return new Response(null, { status: 204 });
          }
          return new Response(null, { status: 404 });
        },
      });
      process.env.OBJECT_STORAGE_ENDPOINT = `http://127.0.0.1:${server.port}`;
      process.env.OBJECT_STORAGE_BUCKET = 'bucket';
      process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'test';
      process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'secret-test-key';
      process.env.OBJECT_STORAGE_FORCE_PATH_STYLE = 'true';

      try {
        const ownerId = randomUUID();
        await withOwnerTransaction(pool, ownerId, (c) =>
          c.query('INSERT INTO users(id, auth_email) VALUES ($1,$2)', [
            ownerId,
            `${ownerId}@st.test`,
          ]),
        );

        // 1. Stage 2 pending sandbox_artifact objects; commitUpload & downloadUrl must both refuse.
        const p1 = await stagePendingBytes(
          appPool,
          ownerId,
          'sandbox_artifact',
          Buffer.from('one'),
          'text/plain',
          { filename: 'one.txt' },
        );
        const p2 = await stagePendingBytes(
          appPool,
          ownerId,
          'sandbox_artifact',
          Buffer.from('two2'),
          'text/plain',
          { filename: 'two.txt' },
        );
        await expect(commitUpload(appPool, ownerId, p1.id)).rejects.toThrow();

        // 2. Single sorted batch commitStoredBytes moves both to committed/bound=true.
        await withOwnerTransaction(appPool, ownerId, (tx) =>
          commitStoredBytes(tx, ownerId, [p2.id, p1.id]),
        );
        await expect(downloadUrl(appPool, ownerId, p1.id)).rejects.toThrow();

        // 3. Releasing already-committed objects is a safe no-op (zero refund, status stays committed).
        await releasePendingObjects(appPool, ownerId, [p1.id, p2.id]);
        const usageAfter = await withOwnerRead(
          appPool,
          ownerId,
          async (tx) =>
            (
              await tx.query(
                'SELECT committed_bytes, pending_bytes, object_count FROM owner_storage_usage WHERE owner_id=$1',
                [ownerId],
              )
            ).rows[0],
        );
        expect(Number(usageAfter.committed_bytes)).toBe(7);
        expect(Number(usageAfter.pending_bytes)).toBe(0);
        expect(usageAfter.object_count).toBe(2);

        // 4. Explicit pending release refunds pending_bytes exactly once.
        const p3 = await stagePendingBytes(
          appPool,
          ownerId,
          'sandbox_artifact',
          Buffer.from('12345'),
          'text/plain',
          { filename: 'three.txt' },
        );
        await releasePendingObjects(appPool, ownerId, [p3.id]);
        await releasePendingObjects(appPool, ownerId, [p3.id]);
        const usageReleased = await withOwnerRead(
          appPool,
          ownerId,
          async (tx) =>
            (
              await tx.query('SELECT pending_bytes FROM owner_storage_usage WHERE owner_id=$1', [
                ownerId,
              ])
            ).rows[0],
        );
        expect(Number(usageReleased.pending_bytes)).toBe(0);

        // 5. Expired pending object is reclaimed by runStorageGcTick.
        const p4 = await stagePendingBytes(
          appPool,
          ownerId,
          'sandbox_artifact',
          Buffer.from('abcdef'),
          'text/plain',
          { filename: 'four.txt' },
        );
        await withOwnerTransaction(pool, ownerId, (tx) =>
          tx.query("UPDATE stored_objects SET expires_at=now()-interval '1 minute' WHERE id=$1", [
            p4.id,
          ]),
        );
        await runStorageGcTick(pool, memStorage, { deleteGraceSeconds: 0 });
        const usageGc = await withOwnerRead(
          appPool,
          ownerId,
          async (tx) =>
            (
              await tx.query('SELECT pending_bytes FROM owner_storage_usage WHERE owner_id=$1', [
                ownerId,
              ])
            ).rows[0],
        );
        expect(Number(usageGc.pending_bytes)).toBe(0);
      } finally {
        server.stop(true);
      }
    });

    it('rejects concurrent same-owner sandbox advisory lock without NUL bytes and supports live-authority acceptance excluding only self unknown', async () => {
      const s = await seedRun(randomUUID());
      const keys = ownerSandboxLockKeys(s.ownerId);
      const holder = await pool.connect();
      const contender = await pool.connect();
      try {
        expect(
          (await holder.query('SELECT pg_try_advisory_lock($1::int,$2::int) AS ok', [...keys]))
            .rows[0].ok,
        ).toBe(true);
        expect(
          (await contender.query('SELECT pg_try_advisory_lock($1::int,$2::int) AS ok', [...keys]))
            .rows[0].ok,
        ).toBe(false);
        expect(
          (await holder.query('SELECT pg_advisory_unlock($1::int,$2::int) AS ok', [...keys]))
            .rows[0].ok,
        ).toBe(true);
      } finally {
        holder.release();
        contender.release();
      }

      const ownership = await RunOwnership.tryAcquire(appPool, s.runId, s.ownerId);
      expect(ownership).not.toBeNull();
      try {
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [
            s.attemptId,
            ownership!.token,
          ]),
        );
        let executed = false;
        let cleaned = false;
        const outcome = await executeNonTransactionalInvocation(
          appPool,
          {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            ownership: ownership!,
            requestId: randomUUID(),
            allowlist: ['list_tasks', 'sandbox_run'],
            authorizationRevision: 'delegation/1',
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: {
              available: false,
              ruleset_id: 'test',
              tzdb_version: '2025a',
              missing: [],
            },
          },
          { invocationId: s.invId, toolId: 'sandbox_run', args: {} },
          {
            acceptanceMode: 'require_live_authority',
            execute: async (binding) => {
              executed = true;
              // Simulate cancellation committing BEFORE acceptance transaction starts.
              await withOwnerTransaction(pool, s.ownerId, (tx) =>
                tx.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [s.runId]),
              );
              return {
                ...binding,
                evidenceRef: 'sandbox:test:ok',
                result: {
                  status: 'ok',
                  result: {
                    kind: 'sandbox_run',
                    runtime: 'node',
                    status: 'ok',
                    exit_code: 0,
                    duration_ms: 10,
                    stdout: 'hi',
                    stderr: '',
                    stdout_truncated: false,
                    stderr_truncated: false,
                    artifacts: [],
                    untrusted_source: 'sandbox_output',
                  },
                },
              };
            },
            prepareAccept: async () => ({
              finalize: async () => {
                throw new Error('must never finalize after cancellation');
              },
              cleanup: async () => {
                cleaned = true;
              },
            }),
          },
        );
        expect(outcome.status).toBe('denied');
        expect(executed).toBe(true);
        expect(cleaned).toBe(true);
      } finally {
        await ownership!.close();
      }
    });

    function startS3Stub() {
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const key = new URL(req.url).pathname.replace(/^\/bucket\//, '');
          if (req.method === 'PUT') {
            const bytes = Buffer.from(await req.arrayBuffer());
            await memStorage.put(
              key,
              bytes,
              req.headers.get('content-type') || 'application/octet-stream',
              sha256(bytes),
            );
            return new Response(null, { status: 200, headers: { etag: '"e1"' } });
          }
          if (req.method === 'GET') {
            const found = memStorage.objects.get(key);
            if (!found) return new Response(null, { status: 404 });
            return new Response(found.bytes, {
              status: 200,
              headers: {
                'content-type': found.contentType,
                'content-length': String(found.bytes.length),
              },
            });
          }
          if (req.method === 'HEAD') {
            const meta = await memStorage.head(key);
            if (!meta) return new Response(null, { status: 404 });
            return new Response(null, {
              status: 200,
              headers: { 'content-length': String(meta.byteSize), etag: meta.etag! },
            });
          }
          if (req.method === 'DELETE') {
            await memStorage.delete(key);
            return new Response(null, { status: 204 });
          }
          return new Response(null, { status: 404 });
        },
      });
      process.env.OBJECT_STORAGE_ENDPOINT = `http://127.0.0.1:${server.port}`;
      process.env.OBJECT_STORAGE_BUCKET = 'bucket';
      process.env.OBJECT_STORAGE_ACCESS_KEY_ID = 'test';
      process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = 'secret-test-key';
      process.env.OBJECT_STORAGE_FORCE_PATH_STYLE = 'true';
      return server;
    }

    async function startRunnerStub(
      handler: (
        pathName: string,
        body: Record<string, unknown>,
      ) => Promise<{ status: number; json: Record<string, unknown> }>,
    ) {
      const socketPath = path.join(os.tmpdir(), `along-sb-${randomUUID().slice(0, 8)}.sock`);
      const secret = 'test-runner-secret-0123456789abcdef0123456789';
      await unlink(socketPath).catch(() => undefined);
      const server = createHttpServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          void handler(req.url ?? '', parsed).then(
            (out) => {
              const payload = Buffer.from(JSON.stringify(out.json));
              res.writeHead(out.status, {
                'content-type': 'application/json',
                'content-length': payload.length,
                connection: 'close',
              });
              res.end(payload);
            },
            () => {
              res.writeHead(500, { connection: 'close' });
              res.end();
            },
          );
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });
      process.env.SANDBOX_RUNNER_SOCKET = socketPath;
      process.env.SANDBOX_RUNNER_AUTH_SECRET = secret;
      return {
        socketPath,
        close: async () => {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
          });
          await unlink(socketPath).catch(() => undefined);
        },
      };
    }

    it('P1-8 #1: queues/cancels/times out real acquireOwnerSandboxSlot keeping reserved with zero dispatch audit', async () => {
      const s = await seedRun(randomUUID());
      const holder = await acquireOwnerSandboxSlot(
        appPool,
        s.ownerId,
        new AbortController().signal,
      );
      try {
        const abortCtrl = new AbortController();
        const cancelTimer = setTimeout(() => abortCtrl.abort(new Error('cancelled')), 80);
        await expect(
          acquireOwnerSandboxSlot(appPool, s.ownerId, abortCtrl.signal, 2_000),
        ).rejects.toThrow();
        clearTimeout(cancelTimer);

        await expect(
          acquireOwnerSandboxSlot(appPool, s.ownerId, new AbortController().signal, 200),
        ).rejects.toMatchObject({ code: 429, errorCode: 'BUDGET' });

        // Queue succeeds once holder releases.
        const releaseTimer = setTimeout(() => void holder.release(), 80);
        const queued = await acquireOwnerSandboxSlot(
          appPool,
          s.ownerId,
          new AbortController().signal,
          2_000,
        );
        clearTimeout(releaseTimer);
        await queued.release();
      } finally {
        await holder.release();
      }

      const row = (
        await withOwnerRead(appPool, s.ownerId, (c) =>
          c.query('SELECT state FROM tool_invocations WHERE invocation_id=$1', [s.invId]),
        )
      ).rows[0];
      expect(row.state).toBe('reserved');
      const audits = (
        await withOwnerRead(appPool, s.ownerId, (c) =>
          c.query("SELECT 1 FROM tool_calls WHERE invocation_id=$1 AND record_kind='dispatch'", [
            s.invId,
          ]),
        )
      ).rows;
      expect(audits).toHaveLength(0);

      // Also verify real invokeSandboxRun path keeps reserved with 0 dispatch audits when slot wait is cancelled.
      const s3 = startS3Stub();
      const runner = await startRunnerStub(async () => ({
        status: 200,
        json: { status: 'ok' },
      }));
      const hold2 = await acquireOwnerSandboxSlot(appPool, s.ownerId, new AbortController().signal);
      const own = await RunOwnership.tryAcquire(appPool, s.runId, s.ownerId);
      try {
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [s.attemptId, own!.token]),
        );
        const abort2 = new AbortController();
        const t2 = setTimeout(() => abort2.abort(new Error('slot cancelled')), 100);
        await expect(
          invokeSandboxRun(
            appPool,
            {
              ownerId: s.ownerId,
              conversationId: s.convId,
              runId: s.runId,
              attemptId: s.attemptId,
              ownership: own!,
              signal: abort2.signal,
              requestId: randomUUID(),
              allowlist: ['list_tasks', 'sandbox_run'],
              authorizationRevision: 'delegation/1',
              confirmedTimezone: null,
              anchorReceivedAtUtc: new Date().toISOString(),
              receivedAtUtc: new Date().toISOString(),
              foldChoice: 'none',
              timeContext: {
                available: false,
                ruleset_id: 't',
                tzdb_version: '2025a',
                missing: [],
              },
            },
            { invocationId: s.invId, toolId: 'sandbox_run', args: { runtime: 'node', code: '1' } },
          ),
        ).rejects.toThrow();
        clearTimeout(t2);
        const row2 = (
          await withOwnerRead(appPool, s.ownerId, (c) =>
            c.query('SELECT state FROM tool_invocations WHERE invocation_id=$1', [s.invId]),
          )
        ).rows[0];
        expect(row2.state).toBe('reserved');
        const audits2 = (
          await withOwnerRead(appPool, s.ownerId, (c) =>
            c.query("SELECT 1 FROM tool_calls WHERE invocation_id=$1 AND record_kind='dispatch'", [
              s.invId,
            ]),
          )
        ).rows;
        expect(audits2).toHaveLength(0);
      } finally {
        await own!.close();
        await hold2.release();
        await runner.close();
        s3.stop(true);
      }
    });

    it('P1-8 #4 + P1-5: runs real invokeSandboxRun end-to-end with artifact commit/download and maps 503 busy to failed', async () => {
      const s3 = startS3Stub();
      const pngBytes = makePng();
      const pngSha = sha256(pngBytes);
      let mode: 'ok' | 'busy' = 'ok';
      const runner = await startRunnerStub(async (urlPath, body) => {
        if (urlPath.endsWith('/kill')) return { status: 200, json: { status: 'acknowledged' } };
        if (mode === 'busy') return { status: 503, json: { error: 'busy' } };
        return {
          status: 200,
          json: {
            job_id: body.job_id,
            status: 'ok',
            exit_code: 0,
            stdout: 'chart created',
            stderr: '',
            stdout_truncated: false,
            stderr_truncated: false,
            duration_ms: 15,
            artifacts: [
              {
                name: 'chart.png',
                byte_size: pngBytes.length,
                sha256: pngSha,
                bytes_base64: pngBytes.toString('base64'),
              },
            ],
            rejected_outputs: [],
          },
        };
      });

      const s = await seedRun(randomUUID());
      const ownership = await RunOwnership.tryAcquire(appPool, s.runId, s.ownerId);
      expect(ownership).not.toBeNull();
      try {
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [
            s.attemptId,
            ownership!.token,
          ]),
        );
        const toolArgs = { runtime: 'python', code: 'print(1)' };
        const toolDigest = digestInvocationArgs(toolArgs);
        const endToEndInv = randomUUID();
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query(
            `INSERT INTO tool_invocations
             (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
              first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context, state)
           VALUES ($1,$2,$3,$4,'harness/e2e',$5,$6,'sandbox_run',$7,$8,'non_transactional',$9::jsonb,'reserved')`,
            [
              endToEndInv,
              s.ownerId,
              s.convId,
              s.runId,
              s.attemptId,
              randomUUID(),
              toolDigest.argsHash,
              toolDigest.argsBytes,
              JSON.stringify({
                confirmedTimezone: null,
                anchorReceivedAtUtc: new Date().toISOString(),
                receivedAtUtc: new Date().toISOString(),
                foldChoice: 'none',
                rulesetId: 'test',
                tzdbVersion: '2025a',
                aliasVersion: 'unavailable',
                available: false,
                workspaceGrant: null,
                authorizationRevision: 'delegation/1',
                sandboxMounts: [],
                sandboxInputSources: [],
              }),
            ],
          ),
        );
        const outcome = await invokeSandboxRun(
          appPool,
          {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            ownership: ownership!,
            requestId: randomUUID(),
            allowlist: ['list_tasks', 'sandbox_run'],
            authorizationRevision: 'delegation/1',
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: {
              available: false,
              ruleset_id: 'test',
              tzdb_version: '2025a',
              missing: [],
            },
          },
          { invocationId: endToEndInv, toolId: 'sandbox_run', args: toolArgs },
        );
        expect(outcome.status).toBe('ok');
        if (outcome.status !== 'ok' || outcome.result.kind !== 'sandbox_run') {
          throw new Error('expected ok sandbox_run result');
        }
        expect(outcome.result.artifacts).toHaveLength(1);
        const artifactId = outcome.result.artifacts[0]!.artifact_id;
        const downloaded = await downloadRunArtifact(appPool, {
          ownerId: s.ownerId,
          runId: s.runId,
          artifactId,
        });
        expect(downloaded.bytes.equals(pngBytes)).toBe(true);
        await expect(
          downloadRunArtifact(appPool, {
            ownerId: randomUUID(),
            runId: s.runId,
            artifactId,
          }),
        ).rejects.toMatchObject({ code: 403 });

        // P1-5: Runner 503 busy (job never started) records typed SANDBOX_UNAVAILABLE failure, not unknown.
        mode = 'busy';
        const busyInv = randomUUID();
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query(
            `INSERT INTO tool_invocations
             (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
              first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context, state)
           VALUES ($1,$2,$3,$4,'harness/2',$5,$6,'sandbox_run',$7,$8,'non_transactional',$9::jsonb,'reserved')`,
            [
              busyInv,
              s.ownerId,
              s.convId,
              s.runId,
              s.attemptId,
              randomUUID(),
              toolDigest.argsHash,
              toolDigest.argsBytes,
              JSON.stringify({
                confirmedTimezone: null,
                anchorReceivedAtUtc: new Date().toISOString(),
                receivedAtUtc: new Date().toISOString(),
                foldChoice: 'none',
                rulesetId: 'test',
                tzdbVersion: '2025a',
                aliasVersion: 'unavailable',
                available: false,
                workspaceGrant: null,
                authorizationRevision: 'delegation/1',
                sandboxMounts: [],
                sandboxInputSources: [],
              }),
            ],
          ),
        );
        const busyOutcome = await invokeSandboxRun(
          appPool,
          {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            ownership: ownership!,
            requestId: randomUUID(),
            allowlist: ['list_tasks', 'sandbox_run'],
            authorizationRevision: 'delegation/1',
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: {
              available: false,
              ruleset_id: 'test',
              tzdb_version: '2025a',
              missing: [],
            },
          },
          { invocationId: busyInv, toolId: 'sandbox_run', args: toolArgs },
        );
        expect(busyOutcome.status).toBe('failed');
        if (busyOutcome.status === 'failed') {
          expect(busyOutcome.error.code).toBe('SANDBOX_UNAVAILABLE');
        }
      } finally {
        await ownership!.close();
        await runner.close();
        s3.stop(true);
      }
    });

    it('P1-8 #2 + P1-3: revoking tool or single workspace mount aborts in-flight sandbox_run via bot_changed and blocks liveBotAllows', async () => {
      const s3 = startS3Stub();
      const killedJobIds: string[] = [];
      let releaseJob: (() => void) | undefined;
      let jobStarted: () => void;
      const startedPromise = new Promise<void>((r) => {
        jobStarted = r;
      });
      const runner = await startRunnerStub(async (urlPath, body) => {
        if (urlPath.endsWith('/kill')) {
          killedJobIds.push(urlPath);
          releaseJob?.();
          return { status: 200, json: { status: 'killing' } };
        }
        jobStarted!();
        await new Promise<void>((r) => {
          releaseJob = r;
          setTimeout(r, 10_000).unref?.();
        });
        return {
          status: 200,
          json: {
            job_id: body.job_id,
            status: 'ok',
            exit_code: 0,
            stdout: 'too late',
            stderr: '',
            stdout_truncated: false,
            stderr_truncated: false,
            duration_ms: 10000,
            artifacts: [],
            rejected_outputs: [],
          },
        };
      });

      const s = await seedRun(randomUUID());
      const sessionId = randomUUID();
      await withOwnerTransaction(pool, s.ownerId, async (tx) => {
        await tx.query(
          `INSERT INTO sessions(id, user_id, token_hash, expires_at)
           VALUES ($1,$2,$3,now()+interval '1 hour')`,
          [sessionId, s.ownerId, sha256(Buffer.from(sessionId))],
        );
      });
      await closeSignalHub(appPool);

      // P1-3: liveBotAllows checks EVERY workspace mount in frozen sandboxMounts.
      const wsId = randomUUID();
      await withOwnerTransaction(appPool, s.ownerId, (tx) =>
        tx.query(
          `UPDATE personal_bots SET config = jsonb_set(config, '{workspace_ids}', '[]'::jsonb) WHERE id=$1`,
          [s.botId],
        ),
      );
      const wsAllowed = await withOwnerTransaction(appPool, s.ownerId, (tx) =>
        liveBotAllows(
          tx,
          {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            requestId: randomUUID(),
            allowlist: ['sandbox_run'],
            authorizationRevision: 'delegation/1',
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: { available: false, ruleset_id: 't', tzdb_version: '2025a', missing: [] },
          },
          {
            invocation_id: s.invId,
            owner_id: s.ownerId,
            conversation_id: s.convId,
            run_id: s.runId,
            tool_id: 'sandbox_run',
            args_hash: digestInvocationArgs({}).argsHash,
            args_bytes: 2,
            execution_kind: 'non_transactional',
            state: 'unknown',
            outcome_kind: null,
            approval_id: null,
            result_version: null,
            accepted_result: null,
            frozen_context: {
              confirmedTimezone: null,
              anchorReceivedAtUtc: new Date().toISOString(),
              receivedAtUtc: new Date().toISOString(),
              foldChoice: 'none',
              rulesetId: 't',
              tzdbVersion: '2025a',
              aliasVersion: 'unavailable',
              available: false,
              workspaceGrant: null,
              authorizationRevision: 'delegation/1',
              sandboxMounts: [
                {
                  source: 'workspace',
                  workspace_grant: {
                    workspace_id: wsId,
                    owner_id: s.ownerId,
                    registration_digest: 'a'.repeat(64),
                    root_identity: '1:1',
                  },
                  relative_path: 'a.csv',
                },
              ],
              sandboxInputSources: ['private_local'],
            },
          },
        ),
      );
      expect(wsAllowed).toBe(false);

      const ownership = await RunOwnership.tryAcquire(appPool, s.runId, s.ownerId);
      try {
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [
            s.attemptId,
            ownership!.token,
          ]),
        );
        const toolArgs = { runtime: 'node', code: 'setTimeout(()=>{},10000)' };
        const revDigest = digestInvocationArgs(toolArgs);
        const revInv = randomUUID();
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query(
            `INSERT INTO tool_invocations
             (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
              first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context, state)
           VALUES ($1,$2,$3,$4,'harness/rev',$5,$6,'sandbox_run',$7,$8,'non_transactional',$9::jsonb,'reserved')`,
            [
              revInv,
              s.ownerId,
              s.convId,
              s.runId,
              s.attemptId,
              randomUUID(),
              revDigest.argsHash,
              revDigest.argsBytes,
              JSON.stringify({
                confirmedTimezone: null,
                anchorReceivedAtUtc: new Date().toISOString(),
                receivedAtUtc: new Date().toISOString(),
                foldChoice: 'none',
                rulesetId: 'test',
                tzdbVersion: '2025a',
                aliasVersion: 'unavailable',
                available: false,
                workspaceGrant: null,
                authorizationRevision: 'delegation/1',
                sandboxMounts: [],
                sandboxInputSources: [],
              }),
            ],
          ),
        );
        const inFlight = invokeSandboxRun(
          appPool,
          {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            ownership: ownership!,
            requestId: randomUUID(),
            allowlist: ['list_tasks', 'sandbox_run'],
            authorizationRevision: 'delegation/1',
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: { available: false, ruleset_id: 't', tzdb_version: '2025a', missing: [] },
          },
          { invocationId: revInv, toolId: 'sandbox_run', args: toolArgs },
        );
        await startedPromise;
        // Real updatePersonalBot revokes sandbox_run and emits bot_changed after COMMIT.
        await updatePersonalBot(
          appPool,
          { ownerId: s.ownerId, sessionId, displayName: 'Sandbox Owner', timezoneId: null },
          s.botId,
          1,
          {
            name: 'Sandbox Bot',
            introduction: '',
            role: '',
            instructions: '',
            model_selection: null,
            tool_ids: ['list_tasks'],
            workspace_ids: [],
          },
          true,
        );
        const outcome = await inFlight;
        expect(outcome.status).toBe('unknown');
        expect(killedJobIds.length).toBeGreaterThanOrEqual(1);
      } finally {
        releaseJob?.();
        await ownership!.close();
        await runner.close();
        s3.stop(true);
      }
    }, 15_000);

    it('P1-8 #3: enforces 6-call sandbox_run quota persistently across attempts', async () => {
      const s3 = startS3Stub();
      const runner = await startRunnerStub(async () => ({
        status: 503,
        json: { error: 'busy' },
      }));
      const s = await seedRun(randomUUID());
      const ownership = await RunOwnership.tryAcquire(appPool, s.runId, s.ownerId);
      try {
        const attempt1 = s.attemptId;
        const attempt2 = randomUUID();
        await withOwnerTransaction(appPool, s.ownerId, async (tx) => {
          await tx.query("UPDATE run_attempts SET status='fenced_out' WHERE id=$1", [attempt1]);
          await tx.query(
            `INSERT INTO run_attempts(id, owner_id, run_id, attempt_no, status, lease_token)
             VALUES ($1,$2,$3,2,'running',$4)`,
            [attempt2, s.ownerId, s.runId, ownership!.token],
          );
          for (let i = 0; i < SANDBOX_MAX_CALLS_PER_RUN; i++) {
            // Split 6 prior completed calls across two distinct attempts (3 on attempt 1 + 3 on attempt 2).
            const ownerAttempt = i < 3 ? attempt1 : attempt2;
            await tx.query(
              `INSERT INTO tool_invocations
               (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
                first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context,
                state, outcome_kind, result_version, accepted_result, accepted_attempt_id,
                accepted_request_id, accepted_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,'sandbox_run',$8,2,'non_transactional',$9::jsonb,
                     'completed','success',1,$10::jsonb,$6,$7,now())`,
              [
                randomUUID(),
                s.ownerId,
                s.convId,
                s.runId,
                `quota/${i}`,
                ownerAttempt,
                randomUUID(),
                digestInvocationArgs({}).argsHash,
                JSON.stringify({
                  confirmedTimezone: null,
                  anchorReceivedAtUtc: new Date().toISOString(),
                  receivedAtUtc: new Date().toISOString(),
                  foldChoice: 'none',
                  rulesetId: 'test',
                  tzdbVersion: '2025a',
                  aliasVersion: 'unavailable',
                  available: false,
                  workspaceGrant: null,
                  authorizationRevision: 'delegation/1',
                  sandboxMounts: [],
                  sandboxInputSources: [],
                }),
                JSON.stringify({
                  status: 'ok',
                  result: {
                    kind: 'sandbox_run',
                    runtime: 'node',
                    status: 'ok',
                    exit_code: 0,
                    duration_ms: 1,
                    stdout: 'ok',
                    stderr: '',
                    stdout_truncated: false,
                    stderr_truncated: false,
                    artifacts: [],
                    untrusted_source: 'sandbox_output',
                  },
                }),
              ],
            );
          }
          const seventhArgs = { runtime: 'node', code: '1' };
          const seventhDigest = digestInvocationArgs(seventhArgs);
          const seventhId = randomUUID();
          await tx.query(
            `INSERT INTO tool_invocations
             (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
              first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context, state)
           VALUES ($1,$2,$3,$4,'quota/7',$5,$6,'sandbox_run',$7,$8,'non_transactional',$9::jsonb,'reserved')`,
            [
              seventhId,
              s.ownerId,
              s.convId,
              s.runId,
              attempt2,
              randomUUID(),
              seventhDigest.argsHash,
              seventhDigest.argsBytes,
              JSON.stringify({
                confirmedTimezone: null,
                anchorReceivedAtUtc: new Date().toISOString(),
                receivedAtUtc: new Date().toISOString(),
                foldChoice: 'none',
                rulesetId: 'test',
                tzdbVersion: '2025a',
                aliasVersion: 'unavailable',
                available: false,
                workspaceGrant: null,
                authorizationRevision: 'delegation/1',
                sandboxMounts: [],
                sandboxInputSources: [],
              }),
            ],
          );
          (s as { seventhId?: string; attempt2?: string }).seventhId = seventhId;
          (s as { seventhId?: string; attempt2?: string }).attempt2 = attempt2;
        });
        await expect(
          invokeSandboxRun(
            appPool,
            {
              ownerId: s.ownerId,
              conversationId: s.convId,
              runId: s.runId,
              attemptId: (s as { attempt2?: string }).attempt2!,
              ownership: ownership!,
              requestId: randomUUID(),
              allowlist: ['list_tasks', 'sandbox_run'],
              authorizationRevision: 'delegation/1',
              confirmedTimezone: null,
              anchorReceivedAtUtc: new Date().toISOString(),
              receivedAtUtc: new Date().toISOString(),
              foldChoice: 'none',
              timeContext: {
                available: false,
                ruleset_id: 't',
                tzdb_version: '2025a',
                missing: [],
              },
            },
            {
              invocationId: (s as { seventhId?: string }).seventhId!,
              toolId: 'sandbox_run',
              args: { runtime: 'node', code: '1' },
            },
          ),
        ).rejects.toMatchObject({ code: 429, errorCode: 'BUDGET_EXCEEDED' });
      } finally {
        await ownership!.close();
        await runner.close();
        s3.stop(true);
      }
    });

    it('P1-8 #5 + P1-1 + P1-2: releases pending immediately on definite DB rollback and recovers real completed result after lost COMMIT response', async () => {
      const s3 = startS3Stub();
      try {
        // Case A: Non-ApplicationError DB failure inside finalize() triggers ROLLBACK -> immediate cleanup().
        const sA = await seedRun(randomUUID());
        const pA = await stagePendingBytes(
          appPool,
          sA.ownerId,
          'sandbox_artifact',
          Buffer.from('rollback-me'),
          'text/plain',
          { filename: 'rb.txt' },
        );
        const ownA = await RunOwnership.tryAcquire(appPool, sA.runId, sA.ownerId);
        try {
          await withOwnerTransaction(appPool, sA.ownerId, (tx) =>
            tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [
              sA.attemptId,
              ownA!.token,
            ]),
          );
          await expect(
            executeNonTransactionalInvocation(
              appPool,
              {
                ownerId: sA.ownerId,
                conversationId: sA.convId,
                runId: sA.runId,
                attemptId: sA.attemptId,
                ownership: ownA!,
                requestId: randomUUID(),
                allowlist: ['list_tasks', 'sandbox_run'],
                authorizationRevision: 'delegation/1',
                confirmedTimezone: null,
                anchorReceivedAtUtc: new Date().toISOString(),
                receivedAtUtc: new Date().toISOString(),
                foldChoice: 'none',
                timeContext: {
                  available: false,
                  ruleset_id: 't',
                  tzdb_version: '2025a',
                  missing: [],
                },
              },
              { invocationId: sA.invId, toolId: 'sandbox_run', args: {} },
              {
                acceptanceMode: 'require_live_authority',
                execute: async (binding) => ({
                  ...binding,
                  evidenceRef: 'sandbox:rb:ok',
                  result: {
                    status: 'ok',
                    result: {
                      kind: 'sandbox_run',
                      runtime: 'node',
                      status: 'ok',
                      exit_code: 0,
                      duration_ms: 5,
                      stdout: 'ok',
                      stderr: '',
                      stdout_truncated: false,
                      stderr_truncated: false,
                      artifacts: [],
                      untrusted_source: 'sandbox_output',
                    },
                  },
                }),
                prepareAccept: async () => ({
                  finalize: async (tx) => {
                    // Cause a real raw PostgreSQL error (not ApplicationError) after committing bytes.
                    await commitStoredBytes(tx, sA.ownerId, [pA.id]);
                    await tx.query('SELECT 1 / 0');
                  },
                  cleanup: async () => {
                    await releasePendingObjects(appPool, sA.ownerId, [pA.id]);
                  },
                }),
              },
            ),
          ).rejects.toThrow(/division by zero/i);
          const usageA = (
            await withOwnerRead(appPool, sA.ownerId, (tx) =>
              tx.query(
                'SELECT pending_bytes, committed_bytes FROM owner_storage_usage WHERE owner_id=$1',
                [sA.ownerId],
              ),
            )
          ).rows[0];
          expect(Number(usageA.pending_bytes)).toBe(0);
          expect(Number(usageA.committed_bytes)).toBe(0);
        } finally {
          await ownA!.close();
        }

        // Case B: True lost COMMIT response on real RunOwnership -> server committed `completed`,
        // client loses ownership, recovery via fresh withOwnerTransaction returns actual accepted result!
        const sB = await seedRun(randomUUID());
        const ownB = await RunOwnership.tryAcquire(appPool, sB.runId, sB.ownerId);
        try {
          await withOwnerTransaction(appPool, sB.ownerId, (tx) =>
            tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [
              sB.attemptId,
              ownB!.token,
            ]),
          );
          const internalClient = (ownB as unknown as { client: pg.PoolClient }).client;
          const origQuery = internalClient.query.bind(internalClient);
          let commits = 0;
          (internalClient as unknown as { query: (...args: unknown[]) => unknown }).query = (
            ...args: unknown[]
          ) => {
            if (args[0] === 'COMMIT') {
              commits++;
              if (commits === 3) {
                // Execute the REAL COMMIT on PG16, then drop the response to simulate network loss.
                return (
                  origQuery(
                    ...(args as Parameters<typeof origQuery>),
                  ) as unknown as Promise<unknown>
                ).then(() => {
                  throw new Error('simulated lost COMMIT response');
                });
              }
            }
            return origQuery(...(args as Parameters<typeof origQuery>));
          };
          const recovered = await executeNonTransactionalInvocation(
            appPool,
            {
              ownerId: sB.ownerId,
              conversationId: sB.convId,
              runId: sB.runId,
              attemptId: sB.attemptId,
              ownership: ownB!,
              requestId: randomUUID(),
              allowlist: ['list_tasks', 'sandbox_run'],
              authorizationRevision: 'delegation/1',
              confirmedTimezone: null,
              anchorReceivedAtUtc: new Date().toISOString(),
              receivedAtUtc: new Date().toISOString(),
              foldChoice: 'none',
              timeContext: {
                available: false,
                ruleset_id: 't',
                tzdb_version: '2025a',
                missing: [],
              },
            },
            { invocationId: sB.invId, toolId: 'sandbox_run', args: {} },
            {
              acceptanceMode: 'require_live_authority',
              execute: async (binding) => ({
                ...binding,
                evidenceRef: 'sandbox:commit-lost:ok',
                result: {
                  status: 'ok',
                  result: {
                    kind: 'sandbox_run',
                    runtime: 'node',
                    status: 'ok',
                    exit_code: 0,
                    duration_ms: 8,
                    stdout: 'committed_fact',
                    stderr: '',
                    stdout_truncated: false,
                    stderr_truncated: false,
                    artifacts: [],
                    untrusted_source: 'sandbox_output',
                  },
                },
              }),
            },
          );
          expect(recovered.status).toBe('ok');
          expect(recovered.replayed).toBe(true);
          if (recovered.status === 'ok' && recovered.result.kind === 'sandbox_run') {
            expect(recovered.result.stdout).toBe('committed_fact');
          }
        } finally {
          await ownB!.close();
        }
      } finally {
        s3.stop(true);
      }
    });

    it('P1-8 #6 + P1-7: consumes single chart inspection only at authorizeDispatch, never on measure_context or blocked dispatch, and survives resume', async () => {
      const s3 = startS3Stub();
      try {
        const s = await seedRun(randomUUID());
        const pngBytes = makePng();
        const staged = await stagePendingBytes(
          appPool,
          s.ownerId,
          'sandbox_artifact',
          pngBytes,
          'image/png',
          { filename: 'plot.png', expectedSha256: sha256(pngBytes) },
        );
        let artifactId = '';
        await withOwnerTransaction(appPool, s.ownerId, async (tx) => {
          await commitStoredBytes(tx, s.ownerId, [staged.id]);
          const rows = await insertRunArtifacts(tx, {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            invocationId: s.invId,
            artifacts: [
              {
                objectId: staged.id,
                filename: 'plot.png',
                contentType: 'image/png',
                byteSize: staged.byteSize,
                sha256: staged.sha256,
                kind: 'image',
              },
            ],
          });
          artifactId = rows[0]!.id;
        });

        const obsMessage = {
          role: 'tool' as const,
          tool_call_id: s.invId,
          content: JSON.stringify({
            view: 'full',
            invocation_id: s.invId,
            tool_id: 'sandbox_run',
            result: {
              status: 'ok',
              result: {
                kind: 'sandbox_run',
                runtime: 'python',
                status: 'ok',
                exit_code: 0,
                duration_ms: 10,
                stdout: 'done',
                stderr: '',
                stdout_truncated: false,
                stderr_truncated: false,
                artifacts: [
                  {
                    artifact_id: artifactId,
                    invocation_id: s.invId,
                    filename: 'plot.png',
                    content_type: 'image/png',
                    byte_size: staged.byteSize,
                    sha256: staged.sha256,
                    kind: 'image',
                    created_at: new Date().toISOString(),
                  },
                ],
                untrusted_source: 'sandbox_output',
              },
            },
          }),
        };

        const providerId = randomUUID();
        const versionId = randomUUID();
        await withOwnerTransaction(pool, s.ownerId, async (tx) => {
          await tx.query('SET CONSTRAINTS model_provider_current_version_fk DEFERRED');
          await tx.query(
            `INSERT INTO model_providers(id, owner_id, name, enabled, current_version_id)
             VALUES ($1,$2,'Test Provider',true,$3)`,
            [providerId, s.ownerId, versionId],
          );
          await tx.query(
            `INSERT INTO model_provider_versions(id, owner_id, provider_id, base_url, credential_ciphertext)
             VALUES ($1,$2,$3,'https://model.invalid/v1',NULL)`,
            [versionId, s.ownerId, providerId],
          );
          await tx.query(
            `INSERT INTO model_provider_models(provider_id, model_id, image_input)
             VALUES ($1,'m1',true)`,
            [providerId],
          );
          await tx.query(
            `INSERT INTO model_provider_run_bindings(run_id, owner_id, version_id, provider_id, provider_name, model_id)
             VALUES ($1,$2,$3,$4,'Test Provider','m1')`,
            [s.runId, s.ownerId, versionId, providerId],
          );
        });

        const seenChartCounts: number[] = [];
        let runAuthorize = false;
        const modelState = {
          stopped: false,
          correctingGoal: false,
          lastSnapshot: null,
          delivered: new Set<string>(),
          cumulative: { iterations: 0, tokens: 0 as number | null },
          modelStarted: false,
          latestModelMessage: null,
          modelToolCount: 0,
          nextPermit: false,
          lastModelInputTokens: null,
          measuredForCompact: false,
          modelStream: null,
        };
        const handlers = createModelHandlers({
          pool: appPool,
          deps: {
            pool: appPool,
            harness: {},
            timeContext: loadTimeContext('2025a'),
            modelTransport: async () => ({
              measure: async (input: { chartImage?: unknown }) => {
                seenChartCounts.push(input.chartImage ? 1 : 0);
                return {
                  wire_bytes: 128,
                  http_bytes: input.chartImage ? 2048 : 256,
                  input_meter: {
                    quality: 'unavailable',
                    input_tokens: null,
                    meter_revision: 'unavailable/1',
                  },
                  output_ceiling: 256,
                  limit_reason: null,
                  ...(input.chartImage ? { has_image_parts: true as const } : {}),
                };
              },
              model: async function* (
                input: { chartImage?: unknown },
                _tools: unknown,
                _signal: AbortSignal,
                authorizeDispatch: (enqueue: () => void) => Promise<void>,
              ) {
                seenChartCounts.push(input.chartImage ? 1 : 0);
                if (runAuthorize) {
                  await authorizeDispatch(() => undefined);
                }
                yield {
                  type: 'complete',
                  reply: {
                    message: { content: 'checked', tool_calls: [] },
                    usage: { total_tokens: 2 },
                  },
                };
              },
            }),
          } as never,
          context: {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            requestId: randomUUID(),
            allowlist: ['list_tasks', 'sandbox_run'],
            authorizationRevision: 'delegation/1',
            modelImageInput: true,
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: loadTimeContext('2025a'),
            maxIterations: 5,
            maxTokens: 10000,
            contextPolicy: {
              protocol: 'harness/v8',
              model_binding: { provider: 'test', model: 'm1' },
              input_meter: 'unavailable',
              meter_revision: 'unavailable/1',
              completion_cap: 512,
              model_window_tokens: 4096,
              reserve_tokens: 0,
            },
          } as never,
          initial: { snapshot: null, approval: null } as never,
          state: modelState as never,
          tools: [] as never,
          guarded: <T>(fn: (tx: pg.PoolClient, locked: never) => Promise<T>) =>
            withOwnerTransaction(appPool, s.ownerId, (tx) => fn(tx, {} as never)),
          assertActionAuthority: async () => undefined,
          sessionSignal: new AbortController().signal,
          modelController: new AbortController(),
          modelSignal: new AbortController().signal,
        } as never);

        const baseReq = {
          messages: [{ role: 'user' as const, content: 'draw chart' }, obsMessage],
          remaining_tokens: 10000,
          max_output_tokens: 128,
        };
        // 1. Multiple measure_context calls must NOT consume run_chart_inspections.
        await handlers.model({ ...baseReq, type: 'measure_context' } as never);
        await handlers.model({ ...baseReq, type: 'measure_context' } as never);
        let inspected = await withOwnerRead(appPool, s.ownerId, (tx) =>
          listInspectedChartArtifactIds(tx, s.ownerId, s.runId),
        );
        expect(inspected.size).toBe(0);

        // 2. Model step WITHOUT authorizeDispatch completing must NOT consume.
        runAuthorize = false;
        modelState.nextPermit = true;
        await handlers.model({ ...baseReq, type: 'model' } as never, randomUUID());
        inspected = await withOwnerRead(appPool, s.ownerId, (tx) =>
          listInspectedChartArtifactIds(tx, s.ownerId, s.runId),
        );
        expect(inspected.size).toBe(0);

        // 3. Real authorizeDispatch consumes the single inspection slot atomically.
        runAuthorize = true;
        modelState.nextPermit = true;
        await handlers.model(
          { ...baseReq, remaining_tokens: 9998, type: 'model' } as never,
          randomUUID(),
        );
        inspected = await withOwnerRead(appPool, s.ownerId, (tx) =>
          listInspectedChartArtifactIds(tx, s.ownerId, s.runId),
        );
        expect(inspected.has(artifactId)).toBe(true);

        // 4. Duplicate recordChartInspection must return false (never consume twice).
        const dupClaim = await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          recordChartInspection(tx, {
            ownerId: s.ownerId,
            runId: s.runId,
            artifactId,
            invocationId: s.invId,
          }),
        );
        expect(dupClaim).toBe(false);

        // 5. Subsequent measure_context (e.g. after pause/resume) must NOT re-inject the chart.
        const beforeCount = seenChartCounts.length;
        await handlers.model({
          ...baseReq,
          remaining_tokens: 9996,
          type: 'measure_context',
        } as never);
        expect(seenChartCounts[beforeCount]).toBe(0);
        // 6. Zero base64 persisted in tool_invocations or run_chart_inspections.
        const base64Check = (
          await withOwnerRead(appPool, s.ownerId, (tx) =>
            tx.query(
              `SELECT accepted_result::text AS txt FROM tool_invocations WHERE invocation_id=$1`,
              [s.invId],
            ),
          )
        ).rows[0]?.txt;
        expect(base64Check ?? '').not.toContain(pngBytes.toString('base64'));
      } finally {
        s3.stop(true);
      }
    });

    it('re-verifies disclosure after dispatch COMMIT response loss when row is already completed', async () => {
      const s = await seedRun(randomUUID());
      const own = await RunOwnership.tryAcquire(appPool, s.runId, s.ownerId);
      try {
        await withOwnerTransaction(appPool, s.ownerId, (tx) =>
          tx.query('UPDATE run_attempts SET lease_token=$2 WHERE id=$1', [s.attemptId, own!.token]),
        );
        const internalClient = (own as unknown as { client: pg.PoolClient }).client;
        const origQuery = internalClient.query.bind(internalClient);
        (internalClient as unknown as { query: (...args: unknown[]) => unknown }).query = (
          ...args: unknown[]
        ) => {
          if (args[0] === 'COMMIT') {
            return (
              origQuery(...(args as Parameters<typeof origQuery>)) as unknown as Promise<unknown>
            ).then(async () => {
              // Simulate another worker having already finished this invocation before re-read.
              await withOwnerTransaction(pool, s.ownerId, (tx) =>
                tx.query(
                  `UPDATE tool_invocations
                      SET state='completed', outcome_kind='success', result_version=1,
                          accepted_result=$2::jsonb, accepted_attempt_id=$3,
                          accepted_request_id=$4, accepted_at=now()
                    WHERE invocation_id=$1`,
                  [
                    s.invId,
                    JSON.stringify({
                      status: 'ok',
                      result: {
                        kind: 'sandbox_run',
                        runtime: 'node',
                        status: 'ok',
                        exit_code: 0,
                        duration_ms: 4,
                        stdout: 'dispatch_lost_recovered',
                        stderr: '',
                        stdout_truncated: false,
                        stderr_truncated: false,
                        artifacts: [],
                        untrusted_source: 'sandbox_output',
                      },
                    }),
                    s.attemptId,
                    randomUUID(),
                  ],
                ),
              );
              // Revoke sandbox_run from Bot -> shared recoverCompletedDisclosure MUST hide it as denied!
              await withOwnerTransaction(pool, s.ownerId, (tx) =>
                tx.query(
                  `UPDATE personal_bots SET config = jsonb_set(config, '{tool_ids}', '["list_tasks"]'::jsonb) WHERE id=$1`,
                  [s.botId],
                ),
              );
              throw new Error('simulated lost dispatch COMMIT response');
            });
          }
          return origQuery(...(args as Parameters<typeof origQuery>));
        };
        const outcome = await executeNonTransactionalInvocation(
          appPool,
          {
            ownerId: s.ownerId,
            conversationId: s.convId,
            runId: s.runId,
            attemptId: s.attemptId,
            ownership: own!,
            requestId: randomUUID(),
            allowlist: ['list_tasks', 'sandbox_run'],
            authorizationRevision: 'delegation/1',
            confirmedTimezone: null,
            anchorReceivedAtUtc: new Date().toISOString(),
            receivedAtUtc: new Date().toISOString(),
            foldChoice: 'none',
            timeContext: { available: false, ruleset_id: 't', tzdb_version: '2025a', missing: [] },
          },
          { invocationId: s.invId, toolId: 'sandbox_run', args: {} },
          {
            acceptanceMode: 'require_live_authority',
            execute: async () => {
              throw new Error('must never execute after lost dispatch commit');
            },
          },
        );
        expect(outcome.status).toBe('denied');
      } finally {
        await own!.close();
      }
    });
  },
);
