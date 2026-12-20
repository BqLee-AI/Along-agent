import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  insertBrowserArtifact,
  readBrowserArtifact,
  readBrowserView,
} from '../../src/features/conversations/browser-use.js';
import {
  addModel,
  createProvider,
  readModelGrantRevision,
  resolveSelection,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import { createOfficeLearning } from '../../src/features/office-connectors/public.js';
import { createProactiveService } from '../../src/features/proactive-service/public.js';
import { publishDecisions } from '../../src/features/proactive-service/publish.js';
import type { BoundDecision } from '../../src/features/proactive-service/grounding.js';
import type {
  Matter,
  ServiceSettings,
  Snapshot,
} from '../../src/features/proactive-service/model.js';
import { currentSettingsSql } from '../../src/features/proactive-service/store.js';
import {
  createStandingAuthority,
  type AuthoritySnapshot,
} from '../../src/features/standing-tasks/authority.js';
import { downloadDraft, saveDraft } from '../../src/features/standing-tasks/delivery.js';
import { listOwnerRuns } from '../../src/features/standing-tasks/projection.js';
import type { Run, Task } from '../../src/features/standing-tasks/store.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { configuredStorage } from '../../src/platform/object-storage/index.js';
import { createFixtureConversation, seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const storage = configuredStorage();
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const oldBytes = Buffer.from('旧版草稿\r\n');
const newBytes = Buffer.from('新版草稿\n');

(databaseUrl && storage ? describe : describe.skip)(
  'object storage: legacy and object-backed private artifacts',
  () => {
    let db: IntegrationDatabase;
    beforeAll(async () => {
      db = await createIntegrationDatabase();
    });
    afterAll(async () => {
      if (!db) return;
      try {
        const { rows } = await db.pool.query<{ storage_key: string }>(
          'SELECT storage_key FROM stored_objects',
        );
        for (const row of rows) await storage!.delete(row.storage_key);
      } finally {
        await db.close();
      }
    });

    async function actor() {
      const { userId, sessionId } = await seedAdmittedSession(db.pool);
      return { ownerId: userId, sessionId, displayName: 'Seed User', timezoneId: 'Asia/Shanghai' };
    }

    test('browser list and accepted download preserve both byte sources and owner boundary', async () => {
      const owner = await actor();
      const other = await actor();
      const conversationId = await createFixtureConversation(db.pool, owner.ownerId);
      const runId = randomUUID();
      const messageId = randomUUID();
      const attemptId = randomUUID();
      await db.pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','browser task')`,
        [messageId, owner.ownerId, conversationId],
      );
      await db.pool.query(
        `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
       SELECT $1,owner_id,id,'fixture','chat','cancelled',10,8000,'harness','["browser_use"]',
         jsonb_build_object('authorization_revision','delegation/1','personalBot',jsonb_build_object('id',bot_id),'browserUse','{}'::jsonb),$3
       FROM conversations WHERE id=$2`,
        [runId, conversationId, messageId],
      );
      await db.pool.query(
        `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'done')`,
        [attemptId, owner.ownerId, runId],
      );
      const files = await withOwnerTransaction(db.pool, owner.ownerId, async (client) => {
        const files = [];
        for (const [name, bytes, legacy] of [
          ['old.txt', oldBytes, true],
          ['new.txt', newBytes, false],
        ] as const) {
          const invocationId = randomUUID();
          await client.query(
            `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
           VALUES($1,$2,$3,$4,$1::uuid::text,$5,'fixture','browser_use',repeat('a',64),1,'local','{}')`,
            [invocationId, owner.ownerId, conversationId, runId, attemptId],
          );
          let file: { id: string; name: string };
          if (legacy) {
            file = { id: randomUUID(), name };
            await client.query(
              'INSERT INTO browser_use_artifacts(file_id,invocation_id,name,content) VALUES($1,$2,$3,$4)',
              [file.id, invocationId, name, bytes],
            );
          } else {
            file = await insertBrowserArtifact(
              db.pool,
              client,
              { ownerId: owner.ownerId, conversationId, runId, invocationId },
              { name, bytesBase64: bytes.toString('base64') },
            );
          }
          await client.query(
            `UPDATE tool_invocations SET state='completed',outcome_kind='success',result_version=1,
           accepted_result=$2,accepted_attempt_id=$3,accepted_request_id='fixture',accepted_at=clock_timestamp() WHERE invocation_id=$1`,
            [
              invocationId,
              { status: 'ok', result: { kind: 'browser_use', result: { kind: 'action' }, file } },
              attemptId,
            ],
          );
          files.push(file);
        }
        return files;
      });
      const [legacy, current] = files;
      expect((await readBrowserView(db.pool, owner, runId)).files).toEqual(files);
      expect(await readBrowserArtifact(db.pool, owner, runId, legacy!.id)).toEqual({
        name: legacy!.name,
        content: oldBytes,
      });
      expect(await readBrowserArtifact(db.pool, owner, runId, current!.id)).toEqual({
        name: current!.name,
        content: newBytes,
      });
      await expect(readBrowserArtifact(db.pool, other, runId, current!.id)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      const {
        rows: [row],
      } = await db.pool.query(
        `SELECT f.content,o.category,o.bound FROM browser_use_artifacts f JOIN stored_objects o ON o.id=f.object_id WHERE f.file_id=$1`,
        [current!.id],
      );
      expect(row).toEqual({ content: null, category: 'browser_artifact', bound: true });
    });

    test('proactive publication preserves legacy downloads and replaces the current revision with object bytes', async () => {
      const owner = await actor();
      const other = await actor();
      const conversation = await createFixtureConversation(db.pool, owner.ownerId);
      const binding = { provider_id: randomUUID(), version_id: randomUUID(), model_id: 'fixture' };
      const snapshot: Snapshot = {
        binding,
        refs: [],
        memory: null,
        botRevisions: [],
        officeStamps: {},
      };
      const policy = {
        enabled: true,
        document: true,
        calendar: false,
        memory: false,
        draft: true,
        channel: 'along',
        ordinary: 'silent',
      };
      await db.pool.query(
        'INSERT INTO proactive_service_settings(owner_id,binding,policy,enabled) VALUES($1,$2,$3,true)',
        [owner.ownerId, binding, policy],
      );
      const matterId = randomUUID();
      await db.pool.query(
        `INSERT INTO proactive_matters(owner_id,id,anchor_source_id,matter_key,bot_id,conversation_id,status,consent_id,visibility,draft_revision,result)
       SELECT c.owner_id,$2,'fixture-source','fixture-draft',c.bot_id,c.id,'open',s.consent_id,'silent',1,$3
       FROM conversations c JOIN proactive_service_settings s USING(owner_id) WHERE c.id=$1`,
        [
          conversation,
          matterId,
          { title: '旧稿', summary: '旧稿', whyNow: '', citations: [], waitingFor: null, snapshot },
        ],
      );
      await db.pool.query(
        'INSERT INTO proactive_drafts(owner_id,matter_id,revision,content,digest) VALUES($1,$2,1,$3,$4)',
        [owner.ownerId, matterId, oldBytes, digest(oldBytes)],
      );
      const service = createProactiveService(db.pool, undefined, {
        readBinding: async () => binding,
      });
      expect(await service.download(owner, matterId, 1)).toBe(oldBytes.toString());
      await withOwnerTransaction(db.pool, owner.ownerId, async (client) => {
        const {
          rows: [settings],
        } = await client.query<ServiceSettings>(currentSettingsSql, [owner.ownerId]);
        const {
          rows: [previous],
        } = await client.query<Matter>(
          'SELECT * FROM proactive_matters WHERE owner_id=$1 AND id=$2',
          [owner.ownerId, matterId],
        );
        const decision: BoundDecision = {
          anchor: previous!.anchor_source_id,
          key: previous!.matter_key,
          botId: previous!.bot_id,
          target: previous!,
          decision: {
            action: 'prepare',
            title: '新稿',
            whyNow: '',
            summary: '新稿',
            delivery: 'silent',
            affectsDeadline: false,
            material: true,
            deadline: null,
            reviewAt: null,
            waitingFor: null,
            draft: newBytes.toString(),
            citations: [],
          },
          citations: [
            {
              sourceId: 'fixture-source',
              paragraph: 'p1',
              quote: '核对',
              title: '资料',
              url: null,
              version: 'v1',
              observedAt: new Date().toISOString(),
              modifiedAt: null,
            },
          ],
        };
        // A batch's second reservation cannot wait on the first finalization's usage lock.
        await publishDecisions(undefined, db.pool, client, settings!, {
          decisions: [decision, { ...decision, key: 'fixture-draft-two', target: undefined }],
          ordinary: 'silent',
          interruptWhen: undefined,
          snapshot,
        });
      });
      const text =
        '# 新稿\n\n' +
        newBytes.toString() +
        '\n\n## 核对依据\n\n- 资料 · 版本 v1 · 段落 p1：核对\n';
      expect(await service.download(owner, matterId, 2)).toBe(text);
      const {
        rows: [second],
      } = await db.pool.query<{ id: string }>(
        "SELECT id FROM proactive_matters WHERE owner_id=$1 AND matter_key='fixture-draft-two'",
        [owner.ownerId],
      );
      expect(await service.download(owner, second!.id, 1)).toBe(text);
      expect(
        (
          await db.pool.query(
            'SELECT committed_bytes,pending_bytes,object_count FROM owner_storage_usage WHERE owner_id=$1',
            [owner.ownerId],
          )
        ).rows,
      ).toEqual([
        {
          committed_bytes: String(2 * Buffer.byteLength(text)),
          pending_bytes: '0',
          object_count: 2,
        },
      ]);
      expect(await service.readConversation(owner, conversation)).toMatchObject({
        availability: 'available',
        draftRevision: 2,
      });
      await expect(service.download(owner, matterId, 1)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      await expect(service.download(other, matterId, 2)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      const {
        rows: [row],
      } = await db.pool.query(
        `SELECT d.content,d.digest,o.category,o.bound FROM proactive_drafts d JOIN stored_objects o ON o.id=d.object_id
       WHERE d.owner_id=$1 AND d.matter_id=$2 AND d.revision=2`,
        [owner.ownerId, matterId],
      );
      expect(row).toEqual({
        content: null,
        digest: digest(Buffer.from(text)),
        category: 'proactive_draft',
        bound: true,
      });
      await db.pool.query(
        'UPDATE proactive_drafts SET digest=$3 WHERE owner_id=$1 AND matter_id=$2 AND revision=2',
        [owner.ownerId, matterId, digest(oldBytes)],
      );
      await expect(service.download(owner, matterId, 2)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
    });

    test('standing run projections and downloads include old and newly saved drafts', async () => {
      const owner = await actor();
      const other = await actor();
      const botId = await seedPersonalBot(db.pool, owner.ownerId);
      const { id: provider_id } = await createProvider(db.pool, owner.ownerId, 'standing fixture');
      const model_id = 'fixture';
      await updateProvider(db.pool, owner.ownerId, provider_id, {
        base_url: 'https://inference.example.test/v1',
      });
      await addModel(db.pool, owner.ownerId, provider_id, model_id);
      const epoch = randomUUID();
      const proof = { office: [] };
      const taskId = randomUUID();
      const runs = await withOwnerTransaction(db.pool, owner.ownerId, async (client) => {
        const { version_id } = await resolveSelection(client, owner.ownerId, {
          provider_id,
          model_id,
        });
        const destination = { provider_id, model_id, version_id };
        await client.query(
          'INSERT INTO account_memory_settings(owner_id,binding,binding_epoch) VALUES($1,$2,$3)',
          [owner.ownerId, destination, epoch],
        );
        const authority: AuthoritySnapshot = {
          botId,
          botRevision: 1,
          botName: 'Fixture Bot',
          destination,
          destinationEpoch: epoch,
          modelGrantRevision: (await readModelGrantRevision(client, owner.ownerId, destination))!,
          wechatBindingId: null,
          memory: [],
          office: [],
        };
        const {
          rows: [task],
        } = await client.query<Task>(
          `INSERT INTO standing_tasks(owner_id,id,status,definition,authority) VALUES($1,$2,'paused',$3,$4) RETURNING *`,
          [owner.ownerId, taskId, { title: 'Fixture task', delivery: 'conversation' }, authority],
        );
        const ids = [];
        for (const legacy of [true, false]) {
          const runId = randomUUID();
          const {
            rows: [run],
          } = await client.query<Run>(
            `INSERT INTO standing_task_runs(owner_id,id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at)
           VALUES($1,$2,$3,1,1,'trial',now()+interval '1 hour',now()) RETURNING *`,
            [owner.ownerId, runId, taskId],
          );
          await client.query(
            "INSERT INTO standing_task_results(owner_id,run_id,status,basis,recorded_at) VALUES($1,$2,'draft',$3,now())",
            [owner.ownerId, runId, digest(newBytes)],
          );
          if (legacy) {
            await client.query(
              'INSERT INTO standing_task_drafts(owner_id,run_id,content,digest,authority,proof) VALUES($1,$2,$3,$4,$5,$6)',
              [owner.ownerId, runId, oldBytes, digest(oldBytes), authority, proof],
            );
          } else {
            await saveDraft(
              db.pool,
              client,
              task!,
              run!,
              proof,
              newBytes.toString(),
              loadTimeContext('fixture-v1'),
              new Date(),
            );
          }
          ids.push(runId);
        }
        return ids;
      });
      const [legacy, current] = runs;
      const authority = createStandingAuthority(db.pool, createOfficeLearning(db.pool));
      const deps = { pool: db.pool, authority };
      expect(await downloadDraft(deps, owner, taskId, legacy!)).toBe(oldBytes.toString());
      expect(await downloadDraft(deps, owner, taskId, current!)).toBe(newBytes.toString());
      const projection = await listOwnerRuns(db.pool, authority, owner, taskId);
      expect(
        projection
          .map(({ id, draftAvailable }) => ({ id, draftAvailable }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      ).toEqual(
        runs.map((id) => ({ id, draftAvailable: true })).sort((a, b) => a.id.localeCompare(b.id)),
      );
      await expect(downloadDraft(deps, other, taskId, current!)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      const {
        rows: [row],
      } = await db.pool.query(
        `SELECT d.content,d.digest,o.category,o.bound FROM standing_task_drafts d JOIN stored_objects o ON o.id=d.object_id WHERE d.owner_id=$1 AND d.run_id=$2`,
        [owner.ownerId, current],
      );
      expect(row).toEqual({
        content: null,
        digest: digest(newBytes),
        category: 'standing_draft',
        bound: true,
      });
      // Replace both storage facts consistently. The append-only draft still
      // pins the original digest, so verifying just the object must not suffice.
      const replacement = digest(oldBytes).toString('hex');
      const changed = await db.pool.query<{ storage_key: string }>(
        `UPDATE stored_objects SET sha256=$3,byte_size=$4 WHERE owner_id=$1
         AND id=(SELECT object_id FROM standing_task_drafts WHERE owner_id=$1 AND run_id=$2)
         RETURNING storage_key`,
        [owner.ownerId, current, replacement, oldBytes.length],
      );
      await storage!.put(changed.rows[0]!.storage_key, oldBytes, 'text/markdown', replacement);
      await expect(downloadDraft(deps, owner, taskId, current!)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
    });
  },
);
