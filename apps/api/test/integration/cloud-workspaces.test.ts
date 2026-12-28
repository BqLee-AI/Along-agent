import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { confirmDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { readRunGoalDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { runWithDbOwner } from '../../src/db/rls-context.js';
import { withOwnerRead, withOwnerTransaction } from '../../src/db/transaction.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  cloudGrant,
  resolveCurrentFrozenWorkspaceGrant,
  WORKSPACE_MAX_RESULT_BYTES,
} from '../../src/features/workspaces/public.js';
import { readCloudFile, searchCloudFiles } from '../../src/features/workspaces/cloud/files.js';
import {
  publishCloudReplace,
  registerCloudFile,
} from '../../src/features/workspaces/cloud/write.js';
import { runStorageGcTick } from '../../src/features/storage/public.js';
import { serve } from '../../src/http/server.js';
import { configuredStorage, storageKey } from '../../src/platform/object-storage/index.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { createRlsTestDatabase, createSecondaryPool } from '../helpers/pg.js';
import { databaseUrl, seedAdmittedSession } from './setup.js';

const integration =
  databaseUrl && process.env.OBJECT_STORAGE_ENDPOINT && process.env.WORKSPACE_BACKEND === 'cloud'
    ? test
    : test.skip;
const sha256 = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');
interface FileMetadata {
  relative_path: string;
  object_id: string;
  version_sha256: string;
  byte_size: number;
  revision: number;
}
interface UploadTicket {
  object_id: string;
  upload_url: string;
  method: 'PUT';
  headers: Record<string, string>;
}

integration(
  'PG16 + MinIO: cloud workspace HTTP, real tools, CAS, approval and owner isolation',
  async () => {
    const db = await createRlsTestDatabase(databaseUrl!);
    const pool = createSecondaryPool(db.appPool, 4);
    const storage = configuredStorage()!;
    const server = serve({ port: 0, deps: { pool, apiRateLimitEnabled: false } });
    try {
      if (!server.listening) await once(server, 'listening');
      const owner = await seedAdmittedSession(db.pool);
      const other = await seedAdmittedSession(db.pool);
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
      function call(path: string, method = 'GET', session = owner, body?: unknown) {
        return fetch(base + path, {
          method,
          headers: {
            cookie: `better-auth.session_token=${session.token}`,
            'x-csrf-token': session.csrfToken,
            origin: new URL(process.env.APP_ORIGIN ?? 'http://localhost:3000').origin,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      }
      async function data<T>(response: Response): Promise<T> {
        const envelope = (await response.json()) as { data: T };
        expect(response.status).toBe(200);
        return envelope.data;
      }
      async function createWorkspace(session = owner) {
        return (
          await data<{ workspace_id: string }>(
            await call('/workspaces', 'POST', session, { label: 'Documents' }),
          )
        ).workspace_id;
      }
      const id = await createWorkspace();
      const otherId = await createWorkspace(other);
      const files = `/workspaces/${id}/files`;
      async function add(relative_path: string, content: string) {
        const result = await data<FileMetadata>(
          await call(files, 'POST', owner, { relative_path, content }),
        );
        expect(result).toMatchObject({
          relative_path,
          version_sha256: sha256(content),
          byte_size: Buffer.byteLength(content),
          revision: 1,
        });
        return result;
      }
      async function addBytes(relative_path: string, bytes: Buffer) {
        const ticket = await data<UploadTicket>(
          await call('/storage/uploads', 'POST', owner, {
            category: 'workspace_file',
            filename: relative_path.split('/').at(-1),
            content_type: 'application/octet-stream',
            byte_size: bytes.length,
            sha256: sha256(bytes),
          }),
        );
        expect(
          (
            await fetch(ticket.upload_url, {
              method: ticket.method,
              headers: ticket.headers,
              body: bytes,
            })
          ).status,
        ).toBe(200);
        expect((await call(`/storage/uploads/${ticket.object_id}/commit`, 'POST')).status).toBe(
          200,
        );
        const result = await data<FileMetadata>(
          await call(files, 'POST', owner, { relative_path, object_id: ticket.object_id }),
        );
        expect(result).toMatchObject({
          relative_path,
          object_id: ticket.object_id,
          version_sha256: sha256(bytes),
        });
        return result;
      }
      const initial = '\uFEFFfirst\r\nold 中文\r\nlast  \r\n';
      const memo = await add('docs/memo.txt', initial);
      await add('docs/peer.txt', '中文 peer\n');
      const raceFile = await add('race.txt', 'CAS base');
      const occupied = await add('occupied.txt', 'Do not replace');
      await addBytes('docs/invalid.txt', Buffer.from([0xff, 0xfe, 0x61]));
      await addBytes('docs/large.txt', Buffer.alloc(WORKSPACE_MAX_RESULT_BYTES + 1, 0x61));
      const otherFile = await data<FileMetadata>(
        await call(`/workspaces/${otherId}/files`, 'POST', other, {
          relative_path: 'docs/memo.txt',
          content: 'another owner only',
        }),
      );
      expect((await data<{ items: FileMetadata[] }>(await call(files))).items).toEqual(
        expect.arrayContaining([memo, occupied, raceFile]),
      );
      expect(
        (
          await call(files, 'POST', owner, {
            relative_path: 'occupied.txt',
            content: 'HTTP overwrite',
          })
        ).status,
      ).toBe(409);
      expect((await call(files, 'GET', other)).status).toBe(403);
      expect((await call(`${files}?relative_path=occupied.txt`, 'DELETE', other)).status).toBe(403);
      expect(
        (await data<{ items: { workspace_id: string }[] }>(await call('/workspaces'))).items.map(
          (item) => item.workspace_id,
        ),
      ).toEqual([id]);
      expect(
        (
          await data<{ items: { workspace_id: string }[] }>(await call('/workspaces', 'GET', other))
        ).items.map((item) => item.workspace_id),
      ).toEqual([otherId]);

      expect(
        (
          await pool.query(
            'SELECT current_user, rolbypassrls FROM pg_roles WHERE rolname=current_user',
          )
        ).rows,
      ).toEqual([{ current_user: db.appRole, rolbypassrls: false }]);
      expect((await pool.query('SELECT id FROM cloud_workspaces')).rows).toEqual([]);
      expect((await pool.query('SELECT id FROM cloud_workspace_files')).rows).toEqual([]);
      await withOwnerRead(pool, other.userId, async (client) => {
        expect((await client.query('SELECT id FROM cloud_workspaces')).rows).toEqual([
          { id: otherId },
        ]);
        expect((await client.query('SELECT object_id FROM cloud_workspace_files')).rows).toEqual([
          { object_id: otherFile.object_id },
        ]);
        expect((await client.query('SELECT id FROM stored_objects')).rows).toEqual([
          { id: otherFile.object_id },
        ]);
      });
      await expect(
        withOwnerTransaction(pool, other.userId, (client) =>
          client.query('INSERT INTO cloud_workspaces(id,owner_id,label) VALUES($1,$2,$3)', [
            randomUUID(),
            owner.userId,
            'Cross-owner',
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });

      // Real admission freezes the workspace grant and Bot scope. The tool gateway
      // runs as the authenticated owner, with no fake model, MCP or S3 transport.
      await configureTestModel(db.pool, owner.userId, 'cloud-workspace-test');
      const botId = await seedPersonalBot(db.pool, owner.userId, {
        config: { workspace_ids: [id] },
      });
      async function admit() {
        const conversationId = randomUUID();
        await db.pool.query(
          'INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,$4)',
          [conversationId, owner.userId, botId, 'Cloud documents'],
        );
        const started = await runWithDbOwner(owner.userId, () =>
          startConversationRun(
            controlledModelDeps({
              pool,
              timeContext: loadTimeContext('fixture-v1'),
              harness: {
                maxIterations: 24,
                maxTokens: 8000,
                contextPolicy: createContextPolicy({
                  completionCap: 512,
                  model: 'cloud-workspace-test',
                }),
                // oxlint-disable-next-line require-yield -- The tools do not invoke a model.
                model: async function* () {
                  throw new Error('model not used');
                },
              } satisfies HarnessServices,
            }),
            owner.userId,
            randomUUID(),
            {
              conversation_id: conversationId,
              execution: 'harness',
              authorization_revision: 'delegation/1',
              workspace_ids: [id],
              raw_text: 'Edit the document.',
              idempotency_key: randomUUID(),
            },
            null,
          ),
        );
        if (!started.context) throw new Error('Missing admitted cloud Run');
        return started.context;
      }
      const ctx = await admit();
      const grant = cloudGrant(owner.userId, id);
      expect(ctx.workspaceGrants).toEqual([grant]);
      let slot = 0;
      function tool(toolId: string, args: unknown, run = ctx) {
        return runWithDbOwner(owner.userId, async () => {
          const reserved = await reserveToolInvocation(pool, run, {
            callKey: `cloud/${++slot}`,
            toolId,
            args,
          });
          return invokeTool(pool, run, { ...reserved, toolId, args });
        });
      }
      const workspace_id = id;
      const read = (path: string) => tool('workspace_read', { workspace_id, path });
      expect(await tool('workspace_list', { workspace_id, path: '' })).toMatchObject({
        status: 'ok',
        result: {
          kind: 'list',
          entries: [
            { path: 'docs', kind: 'directory' },
            { path: 'occupied.txt', kind: 'file' },
            { path: 'race.txt', kind: 'file' },
          ],
          failures: [],
        },
      });
      expect(
        await tool('workspace_grep', { workspace_id, path: 'docs', literal: '中文' }),
      ).toMatchObject({
        status: 'ok',
        result: {
          kind: 'search',
          matches: [
            { path: 'docs/memo.txt', line: 2, text: 'old 中文', version: memo.version_sha256 },
            { path: 'docs/peer.txt', line: 1, text: '中文 peer' },
          ],
          failures: [
            { path: 'docs/invalid.txt', reason: 'invalid_utf8' },
            { path: 'docs/large.txt', reason: 'range_too_large' },
          ],
        },
      });
      expect(
        await tool('workspace_grep', { workspace_id, path: 'docs/memo.txt', literal: '中文' }),
      ).toMatchObject({
        status: 'ok',
        result: {
          kind: 'search',
          matches: [{ path: 'docs/memo.txt', line: 2, text: 'old 中文' }],
          failures: [],
        },
      });
      expect(await read('docs/invalid.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'operation_error', reason: 'invalid_utf8' },
      });
      expect(await read('docs/large.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'operation_error', reason: 'range_too_large' },
      });
      const create = (filename: string, content: string) =>
        tool('workspace_create', { workspace_id, filename, output_directory: '', content });
      expect(await create('occupied.txt', 'must not replace')).toMatchObject({
        status: 'ok',
        result: { kind: 'create_conflict', reason: 'already_exists', zero_write: true },
      });
      expect(await read('occupied.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'read', content: 'Do not replace', version: occupied.version_sha256 },
      });
      expect(await create('new.txt', '新文件\r\n')).toMatchObject({
        status: 'ok',
        result: { kind: 'create_applied', path: 'new.txt', version: sha256('新文件\r\n') },
      });
      expect(await read('new.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'read', content: '新文件\r\n' },
      });

      // Both contenders have the same accepted base. A conflict must not even
      // allocate a loser object, and exactly one file revision can be published.
      const countObjects = () =>
        withOwnerRead(
          pool,
          owner.userId,
          async (client) =>
            (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM stored_objects'))
              .rows[0]!.n,
        );
      const countBefore = await countObjects();
      const runs = [ctx, await admit()];
      const bases = await Promise.all(
        runs.map((run) => tool('workspace_read', { workspace_id, path: 'race.txt' }, run)),
      );
      const candidates = ['CAS winner A', 'CAS winner B'];
      const results = await Promise.all(
        runs.map((run, index) =>
          tool(
            'workspace_replace',
            {
              read_invocation_id: bases[index]!.invocationId,
              change: { kind: 'literal', old_text: 'CAS base', new_text: candidates[index]! },
            },
            run,
          ),
        ),
      );
      const winner = results.findIndex(
        (result) => result.status === 'ok' && result.result.kind === 'edit_applied',
      );
      expect(winner).not.toBe(-1);
      const winningContent = candidates[winner]!;
      expect(results[1 - winner]).toMatchObject({
        status: 'ok',
        result: {
          kind: 'edit_conflict',
          reason: 'version_changed',
          actual_version: sha256(winningContent),
          zero_write: true,
        },
      });
      expect(await countObjects()).toBe(countBefore + 1);
      expect(
        (await data<{ items: FileMetadata[] }>(await call(files))).items.find(
          (item) => item.relative_path === 'race.txt',
        ),
      ).toMatchObject({
        revision: 2,
        version_sha256: sha256(winningContent),
      });
      expect(await read('race.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'read', content: winningContent },
      });

      const observed = await read('docs/memo.txt');
      expect(observed).toMatchObject({
        status: 'ok',
        result: { kind: 'read', content: initial, version: memo.version_sha256 },
      });
      const proposed = await tool('workspace_propose_replace', {
        read_invocation_id: observed.invocationId,
        change: { kind: 'literal', old_text: 'old', new_text: 'approved' },
      });
      if (proposed.status !== 'ok' || proposed.result.kind !== 'document_approval')
        throw new Error('Missing real document approval');
      const receipt = proposed.result.approval;
      const updated = initial.replace('old', 'approved');
      expect(receipt.exact_new_content).toBe(updated);
      await expect(
        confirmDocumentApproval({ pool }, owner.userId, receipt.approval_id, {
          presentation_hash: receipt.presentation_hash,
          seen_content: `${receipt.preview.body} `,
          idempotency_key: randomUUID(),
        }),
      ).rejects.toMatchObject({ errorCode: 'PRESENTATION_MISMATCH' });
      expect(
        await confirmDocumentApproval({ pool }, owner.userId, receipt.approval_id, {
          presentation_hash: receipt.presentation_hash,
          seen_content: receipt.preview.body,
          idempotency_key: randomUUID(),
        }),
      ).toMatchObject({ status: 'approved', duplicate: false });
      expect(await read('docs/memo.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'read', content: initial },
      });
      const applied = await tool('workspace_apply_replace', { approval_id: receipt.approval_id });
      expect(applied).toMatchObject({
        status: 'ok',
        result: { kind: 'applied', version: sha256(updated) },
      });
      // Paging the frozen baseline is not an independent post-write read.
      expect(
        await tool('read_run_observation', {
          source_invocation_id: observed.invocationId,
          field: 'content',
          offset: 0,
          limit: 128,
        }),
      ).toMatchObject({ status: 'ok', result: { kind: 'context_slice', content: initial } });
      const effects = () =>
        withOwnerRead(
          pool,
          owner.userId,
          async (client) => (await readRunGoalDocumentEvidence(client, ctx)).effects,
        );
      expect(await effects()).toContainEqual(
        expect.objectContaining({
          invocation_id: applied.invocationId,
          status: 'applied',
          read_invocation_id: null,
        }),
      );
      await expect(
        tool('workspace_apply_replace', { approval_id: receipt.approval_id }),
      ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
      const fresh = await read('docs/memo.txt');
      expect(fresh.invocationId).not.toBe(observed.invocationId);
      expect(fresh).toMatchObject({
        status: 'ok',
        result: { kind: 'read', content: updated, version: sha256(updated) },
      });
      expect(await effects()).toContainEqual(
        expect.objectContaining({
          invocation_id: applied.invocationId,
          status: 'verified',
          read_invocation_id: fresh.invocationId,
        }),
      );
      const usage = async () =>
        data<{ committed_bytes: number; object_count: number }>(await call('/storage/usage'));
      const beforeDelete = await usage();
      expect(
        await data<{ relative_path: string; status: string }>(
          await call(`${files}?relative_path=docs%2Fmemo.txt`, 'DELETE'),
        ),
      ).toEqual({
        relative_path: 'docs/memo.txt',
        status: 'deleted',
      });
      expect(
        (await data<{ items: FileMetadata[] }>(await call(files))).items.some(
          (item) => item.relative_path === 'docs/memo.txt',
        ),
      ).toBe(false);
      expect(await read('docs/memo.txt')).toMatchObject({
        status: 'ok',
        result: { kind: 'operation_error', reason: 'not_found' },
      });
      expect(await usage()).toMatchObject({
        committed_bytes: beforeDelete.committed_bytes - Buffer.byteLength(updated),
        object_count: beforeDelete.object_count - 1,
      });
      await runStorageGcTick(db.pool, storage, { deleteGraceSeconds: 0 });
      expect(
        await storage.head(storageKey(owner.userId, 'workspace_file', raceFile.object_id)),
      ).toBeNull();
      expect(
        await storage.head(storageKey(owner.userId, 'workspace_file', memo.object_id)),
      ).toBeNull();
      expect(
        (
          await data<{ items: FileMetadata[] }>(
            await call(`/workspaces/${otherId}/files`, 'GET', other),
          )
        ).items,
      ).toEqual([otherFile]);

      // Freeze a pending approval against a remaining file before archiving its workspace.
      const archiveBase = await read('occupied.txt');
      const archiveProposal = await tool('workspace_propose_replace', {
        read_invocation_id: archiveBase.invocationId,
        change: { kind: 'literal', old_text: 'Do not replace', new_text: 'Stale approval' },
      });
      if (archiveProposal.status !== 'ok' || archiveProposal.result.kind !== 'document_approval')
        throw new Error('Missing pending archive approval');
      const pending = archiveProposal.result.approval;
      const priorRead = await tool(
        'workspace_read',
        { workspace_id, path: 'docs/peer.txt' },
        runs[1]!,
      );
      const priorProposal = await tool(
        'workspace_propose_replace',
        {
          read_invocation_id: priorRead.invocationId,
          change: { kind: 'literal', old_text: 'peer', new_text: 'approved peer' },
        },
        runs[1]!,
      );
      if (priorProposal.status !== 'ok' || priorProposal.result.kind !== 'document_approval')
        throw new Error('Missing prior archive approval');
      const priorApproval = priorProposal.result.approval;
      expect(
        await confirmDocumentApproval({ pool }, owner.userId, priorApproval.approval_id, {
          presentation_hash: priorApproval.presentation_hash,
          seen_content: priorApproval.preview.body,
          idempotency_key: randomUUID(),
        }),
      ).toMatchObject({ status: 'approved' });
      const archive = `/workspaces/${id}/archive`;
      const archiveRows = (await data<{ items: FileMetadata[] }>(await call(files))).items;
      const beforeArchive = await usage();
      const otherUsage = await data<{ committed_bytes: number; object_count: number }>(
        await call('/storage/usage', 'GET', other),
      );

      expect((await fetch(base + archive, { method: 'POST' })).status).toBe(401);
      expect(
        (
          await fetch(base + archive, {
            method: 'POST',
            headers: {
              cookie: `better-auth.session_token=${owner.token}`,
              origin: new URL(process.env.APP_ORIGIN ?? 'http://localhost:3000').origin,
            },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(base + archive, {
            method: 'POST',
            headers: {
              cookie: `better-auth.session_token=${owner.token}`,
              'x-csrf-token': owner.csrfToken,
              origin: 'https://untrusted.invalid',
            },
          })
        ).status,
      ).toBe(403);
      expect((await call(archive, 'POST', other)).status).toBe(403);
      expect((await call('/workspaces/not-a-uuid/archive', 'POST')).status).toBe(404);
      expect(await usage()).toEqual(beforeArchive);
      expect((await data<{ items: FileMetadata[] }>(await call(files))).items).toEqual(archiveRows);

      const savedBilling = process.env.BILLING_ENABLED;
      try {
        process.env.BILLING_ENABLED = 'true';
        expect((await call('/workspaces', 'POST', owner, { label: 'No free slot' })).status).toBe(
          429,
        );
        expect(
          await data<{ workspace_id: string; status: string }>(await call(archive, 'POST')),
        ).toEqual({ workspace_id: id, status: 'archived' });
        expect(await usage()).toMatchObject({
          committed_bytes:
            beforeArchive.committed_bytes -
            archiveRows.reduce((sum, row) => sum + row.byte_size, 0),
          object_count: beforeArchive.object_count - archiveRows.length,
        });
        expect((await data<{ items: unknown[] }>(await call('/workspaces'))).items).toEqual([]);
        await withOwnerRead(pool, owner.userId, async (client) => {
          expect(
            (
              await client.query(
                `SELECT status, updated_at > created_at AS updated FROM cloud_workspaces WHERE id=$1`,
                [id],
              )
            ).rows,
          ).toEqual([{ status: 'archived', updated: true }]);
          expect(
            (
              await client.query(
                `SELECT object_id FROM cloud_workspace_files WHERE workspace_id=$1`,
                [id],
              )
            ).rows,
          ).toEqual([]);
          expect(
            (
              await client.query(
                `SELECT id,status FROM stored_objects WHERE id=ANY($1::uuid[]) ORDER BY id`,
                [archiveRows.map((row) => row.object_id)],
              )
            ).rows,
          ).toEqual(
            archiveRows
              .map((row) => ({ id: row.object_id, status: 'deleted' }))
              .sort((a, b) => a.id.localeCompare(b.id)),
          );
        });
        expect((await call(archive, 'POST')).status).toBe(403);
        expect((await call(files)).status).toBe(403);
        expect(
          (await call(files, 'POST', owner, { relative_path: 'stale.txt', content: 'denied' }))
            .status,
        ).toBe(403);
        expect((await call(`${files}?relative_path=occupied.txt`, 'DELETE')).status).toBe(403);
        const reused = await createWorkspace();
        expect(reused).not.toBe(id);
        await expect(
          withOwnerRead(pool, owner.userId, (client) =>
            resolveCurrentFrozenWorkspaceGrant(client, owner.userId, [grant], id),
          ),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
        await expect(
          confirmDocumentApproval({ pool }, owner.userId, pending.approval_id, {
            presentation_hash: pending.presentation_hash,
            seen_content: pending.preview.body,
            idempotency_key: randomUUID(),
          }),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
        await expect(
          tool('workspace_read', { workspace_id, path: 'docs/peer.txt' }, runs[1]!),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
        await expect(
          tool('workspace_apply_replace', { approval_id: priorApproval.approval_id }, runs[1]!),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
        expect(await data<typeof otherUsage>(await call('/storage/usage', 'GET', other))).toEqual(
          otherUsage,
        );
        expect(
          (
            await data<{ items: FileMetadata[] }>(
              await call(`/workspaces/${otherId}/files`, 'GET', other),
            )
          ).items,
        ).toEqual([otherFile]);
      } finally {
        if (savedBilling === undefined) delete process.env.BILLING_ENABLED;
        else process.env.BILLING_ENABLED = savedBilling;
      }
    } finally {
      server.closeAllConnections();
      server.close();
      try {
        const { rows } = await db.pool.query<{ storage_key: string }>(
          'SELECT storage_key FROM stored_objects',
        );
        await Promise.all(rows.map(({ storage_key }) => storage.delete(storage_key)));
      } finally {
        await pool.end();
        await db.close();
      }
    }
  },
  60_000,
);

integration(
  'PG16 + MinIO: read and search retry by path when a concurrent CAS purges the old key',
  async () => {
    const db = await createRlsTestDatabase(databaseUrl!);
    const pool = createSecondaryPool(db.appPool, 2);
    const storage = configuredStorage()!;
    const fetchBefore = globalThis.fetch;
    const savedLimit = process.env.MAX_STORAGE_BYTES_PER_OWNER;
    try {
      const { userId: owner } = await seedAdmittedSession(db.pool);
      const id = randomUUID();
      const grant = cloudGrant(owner, id);
      const path = 'memo.txt';
      await db.pool.query('INSERT INTO cloud_workspaces(id,owner_id,label) VALUES($1,$2,$3)', [
        id,
        owner,
        'Retry documents',
      ]);
      const first = 'line old';
      // Replacement needs the predecessor credit even when the account is full.
      process.env.MAX_STORAGE_BYTES_PER_OWNER = String(Buffer.byteLength(first));
      let row = await withOwnerTransaction(pool, owner, (client) =>
        registerCloudFile(pool, client, owner, grant, path, { content: first }),
      );

      function replaceDuringGet(next: string) {
        const previous = row;
        const oldKey = storageKey(owner, 'workspace_file', previous.object_id);
        let replaced = false;
        globalThis.fetch = Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            if (
              !replaced &&
              init?.method === 'GET' &&
              new URL(String(input)).pathname.endsWith(`/${oldKey}`)
            ) {
              // Let the reader capture its real joined row, then win CAS and purge
              // before the actual old-key GET. The writer's own readback uses S3.
              replaced = true;
              const writer = await pool.connect();
              try {
                expect(
                  await publishCloudReplace(
                    pool,
                    writer,
                    owner,
                    grant,
                    {
                      path,
                      base_version: previous.version_sha256,
                      exact_new_content: next,
                      new_version: sha256(next),
                    },
                    Buffer.from(next),
                  ),
                ).toMatchObject({ kind: 'applied', version: sha256(next) });
              } finally {
                writer.release();
              }
              await runStorageGcTick(db.pool, storage, { deleteGraceSeconds: 0 });
              expect(await storage.head(oldKey)).toBeNull();
            }
            return fetchBefore(input, init);
          },
          { preconnect: fetchBefore.preconnect },
        );
        return async () => {
          globalThis.fetch = fetchBefore;
          expect(replaced).toBe(true);
          row = (
            await withOwnerRead(pool, owner, (client) =>
              client.query<typeof row>(
                'SELECT relative_path,object_id,version_sha256,byte_size,revision FROM cloud_workspace_files WHERE workspace_id=$1 AND relative_path=$2',
                [id, path],
              ),
            )
          ).rows[0]!;
        };
      }

      const finishRead = replaceDuringGet('line new');
      expect(
        await withOwnerRead(pool, owner, (client) => readCloudFile(client, owner, grant, path)),
      ).toMatchObject({ kind: 'read', content: 'line new', version: sha256('line new') });
      await finishRead();

      const finishSearch = replaceDuringGet('line end');
      expect(
        await withOwnerRead(pool, owner, (client) =>
          searchCloudFiles(client, owner, grant, '', 'line'),
        ),
      ).toMatchObject({
        kind: 'search',
        matches: [{ path, line: 1, text: 'line end', version: sha256('line end') }],
        failures: [],
      });
      await finishSearch();
      expect(
        (
          await db.pool.query(
            `SELECT COALESCE(SUM(byte_size) FILTER (WHERE status='committed'),0)::text AS committed_bytes,
                    COALESCE(SUM(byte_size) FILTER (WHERE status='pending'),0)::text AS pending_bytes,
                    COUNT(*) FILTER (WHERE status='committed')::int AS object_count
             FROM stored_objects WHERE owner_id=$1 AND status IN ('pending','committed')`,
            [owner],
          )
        ).rows,
      ).toEqual([{ committed_bytes: '8', pending_bytes: '0', object_count: 1 }]);
    } finally {
      globalThis.fetch = fetchBefore;
      if (savedLimit === undefined) delete process.env.MAX_STORAGE_BYTES_PER_OWNER;
      else process.env.MAX_STORAGE_BYTES_PER_OWNER = savedLimit;
      try {
        const { rows } = await db.pool.query<{ storage_key: string }>(
          'SELECT storage_key FROM stored_objects',
        );
        await Promise.all(rows.map(({ storage_key }) => storage.delete(storage_key)));
      } finally {
        await pool.end();
        await db.close();
      }
    }
  },
  30_000,
);
