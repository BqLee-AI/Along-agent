import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import type { HarnessR3Snapshot } from '../../src/platform/harness-contracts';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createHarnessSession } from '../../src/agent/runtime/session.js';
import type { ConversationDeps } from '../../src/agent/execution/contracts.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  createContextPolicy,
  decodeRunSnapshot,
  encodeRunSnapshot,
  readLatestRunSnapshotPayload,
  readRunSnapshotPayload,
  writeHarnessSnapshotWithinTransaction,
} from '../../src/features/conversations/public.js';
import { measureSdkContext } from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { createApp } from '../../src/http/app.js';
import { httpTestDeps } from '../helpers/http-app.js';
import { configureTestModel } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;
const configEnv = 'FEISHU_BOT_DOCX_CONFIG';
const secretEnv = 'TEST_PRIVATE_SNAPSHOT_BOT_SECRET';
const observationKeyEnv = 'TEST_PRIVATE_SNAPSHOT_OBSERVATION_KEY';
const url = `https://synthetic.feishu.cn/docx/${'A'.repeat(27)}`;
const appId = 'cli_123456789abc';

suite('private Harness snapshots', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  test('seals private checkpoint, pause and compact data; denies bad bindings and revoked grants', async () => {
    const priorEnv = new Map(
      [
        configEnv,
        secretEnv,
        observationKeyEnv,
        'APP_CREDENTIAL_KEYRING_FILE',
        'APP_CREDENTIAL_KEYRING_JSON',
      ].map((name) => [name, process.env[name]] as const),
    );
    const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
    const [conversationId, runId, legacyRunId, attemptId, legacyAttemptId, pauseId, messageId] =
      Array.from({ length: 7 }, () => randomUUID());
    const binding = { ownerId, conversationId, runId, attemptId };
    const grant = {
      kind: 'feishu-docx-bot/1',
      appId,
      url,
      sessionId,
      connectionId: randomUUID(),
      generation: randomUUID(),
      revision: randomUUID(),
    };
    const frozen = { execution_profile: 'compact-memory/1', execution_lifecycle: 'request-bound' };
    const legacy = { ...binding, runId: legacyRunId, attemptId: legacyAttemptId };
    const snapshot: HarnessR3Snapshot = {
      version: 4,
      original_manifest: { message_ids: [] },
      original_summary: null,
      context: {
        manifest: { message_ids: [] },
        summary: null,
        messages: [],
        input: { type: 'user', message_id: messageId, content: 'synthetic' },
      },
      tool_refs: [],
      next_call_no: 1,
      usage: { iterations: 0, tokens: 0 },
      waiting: null,
      native_state: {
        protected_messages: [],
        history_index: 0,
        units: [],
        hard_denied: '',
        closing_goal: false,
        pending_model: null,
      },
    };
    const pause = { ...binding, kind: 'pause' as const, id: pauseId };
    const continuation = { ...pause, kind: 'compact-snapshot' as const };
    const continuationContext = { ...pause, kind: 'compact-context' as const };
    const privateText = 'synthetic-private-snapshot';
    const large = { content: privateText + 'x'.repeat(800_000) };
    try {
      const configured = JSON.stringify({
        ownerId,
        appId,
        connectionId: grant.connectionId,
        revision: grant.revision,
        secretEnv,
        observationKeyEnv,
        documents: [url],
      });
      process.env[configEnv] = configured;
      process.env[secretEnv] = 'synthetic-test-secret';
      process.env[observationKeyEnv] = randomBytes(32).toString('base64');
      delete process.env.APP_CREDENTIAL_KEYRING_FILE;
      delete process.env.APP_CREDENTIAL_KEYRING_JSON;
      const stored = await withTransaction(db.pool, async (client) => {
        await createFixtureConversation(client, ownerId, { id: conversationId });
        await client.query(
          `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','synthetic')`,
          [messageId, ownerId, conversationId],
        );
        for (const [run, attempt, frozenContext] of [
          [runId, attemptId, { ...frozen, feishuDocx: grant }],
          [legacyRunId, legacyAttemptId, frozen],
        ] as const) {
          await client.query(
            `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
               budget_max_iterations,budget_max_tokens,execution,input_message_id,frozen_context)
             VALUES($1,$2,$3,'test','chat','paused',10,10000,'harness',$4,$5::jsonb)`,
            [run, ownerId, conversationId, messageId, JSON.stringify(frozenContext)],
          );
          await client.query(
            `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'done')`,
            [attempt, ownerId, run],
          );
        }
        await client.query(
          `INSERT INTO feishu_bot_connections(owner_id,attempt_id,expires_at,app_id,bot_name)
           VALUES($1,$2,now()+interval '1 day',$3,'synthetic')`,
          [ownerId, grant.generation, appId],
        );
        const checkpointId = await writeHarnessSnapshotWithinTransaction(
          client,
          binding,
          snapshot,
          'harness/v4',
        );
        const legacyId = await writeHarnessSnapshotWithinTransaction(
          client,
          legacy,
          snapshot,
          'harness/v4',
        );
        const raw = await client.query<{ id: string; payload: unknown }>(
          'SELECT id,payload FROM run_checkpoints WHERE id IN ($1,$2)',
          [checkpointId, legacyId],
        );
        expect(raw.rows.find(({ id }) => id === checkpointId)?.payload).toMatchObject({
          encoding: 'feishu-snapshot-aead/1',
        });
        expect(raw.rows.find(({ id }) => id === legacyId)?.payload).toEqual(snapshot);
        // Existing checkpoints must remain readable after switching new snapshots to v1.
        process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
          active: 'K2',
          keys: { K2: randomBytes(32).toString('base64') },
        });
        const sealedPause = await encodeRunSnapshot(client, pause, { content: privateText });
        const sealedSnapshot = await encodeRunSnapshot(client, continuation, large);
        const sealedContext = await encodeRunSnapshot(client, continuationContext, large);
        expect(sealedPause).not.toContain(privateText);
        expect(JSON.parse(sealedPause).ciphertext).toStartWith('v1:K2:');
        expect(sealedSnapshot).not.toContain(privateText);
        expect(sealedContext).not.toContain(privateText);
        expect(Buffer.byteLength(sealedSnapshot)).toBeGreaterThan(1024 * 1024);
        await client.query(
          `INSERT INTO harness_pauses(id,owner_id,conversation_id,run_id,attempt_id,idempotency_key,
             reason,purpose,resume_source,state,snapshot)
           VALUES($1,$2,$3,$4,$5,$1,'runtime','manual_compact','runtime','paused',$6::jsonb)`,
          [pauseId, ownerId, conversationId, runId, attemptId, sealedPause],
        );
        await client.query(
          `INSERT INTO conversation_compactions(owner_id,conversation_id,kind,run_id,attempt_id,pause_id,status,continuation_attempt_id,payload)
           VALUES($1,$2,'operation',$3,$4,$5,'pending',$4,$6::jsonb)`,
          [
            ownerId,
            conversationId,
            runId,
            attemptId,
            pauseId,
            JSON.stringify({
              call_started: false,
              usage_recorded: false,
              candidate_status: 'pending',
              candidate_saved_count: 0,
              candidate_failed_count: 0,
              continuation_snapshot: JSON.parse(sealedSnapshot),
              continuation_context: JSON.parse(sealedContext),
            }),
          ],
        );
        return { checkpointId, legacyId };
      });
      await withTransaction(db.pool, async (client) => {
        const {
          rows: [row],
        } = await client.query<{ pause: unknown; snapshot: unknown; context: unknown }>(
          `SELECT p.snapshot AS pause,c.payload->'continuation_snapshot' AS snapshot,c.payload->'continuation_context' AS context
           FROM harness_pauses p
           JOIN conversation_compactions c ON c.pause_id=p.id AND c.kind='operation' WHERE p.id=$1`,
          [pauseId],
        );
        expect(await readRunSnapshotPayload(client, binding, stored.checkpointId)).toEqual(
          snapshot,
        );
        expect(await readLatestRunSnapshotPayload(client, binding)).toEqual({ payload: snapshot });
        expect(await decodeRunSnapshot(client, pause, row!.pause)).toEqual({
          content: privateText,
        });
        expect(await decodeRunSnapshot(client, continuation, row!.snapshot)).toEqual(large);
        expect(await decodeRunSnapshot(client, continuationContext, row!.context)).toEqual(large);
        await expect(decodeRunSnapshot(client, continuationContext, row!.snapshot)).rejects.toThrow(
          'invalid private snapshot ciphertext',
        );
        await expect(
          decodeRunSnapshot(client, { ...pause, id: randomUUID() }, row!.pause),
        ).rejects.toThrow('invalid private snapshot ciphertext');
        await expect(decodeRunSnapshot(client, pause, { content: privateText })).rejects.toThrow(
          'invalid private snapshot encoding',
        );
        await expect(decodeRunSnapshot(client, pause, { encoding: 'future/1' })).rejects.toThrow(
          'invalid private snapshot encoding',
        );
      });
      const reader = await db.pool.connect();
      try {
        await reader.query('BEGIN READ ONLY');
        expect(await readRunSnapshotPayload(reader, legacy, stored.legacyId)).toEqual(snapshot);
        await expect(readRunSnapshotPayload(reader, binding, stored.checkpointId)).rejects.toThrow(
          'private snapshot authorization unavailable',
        );
      } finally {
        await reader.query('ROLLBACK');
        reader.release();
      }
      const readPrivate = () =>
        withTransaction(db.pool, (client) =>
          readRunSnapshotPayload(client, binding, stored.checkpointId),
        );
      delete process.env[configEnv];
      await expect(readPrivate()).rejects.toThrow('private snapshot authorization unavailable');
      expect(
        await withTransaction(db.pool, (client) =>
          readRunSnapshotPayload(client, legacy, stored.legacyId),
        ),
      ).toEqual(snapshot);
      process.env[configEnv] = configured;
      await db.pool.query('UPDATE feishu_bot_connections SET attempt_id=$1 WHERE owner_id=$2', [
        randomUUID(),
        ownerId,
      ]);
      await expect(readPrivate()).rejects.toThrow('private snapshot authorization unavailable');
      await db.pool.query('UPDATE feishu_bot_connections SET attempt_id=$1 WHERE owner_id=$2', [
        grant.generation,
        ownerId,
      ]);
      await db.pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
      await expect(readPrivate()).rejects.toThrow('private snapshot authorization unavailable');
    } finally {
      for (const [name, value] of priorEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test('missing only the observation key preserves public history and cancellation, but not private continuation', async () => {
    const priorEnv = new Map(
      ['APP_ORIGIN', configEnv, secretEnv, observationKeyEnv].map(
        (name) => [name, process.env[name]] as const,
      ),
    );
    const actor = await seedAdmittedSession(db.pool);
    const appId = 'cli_keylesssnapshot';
    const ownerId = actor.userId;
    const model = 'keyless-fixture';
    const delivered = 'Already delivered synthetic text.';
    const makeDeps = () =>
      ({
        pool: db.pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 10,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model }),
        },
        modelTransport: async () => ({
          measure: measureSdkContext,
          model: async function* () {
            yield { type: 'delta', delta: delivered };
            yield {
              type: 'complete',
              reply: { message: { content: delivered, tool_calls: [] }, usage: null },
            };
          },
        }),
      }) satisfies ConversationDeps;
    try {
      await configureTestModel(db.pool, ownerId, model);
      process.env.APP_ORIGIN = 'http://localhost:3000';
      process.env[configEnv] = JSON.stringify({
        ownerId,
        appId,
        connectionId: randomUUID(),
        revision: randomUUID(),
        secretEnv,
        observationKeyEnv,
        documents: [url],
      });
      process.env[secretEnv] = 'synthetic-test-secret';
      process.env[observationKeyEnv] = randomBytes(32).toString('base64');
      await db.pool.query(
        `INSERT INTO feishu_bot_connections(owner_id,attempt_id,expires_at,app_id,bot_name)
         VALUES($1,$2,now()+interval '1 day',$3,'synthetic')`,
        [ownerId, randomUUID(), appId],
      );
      const beforeRestart = makeDeps();
      async function admit(rawText: string) {
        const { context } = await startConversationRun(
          beforeRestart,
          ownerId,
          randomUUID(),
          {
            conversation_id: await createFixtureConversation(db.pool, ownerId),
            execution: 'harness',
            authorization_revision: 'delegation/1',
            raw_text: rawText,
          },
          null,
          actor.sessionId,
        );
        const userMessageId = context?.userMessageId;
        if (!context || !userMessageId) throw new Error('fixture Run unavailable');
        return { ...context, userMessageId };
      }
      async function park(rawText: string, privateRun: boolean) {
        const context = await admit(rawText);
        expect(Boolean(context.feishuDocx)).toBe(privateRun);
        const session = await createHarnessSession(
          beforeRestart,
          context,
          async () => true,
          new AbortController().signal,
        );
        try {
          expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
          const modelRef = randomUUID();
          let firstStep: unknown;
          await session.operations.startModel(
            {
              model_ref: modelRef,
              messages: [{ role: 'user', content: rawText }],
              remaining_tokens: context.maxTokens,
              max_output_tokens: 32,
            },
            (reply) => {
              firstStep = reply;
              return undefined;
            },
          );
          expect(firstStep).toEqual({ type: 'delta', delta: delivered });
          expect(await session.operations.emitDelta(delivered)).toEqual({ accepted: true });
          let nextStep: unknown;
          await session.operations.nextModel(modelRef, (reply) => {
            nextStep = reply;
            return undefined;
          });
          expect(nextStep).toMatchObject({ type: 'complete' });
          const { pause_id } = await requestConversationPause(
            beforeRestart,
            ownerId,
            context.conversationId,
            context.runId,
            { reason: 'user', purpose: 'none' },
            randomUUID(),
          );
          if (!context.r3Context) throw new Error('expected compact-memory/1 r3Context');
          expect(
            await session.operations.pausePoint({
              context: {
                version: 4,
                original_manifest: context.r3Context.manifest,
                original_summary: context.r3Context.summary
                  ? {
                      id: context.r3Context.summary.id,
                      revision: context.r3Context.summary.revision,
                    }
                  : null,
                context: context.r3Context,
                tool_refs: [],
                next_call_no: 1,
                usage: { iterations: 1, tokens: null },
                waiting: null,
                native_state: {
                  protected_messages: [],
                  history_index: 0,
                  units: [],
                  hard_denied: '',
                  closing_goal: false,
                  pending_model: null,
                },
              },
            }),
          ).toEqual({ paused: true });
          return { context, pause_id };
        } finally {
          await session.close();
        }
      }
      const privateRun = await park(`Read ${url}`, true);
      const ordinaryRun = await park('Ordinary request', false);

      const active = await admit(`Read ${url}`);
      const activeSession = await createHarnessSession(
        beforeRestart,
        active,
        async () => true,
        new AbortController().signal,
      );
      try {
        if (!active.r3Context) throw new Error('expected compact-memory/1 active r3Context');
        const usage = { iterations: 0, tokens: 0 };
        await activeSession.operations.writeSnapshot({
          version: 4,
          original_manifest: active.r3Context.manifest,
          original_summary: active.r3Context.summary
            ? { id: active.r3Context.summary.id, revision: active.r3Context.summary.revision }
            : null,
          context: active.r3Context,
          tool_refs: [],
          next_call_no: 1,
          usage,
          waiting: null,
          native_state: {
            protected_messages: [],
            history_index: 0,
            units: [],
            hard_denied: '',
            closing_goal: false,
            pending_model: null,
          },
        });
        delete process.env[observationKeyEnv];
        expect(
          await activeSession.operations.finish({
            outcome: 'cancelled',
            usage,
          }),
        ).toEqual({ accepted: true });
      } finally {
        await activeSession.close();
      }

      const restarted = makeDeps();
      const app = createApp(httpTestDeps(restarted));
      const request = (path: string, body?: unknown, key = randomUUID()) =>
        app.handle(
          new Request(`http://localhost:3000/api/v1/conversations${path}`, {
            headers: {
              cookie: `better-auth.session_token=${actor.token}`,
              'x-csrf-token': actor.csrfToken,
              'content-type': 'application/json',
              'idempotency-key': key,
            },
            ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
          }),
        );
      const { conversationId, runId } = privateRun.context;
      const path = `/${conversationId}/runs/${runId}`;
      const view = await request(path);
      expect(view.status).toBe(200);
      expect(await view.json()).toMatchObject({ data: { status: 'paused', attempt_no: 1 } });
      const key = randomUUID();
      const denied = await request(
        `${path}/actions/continue`,
        { pause_id: privateRun.pause_id },
        key,
      );
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
      const waiting = await db.pool.query(
        `SELECT p.state,
          (SELECT count(*)::int FROM run_attempts WHERE run_id=p.run_id) AS attempts,
          (SELECT count(*)::int FROM idempotency_keys WHERE scope='harness_pause_resume' AND ((payload->>'pause_id')=p.id::text OR idempotency_key=$2)) AS resumes
         FROM harness_pauses p WHERE p.id=$1`,
        [privateRun.pause_id, key],
      );
      expect(waiting.rows).toEqual([{ state: 'paused', attempts: 1, resumes: 0 }]);
      const cancel = await request(`${path}/actions/cancel`, { idempotency_key: randomUUID() });
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toMatchObject({ data: { status: 'cancelled', attempt_no: 1 } });
      const history = await request(`/${conversationId}?run_id=${runId}`);
      expect(history.status).toBe(200);
      expect(await history.json()).toMatchObject({
        data: {
          events: [
            { type: 'message.delta', payload: { delta: delivered } },
            { type: 'thread.cancelled' },
          ],
        },
      });

      const resumed = await continueConversationPause(
        restarted,
        ownerId,
        ordinaryRun.context.conversationId,
        ordinaryRun.context.runId,
        randomUUID(),
        { pause_id: ordinaryRun.pause_id },
        randomUUID(),
      );
      if (!resumed.context) throw new Error('ordinary continuation unavailable');
      const ordinary = await createHarnessSession(
        restarted,
        resumed.context,
        async () => true,
        new AbortController().signal,
      );
      try {
        expect(ordinary.start.snapshot?.usage).toEqual({ iterations: 1, tokens: null });
        expect(await ordinary.operations.pauseProbe({})).toEqual({ pending: false });
        expect(
          await ordinary.operations.finishGoal({
            usage: { iterations: 1, tokens: null },
            goal_result: {
              status: 'completed',
              outcomes: [
                { description: 'Ordinary request answered', status: 'achieved', receipt_refs: [] },
              ],
              clarification: null,
              answer: delivered,
            },
          }),
        ).toEqual({ accepted: true });
        const view = await request(`/${resumed.conversationId}/runs/${resumed.runId}`);
        expect(view.status).toBe(200);
        expect(await view.json()).toMatchObject({ data: { status: 'done', attempt_no: 2 } });
      } finally {
        await ordinary.close();
      }
    } finally {
      for (const [name, value] of priorEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }, 30_000);
});
