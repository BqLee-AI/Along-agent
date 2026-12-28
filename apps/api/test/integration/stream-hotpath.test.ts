// Issue #309 P1-A integration tests:
// - 200-delta bounded batch benchmark (checkpoint writes, cross-process PG NOTIFY wakeup, history fidelity)
// - Standalone approval suspend without new deltas wakes cross-process subscriber promptly
// - Real account_memory failed handoff preserves private masking & delayed NOTIFY blocks post-revocation disclosure
// - Slow consumer parked on sink.ready() disconnects immediately on revocation & aborted PG COMMIT discards hooks
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { HarnessR3Snapshot } from '../../src/platform/harness-contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { getRunView } from '../../src/agent/run/public.js';
import * as gateway from '../../src/agent/tools/gateway.js';
import { readRunContextSource } from '../../src/agent/tools/invocations/context-query.js';
import { SignalHub, notifyAuthRevoked } from '../../src/db/signal-hub.js';
import { onAfterCommit, withTransaction } from '../../src/db/transaction.js';
import {
  conversationMemorySources,
  createContextPolicy,
} from '../../src/features/conversations/public.js';
import { suspendRunWithinTransaction } from '../../src/features/conversations/run/attempt-facts.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { insertMessage } from '../../src/features/conversations/run/messages.js';
import { stagePrivateDisclosure } from '../../src/features/conversations/run/private-disclosure.js';
import { appendEvent } from '../../src/features/conversations/run/run-state.js';
import { writeAuthorizedBatch } from '../../src/features/conversations/run/stream-authorization.js';
import { subscribeRun } from '../../src/features/conversations/run-event-response.js';
import { createMemoryService, hasAccountMemoryForRun } from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const timeContext = loadTimeContext('fixture-v1');

async function readSseEvents(response: Response): Promise<ThreadEvent[]> {
  const events: ThreadEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx !== -1) {
      const chunk = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (chunk.startsWith('data: ')) {
        events.push(JSON.parse(chunk.slice(6)) as ThreadEvent);
      }
      idx = buf.indexOf('\n\n');
    }
  }
  return events;
}

(databaseUrl ? describe : describe.skip)(
  'P1-A stream hot-path batching and PG NOTIFY wakeup',
  () => {
    let db: IntegrationDatabase;

    beforeAll(async () => {
      db = await createIntegrationDatabase();
    }, 30_000);

    afterAll(async () => {
      await db?.close();
    });

    test('200-delta benchmark reduces run_checkpoints writes and wakes cross-process subscriber cleanly', async () => {
      const driver = createRunDriver(db.pool);
      const subscriberHub = new SignalHub(db.pool, { isolateLocalBus: true });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'Bench', timezoneId: 'Asia/Shanghai' };
        const { id: providerId } = await createProvider(db.pool, ownerId, 'Bench model');
        await updateProvider(db.pool, ownerId, providerId, {
          base_url: 'https://controlled-bench.invalid/v1',
        });
        const model = { provider_id: providerId, model_id: 'bench-200-delta' };
        await addModel(db.pool, ownerId, providerId, model.model_id);
        const conversationId = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });

        const chunk = '基准流式输出内容'; // 24 UTF-8 bytes
        const totalChunks = 200;
        const expected = chunk.repeat(totalChunks);

        const modelTransport: ModelTransportFactory = async () => ({
          measure: measureSdkContext,
          model: async function* (_req, _tools, _signal, authorize) {
            if (authorize) await authorize(() => {});
            for (let i = 0; i < totalChunks; i++) {
              yield { type: 'delta' as const, delta: chunk };
              await delay(2);
            }
            yield {
              type: 'complete' as const,
              reply: {
                message: {
                  content: expected,
                  tool_calls: [
                    {
                      id: 'goal-1',
                      type: 'function' as const,
                      function: {
                        name: 'finish_goal',
                        arguments: JSON.stringify({
                          status: 'completed',
                          outcomes: [
                            {
                              description: '输出基准流式文本',
                              status: 'achieved',
                              receipt_refs: [],
                            },
                          ],
                          clarification: null,
                          answer: expected,
                        }),
                      },
                    },
                  ],
                },
                usage: { total_tokens: 300 },
              },
            };
          },
        });

        const deps = {
          pool: db.pool,
          timeContext,
          runDriver: driver,
          harness: {
            maxIterations: 8,
            maxTokens: 16_384,
            contextPolicy: createContextPolicy({ model: model.model_id, completionCap: 2048 }),
          },
          modelTransport,
        };

        expect(await subscriberHub.ensureConnected()).toBe(true);
        const started = await startConversationRun(
          deps,
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            raw_text: '请输出基准文本',
            execution: 'harness',
            authorization_revision: 'delegation/1',
          },
          randomUUID(),
          sessionId,
        );
        expect('serverOwned' in started && started.serverOwned).toBe(true);

        const res = await subscribeRun(
          deps,
          actor,
          started.conversationId,
          started.runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: subscriberHub },
        );
        const streamed = await readSseEvents(res);

        const streamedText = streamed
          .filter((e) => e.type === 'message.delta')
          .map((e) => (e.payload as { delta: string }).delta)
          .join('');
        expect(streamedText).toBe(expected);
        expect(streamed.some((e) => e.type === 'thread.completed')).toBe(true);

        const deltaRows = await db.pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM run_checkpoints c
           JOIN run_attempts a ON a.id=c.attempt_id
           WHERE a.run_id=$1 AND c.kind='message.delta'`,
          [started.runId],
        );
        const deltaWriteCount = Number(deltaRows.rows[0]!.count);
        // 200 chunks * 24 bytes = 4800 bytes -> bounded batching writes far fewer than 200 rows.
        expect(deltaWriteCount).toBeGreaterThan(0);
        expect(deltaWriteCount).toBeLessThan(40);

        const persisted = await listRunEvents(db.pool, ownerId, started.runId);
        const persistedText = persisted
          .filter((e) => e.type === 'message.delta')
          .map((e) => (e.payload as { delta: string }).delta)
          .join('');
        expect(persistedText).toBe(expected);
        expect(subscriberHub.activeListenerCount).toBe(0);
      } finally {
        await subscriberHub.close();
        await driver.shutdown();
      }
    }, 30_000);

    test('cross-process PG NOTIFY wakes subscriber for standalone suspend without new deltas', async () => {
      const parked = Promise.withResolvers<void>();
      const subscriberHub = new SignalHub(db.pool, {
        isolateLocalBus: true,
        onWaitEntered: () => parked.resolve(),
      });
      let workspaceRoot: string | undefined;
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'Suspend', timezoneId: 'Asia/Shanghai' };
        await configureTestModel(db.pool, ownerId, 'suspend-notify-model');
        workspaceRoot = await mkdtemp(join(tmpdir(), 'along-stream-hotpath-'));
        await writeFile(join(workspaceRoot, 'brief.md'), 'Heading\nPENDING\n', { mode: 0o600 });
        const workspaceId = randomUUID();
        await configureWorkspaceRegistry([
          {
            workspace_id: workspaceId,
            label: 'Suspend Notify Doc',
            owner_id: ownerId,
            root: workspaceRoot,
            readable_paths: ['brief.md'],
            writable_paths: ['brief.md'],
          },
        ]);
        const conversationId = await createFixtureConversation(db.pool, ownerId);

        const deps = {
          pool: db.pool,
          timeContext,
          harness: {
            maxIterations: 8,
            maxTokens: 8_000,
            contextPolicy: createContextPolicy({
              model: 'suspend-notify-model',
              completionCap: 512,
            }),
          },
        };
        const started = await startConversationRun(
          deps,
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            execution: 'harness',
            authorization_revision: 'delegation/1',
            workspace_ids: [workspaceId],
            raw_text: '更新 brief.md 的待定项',
            confirmed_timezone: 'Asia/Shanghai',
            idempotency_key: randomUUID(),
          },
          null,
        );
        if (!started.context?.userMessageId || !started.context.r3Context)
          throw new Error('fixture context missing');
        const context = { ...started.context, userMessageId: started.context.userMessageId };
        const readArgs = { workspace_id: workspaceId, path: 'brief.md' };
        const readReserved = await gateway.reserveToolInvocation(db.pool, context, {
          callKey: 'harness/1',
          toolId: 'workspace_read',
          args: readArgs,
        });
        const readOutcome = await gateway.invokeTool(db.pool, context, {
          invocationId: readReserved.invocationId,
          toolId: 'workspace_read',
          args: readArgs,
        });
        expect(readOutcome.status).toBe('ok');
        const toolArgs = {
          read_invocation_id: readReserved.invocationId,
          change: { kind: 'literal' as const, old_text: 'PENDING', new_text: 'DONE' },
        };
        const reserved = await gateway.reserveToolInvocation(db.pool, context, {
          callKey: 'harness/2',
          toolId: 'workspace_propose_replace',
          args: toolArgs,
        });
        const outcome = await gateway.invokeTool(db.pool, context, {
          invocationId: reserved.invocationId,
          toolId: 'workspace_propose_replace',
          args: toolArgs,
        });
        expect(outcome.status).toBe('ok');
        if (outcome.status !== 'ok' || outcome.result.kind !== 'document_approval') {
          throw new Error('expected document_approval outcome from workspace_propose_replace');
        }
        const approvalId = outcome.result.approval.approval_id;

        const units = await withTransaction(db.pool, async (client) => {
          const result: HarnessR3Snapshot['native_state']['units'] = [];
          for (const invocationId of [readReserved.invocationId, reserved.invocationId]) {
            const observation = await readRunContextSource(client, context, invocationId, 'full');
            result.push({
              observation,
              entries: [{ role: 'user', content: JSON.stringify(observation) }],
              seen: true,
              projected: false,
            });
          }
          return result;
        });
        const checkpointId = randomUUID();
        const snapshot: HarnessR3Snapshot = {
          version: 4,
          original_manifest: started.context.r3Context.manifest,
          original_summary: started.context.r3Context.summary
            ? {
                id: started.context.r3Context.summary.id,
                revision: started.context.r3Context.summary.revision,
              }
            : null,
          context: started.context.r3Context,
          tool_refs: [readReserved.invocationId, reserved.invocationId],
          next_call_no: 3,
          usage: { iterations: 2, tokens: null },
          waiting: { invocation_id: reserved.invocationId, approval_id: approvalId },
          native_state: {
            protected_messages: [],
            history_index: 0,
            units,
            hard_denied: '',
            closing_goal: false,
            pending_model: null,
          },
        };
        await withTransaction(db.pool, async (client) => {
          await appendEvent(
            client,
            {
              ownerId,
              conversationId,
              runId: context.runId,
              attemptId: context.attemptId,
              requestId: randomUUID(),
            },
            'thread.started',
            {
              conversation_id: conversationId,
              run_id: context.runId,
              stream_protocol_version: 'v2',
              ruleset_id: timeContext.ruleset_id,
              tzdb_version: timeContext.tzdb_version,
              authorization_revision: 'delegation/1',
              execution_lifecycle: 'server-owned',
            },
          );
          await client.query(
            `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,payload,stream_protocol_version)
             VALUES($1,$2,$3,(SELECT COALESCE(max(seq),0)::int+1 FROM run_checkpoints WHERE attempt_id=$3),
               'harness_snapshot',$4::jsonb,'harness/v4')`,
            [checkpointId, ownerId, context.attemptId, JSON.stringify(snapshot)],
          );
        });

        expect(await subscriberHub.ensureConnected()).toBe(true);
        const res = await subscribeRun(
          deps,
          actor,
          conversationId,
          context.runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: subscriberHub },
        );

        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        const firstChunk = await reader.read();
        expect(firstChunk.done).toBe(false);
        expect(decoder.decode(firstChunk.value)).toContain('thread.started');

        // Deterministically wait until the producer has completed `getRunView()` (seeing
        // `running`) and actually parked inside `runSub.wait()` with a healthy LISTEN channel.
        await parked.promise;
        expect(subscriberHub.isConnected()).toBe(true);
        const endReading = reader.read();

        // Suspend in an independent remote transaction without appending any new visible event.
        const suspendAt = performance.now();
        await withTransaction(db.pool, async (client) => {
          await suspendRunWithinTransaction(
            client,
            { ownerId, conversationId, runId: context.runId, attemptId: context.attemptId },
            { checkpointId, invocationId: reserved.invocationId, approvalId },
          );
        });

        const endChunk = await endReading;
        const elapsed = performance.now() - suspendAt;
        expect(endChunk.done).toBe(true);
        // Strictly below both the 30s connected fallback AND the 2s disconnected fallback,
        // proving wakeup came from cross-process PostgreSQL NOTIFY.
        expect(elapsed).toBeLessThan(1_500);
        expect(subscriberHub.activeListenerCount).toBe(0);

        const finalView = await getRunView(
          deps,
          ownerId,
          conversationId,
          context.runId,
          false,
          sessionId,
        );
        expect(finalView).toMatchObject({
          status: 'suspended_approval',
          waiting: { invocation_id: reserved.invocationId, approval_id: approvalId },
        });
      } finally {
        await configureWorkspaceRegistry([]);
        if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
        await subscriberHub.close();
      }
    }, 30_000);

    test('delayed NOTIFY blocks post-revocation disclosure and failed handoff preserves private masking', async () => {
      const delayedHub = new SignalHub(db.pool, { isolateLocalBus: true });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'Memory', timezoneId: 'Asia/Shanghai' };
        const { id: providerId } = await createProvider(db.pool, ownerId, 'Memory model');
        await updateProvider(db.pool, ownerId, providerId, {
          base_url: 'https://controlled-mem.invalid/v1',
        });
        const model = { provider_id: providerId, model_id: 'mem-fixture' };
        await addModel(db.pool, ownerId, providerId, model.model_id);
        const conversationId = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });

        const { account } = createMemoryService({
          pool: db.pool,
          sources: conversationMemorySources,
        });
        await account.saveSettings(ownerId, {
          expectedRevision: 0,
          chat: false,
          office: false,
          model,
        });
        await account.create(ownerId, randomUUID(), {
          category: 'preference',
          title: '客户演示',
          scope: '客户演示',
          summary: '合成演示资料：用青绿色图表对照两个版本。',
        });

        const deps = {
          pool: db.pool,
          timeContext,
          harness: {
            maxIterations: 8,
            maxTokens: 8_000,
            contextPolicy: createContextPolicy({ model: model.model_id, completionCap: 512 }),
          },
        };
        // Exact advice phrasing triggers freezeAccountMemoryForRun on admission.
        const runStarted = await startConversationRun(
          deps,
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            raw_text: '客户演示怎么开头？',
            execution: 'harness',
            authorization_revision: 'delegation/1',
          },
          randomUUID(),
          sessionId,
        );
        const runId = runStarted.runId;
        const memoryFrozen = await withTransaction(db.pool, (client) =>
          hasAccountMemoryForRun(client, { ownerId, runId }),
        );
        expect(memoryFrozen).toBe(true);

        const attemptRow = await db.pool.query<{ id: string }>(
          'SELECT id FROM run_attempts WHERE run_id=$1 ORDER BY attempt_no DESC LIMIT 1',
          [runId],
        );
        const attemptId = attemptRow.rows[0]!.id;
        let deltaEvent!: ThreadEvent;
        await withTransaction(db.pool, async (client) => {
          await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'thread.started',
            {
              conversation_id: conversationId,
              run_id: runId,
              stream_protocol_version: 'v2',
              ruleset_id: timeContext.ruleset_id,
              tzdb_version: timeContext.tzdb_version,
              authorization_revision: 'delegation/1',
              execution_lifecycle: 'server-owned',
            },
          );
          deltaEvent = await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'message.delta',
            { conversation_id: conversationId, run_id: runId, delta: '机密片段' },
          );
          await stagePrivateDisclosure(client, deltaEvent, 'account_memory');
        });

        // 1) Even when account_memory is genuinely authorized, a failed synchronous handoff
        // (`writeBatch` returns false) must invoke the sink once and keep the masking row intact.
        let sinkCalls = 0;
        const handedOff = await writeAuthorizedBatch(
          db.pool,
          ownerId,
          async () => {
            sinkCalls++;
            return false;
          },
          [deltaEvent],
          sessionId,
        );
        expect(sinkCalls).toBe(1);
        expect(handedOff).toBe(false);
        const stillMasked = await db.pool.query(
          'SELECT 1 FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq=$2',
          [runId, deltaEvent.seq],
        );
        expect(stillMasked.rowCount).toBe(1);

        // 2) Wire delayedHub into real subscribeRun and hold PG NOTIFY behind a deterministic
        // barrier: read `thread.started`, commit session revocation while NOTIFY stays held,
        // and verify delivery transaction blocks disclosure BEFORE NOTIFY is ever released.
        expect(await delayedHub.ensureConnected()).toBe(true);
        const response = await subscribeRun(
          deps,
          actor,
          conversationId,
          runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: delayedHub },
        );
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        const first = await reader.read();
        expect(first.done).toBe(false);
        const firstText = decoder.decode(first.value);
        expect(firstText).toContain('thread.started');
        expect(firstText).not.toContain('机密片段');

        const releaseNotify = delayedHub.holdNotifications();
        try {
          await withTransaction(db.pool, async (client) => {
            await client.query(
              'UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND user_id=$2',
              [sessionId, ownerId],
            );
            await notifyAuthRevoked(client, { ownerId, sessionId });
          });

          // Resume reading while PG NOTIFY is STILL held behind the deterministic barrier.
          const afterRevoke = await reader.read();
          expect(afterRevoke.done).toBe(true);
          // Wait briefly for the PG NOTIFY packet to land in the hold queue, confirming
          // delivery rejection succeeded strictly BEFORE the notification was dispatched.
          const notifyDeadline = Date.now() + 1_500;
          while (delayedHub.heldNotificationCount === 0 && Date.now() < notifyDeadline) {
            await delay(10);
          }
          expect(delayedHub.heldNotificationCount).toBeGreaterThanOrEqual(1);
          const remainingMask = await db.pool.query(
            'SELECT 1 FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq=$2',
            [runId, deltaEvent.seq],
          );
          expect(remainingMask.rowCount).toBe(1);
          expect(delayedHub.activeListenerCount).toBe(0);
        } finally {
          releaseNotify();
        }
      } finally {
        await delayedHub.close();
      }
    }, 30_000);

    test('slow consumer parked on sink.ready() disconnects promptly on revocation and aborted PG COMMIT discards afterCommit', async () => {
      const hub = new SignalHub(db.pool, { isolateLocalBus: true });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'Slow', timezoneId: 'Asia/Shanghai' };
        const conversationId = await createFixtureConversation(db.pool, ownerId);
        const runId = randomUUID();
        const attemptId = randomUUID();

        await withTransaction(db.pool, async (client) => {
          const inputMessageId = await insertMessage(client, {
            ownerId,
            conversationId,
            role: 'user',
            content: 'slow consumer check',
            requestId: randomUUID(),
          });
          await client.query(
            `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
             VALUES($1,$2,$3,'rev-1','chat','running',8,4096,'harness','[]'::jsonb,
               '{"execution_lifecycle":"server-owned"}'::jsonb,$4)`,
            [runId, ownerId, conversationId, inputMessageId],
          );
          await client.query(
            `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'running')`,
            [attemptId, ownerId, runId],
          );
          await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'thread.started',
            {
              conversation_id: conversationId,
              run_id: runId,
              stream_protocol_version: 'v2',
              ruleset_id: timeContext.ruleset_id,
              tzdb_version: timeContext.tzdb_version,
              authorization_revision: 'delegation/1',
              execution_lifecycle: 'server-owned',
            },
          );
          await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'message.delta',
            { conversation_id: conversationId, run_id: runId, delta: 'pending-for-slow-reader' },
          );
        });

        expect(await hub.ensureConnected()).toBe(true);
        const response = await subscribeRun(
          { pool: db.pool, timeContext },
          actor,
          conversationId,
          runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: hub },
        );
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        // Stop pulling! Producer now parks on `waitUntilReadyOrRevoked()` for the second batch.
        await delay(60);
        expect(hub.activeListenerCount).toBeGreaterThan(0);

        const revokeAt = performance.now();
        await withTransaction(db.pool, async (client) => {
          await client.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND user_id=$2',
            [sessionId, ownerId],
          );
          await notifyAuthRevoked(client, { ownerId, sessionId });
        });

        // Hub handles must unregister promptly WITHOUT the slow client ever reading again.
        const deadline = Date.now() + 3_000;
        while (hub.activeListenerCount > 0 && Date.now() < deadline) {
          await delay(20);
        }
        expect(hub.activeListenerCount).toBe(0);
        expect(performance.now() - revokeAt).toBeLessThan(3_000);

        // Server-owned Run must remain running (ordinary session revocation never cancels Run).
        const runStatus = await db.pool.query<{ status: string }>(
          'SELECT status FROM agent_runs WHERE id=$1',
          [runId],
        );
        expect(runStatus.rows[0]?.status).toBe('running');
        await reader.cancel();

        // Real PG aborted transaction: swallowing a SQL error causes COMMIT to return ROLLBACK,
        // so commitTransaction must reject and never fire onAfterCommit hooks.
        let afterCommitFired = false;
        await expect(
          withTransaction(db.pool, async (client) => {
            onAfterCommit(client, () => {
              afterCommitFired = true;
            });
            try {
              await client.query('SELECT 1 / 0');
            } catch {
              // Swallow SQL error so transaction enters aborted state before COMMIT.
            }
          }),
        ).rejects.toThrow('aborted before commit');
        expect(afterCommitFired).toBe(false);
      } finally {
        await hub.close();
      }
    }, 30_000);

    test('slow consumer parked on sink.ready() disconnects within disconnected fallback when LISTEN stays down', async () => {
      const hub = new SignalHub(db.pool, { isolateLocalBus: true });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'SlowDrop', timezoneId: 'Asia/Shanghai' };
        const conversationId = await createFixtureConversation(db.pool, ownerId);
        const runId = randomUUID();
        const attemptId = randomUUID();

        await withTransaction(db.pool, async (client) => {
          const inputMessageId = await insertMessage(client, {
            ownerId,
            conversationId,
            role: 'user',
            content: 'slow consumer disconnected LISTEN check',
            requestId: randomUUID(),
          });
          await client.query(
            `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
             VALUES($1,$2,$3,'rev-1','chat','running',8,4096,'harness','[]'::jsonb,
               '{"execution_lifecycle":"server-owned"}'::jsonb,$4)`,
            [runId, ownerId, conversationId, inputMessageId],
          );
          await client.query(
            `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'running')`,
            [attemptId, ownerId, runId],
          );
          await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'thread.started',
            {
              conversation_id: conversationId,
              run_id: runId,
              stream_protocol_version: 'v2',
              ruleset_id: timeContext.ruleset_id,
              tzdb_version: timeContext.tzdb_version,
              authorization_revision: 'delegation/1',
              execution_lifecycle: 'server-owned',
            },
          );
          await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'message.delta',
            { conversation_id: conversationId, run_id: runId, delta: 'pending-during-drop' },
          );
        });

        expect(await hub.ensureConnected()).toBe(true);
        const response = await subscribeRun(
          { pool: db.pool, timeContext },
          actor,
          conversationId,
          runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: hub, disconnectedFallbackMs: 200 },
        );
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        // Client stops pulling; producer parks on waitUntilReadyOrRevoked() for batch #2.
        await delay(60);
        expect(hub.activeListenerCount).toBeGreaterThan(0);

        // Drop LISTEN and keep reconnect paused so remote NOTIFY cannot arrive.
        hub.simulateDisconnect({ pauseReconnect: true });
        expect(hub.isConnected()).toBe(false);

        const revokeAt = performance.now();
        await withTransaction(db.pool, async (client) => {
          await client.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND user_id=$2',
            [sessionId, ownerId],
          );
          await notifyAuthRevoked(client, { ownerId, sessionId });
        });

        // Without the client ever pulling again, disconnected fallback must detect revocation
        // and unregister all Hub handles promptly while keeping the server-owned Run running.
        const deadline = Date.now() + 2_000;
        while (hub.activeListenerCount > 0 && Date.now() < deadline) {
          await delay(20);
        }
        expect(hub.activeListenerCount).toBe(0);
        expect(performance.now() - revokeAt).toBeLessThan(1_500);

        const runStatus = await db.pool.query<{ status: string }>(
          'SELECT status FROM agent_runs WHERE id=$1',
          [runId],
        );
        expect(runStatus.rows[0]?.status).toBe('running');
        await reader.cancel();
      } finally {
        await hub.close();
      }
    }, 30_000);
  },
);
