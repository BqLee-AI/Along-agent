// Issue #309 P1-B integration tests:
// - Post-commit cancellation & owner-deactivation abort via PG NOTIFY; rolled-back cancel and
//   ordinary sign-out never kill server-owned Runs
// - WakeablePoller wakes on RunDriver slot release, createFirstBotConversation PG NOTIFY,
//   releaseBotOpening positive-delay retry PG NOTIFY, and enqueueDueFollowups atomic PG NOTIFY
// - Real startWorkerLoop isolated receivePool delivers notifications under max:1 main pool
//   without receive lock-ring deadlock, and /readyz fails fast within deadline under saturation
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, type Notification } from 'pg';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { cancelConversationRun, getRunView } from '../../src/agent/run/public.js';
import { createPool } from '../../src/db/pool.js';
import {
  SignalHub,
  notifyAuthRevoked,
  notifyOwnerDisabled,
  notifyRunCancelled,
} from '../../src/db/signal-hub.js';
import { withTransaction } from '../../src/db/transaction.js';
import { confirmApproval, getApprovalDetail } from '../../src/features/approvals/public.js';
import {
  claimBotOpenings,
  createFirstBotConversation,
  releaseBotOpening,
} from '../../src/features/conversations/first-conversation.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { enqueueDueFollowups } from '../../src/features/followups/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { getTaskDetail, runSchedulePhase } from '../../src/features/tasks/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { readiness } from '../../src/http/health/model.js';
import { runFollowupTick } from '../../src/worker/followups.js';
import { startWorkerLoop } from '../../src/worker/loop.js';
import { startWakeablePoller } from '../../src/worker/wakeable-poller.js';
import { createFixtureConversation, seedFixtureBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  setFixtureFireTime,
  databaseUrl,
  seedAdmittedSession,
  seedApproval,
  type IntegrationDatabase,
} from './setup.js';

const timeContext = loadTimeContext('fixture-v1');

(databaseUrl ? describe : describe.skip)(
  'P1-B wakeable pollers, post-commit cancel abort, and pool isolation',
  () => {
    let db: IntegrationDatabase;

    beforeAll(async () => {
      db = await createIntegrationDatabase();
    }, 30_000);

    afterAll(async () => {
      await db?.close();
    });

    test('ordinary sign-out and rolled-back cancel do not kill server-owned Run; committed cancel and owner deactivation abort model via PG NOTIFY', async () => {
      // Isolate local bus & set 30s connected check so ONLY PG NOTIFY can wake within < 1.5s.
      const driverHub = new SignalHub(db.pool, { isolateLocalBus: true });
      const driver = createRunDriver(db.pool, {
        signalHub: driverHub,
        connectedCheckIntervalMs: 30_000,
        disconnectedCheckIntervalMs: 2_000,
      });

      const makeWaitTransport = () => {
        const entered = Promise.withResolvers<void>();
        const aborted = Promise.withResolvers<void>();
        let abortedFlag = false;
        const transport: ModelTransportFactory = async () => ({
          measure: measureSdkContext,
          model: async function* (_req, _tools, signal, authorize) {
            if (authorize) await authorize(() => {});
            entered.resolve();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                abortedFlag = true;
                aborted.resolve();
                resolve();
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  abortedFlag = true;
                  aborted.resolve();
                  resolve();
                },
                { once: true },
              );
            });
            yield {
              type: 'complete' as const,
              reply: { message: { content: null, tool_calls: [] }, usage: null },
            };
          },
        });
        return {
          transport,
          entered: entered.promise,
          aborted: aborted.promise,
          isAborted: () => abortedFlag,
        };
      };

      try {
        expect(await driverHub.ensureConnected()).toBe(true);
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const { id: providerId } = await createProvider(db.pool, ownerId, 'Cancel model');
        await updateProvider(db.pool, ownerId, providerId, {
          base_url: 'https://controlled-cancel.invalid/v1',
        });
        const model = { provider_id: providerId, model_id: 'cancel-signal-fixture' };
        await addModel(db.pool, ownerId, providerId, model.model_id);
        const conversationId = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });

        const first = makeWaitTransport();
        const deps = {
          pool: db.pool,
          timeContext,
          runDriver: driver,
          harness: {
            maxIterations: 8,
            maxTokens: 8_000,
            contextPolicy: createContextPolicy({ model: model.model_id, completionCap: 512 }),
          },
          modelTransport: first.transport,
        };

        const started = await startConversationRun(
          deps,
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            raw_text: '请开始长思考任务',
            execution: 'harness',
            authorization_revision: 'delegation/1',
          },
          randomUUID(),
          sessionId,
        );
        await first.entered;

        // 1) Ordinary sign-out revokes session access but MUST NOT abort the server-owned Run.
        await withTransaction(db.pool, async (client) => {
          await client.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND user_id=$2',
            [sessionId, ownerId],
          );
          await notifyAuthRevoked(client, { ownerId, sessionId });
        });
        await delay(120);
        expect(first.isAborted()).toBe(false);
        expect(
          (
            await db.pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id=$1', [
              started.runId,
            ])
          ).rows[0]?.status,
        ).toBe('running');

        // 2) A cancellation transaction that rolls back BEFORE commit MUST NOT abort the model.
        await expect(
          withTransaction(db.pool, async (client) => {
            await client.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [
              started.runId,
            ]);
            await notifyRunCancelled(client, started.runId);
            throw new Error('simulated pre-commit failure');
          }),
        ).rejects.toThrow('simulated pre-commit failure');
        await delay(120);
        expect(first.isAborted()).toBe(false);

        // 3) Committed remote cancellation via PG NOTIFY aborts model immediately (< 1.5s << 30s).
        expect(driverHub.isConnected()).toBe(true);
        const cancelAt = performance.now();
        await withTransaction(db.pool, async (client) => {
          await client.query(
            "UPDATE agent_runs SET status='cancelled',ended_at=now() WHERE id=$1 AND owner_id=$2",
            [started.runId, ownerId],
          );
          await client.query(
            "UPDATE run_attempts SET status='failed',ended_at=now() WHERE run_id=$1 AND status='running'",
            [started.runId],
          );
          await notifyRunCancelled(client, started.runId);
        });

        await Promise.race([
          first.aborted,
          delay(2_000).then(() => {
            throw new Error('model was not aborted promptly via PG NOTIFY');
          }),
        ]);
        expect(first.isAborted()).toBe(true);
        expect(performance.now() - cancelAt).toBeLessThan(1_500);

        const view = await getRunView(deps, ownerId, conversationId, started.runId);
        expect(view.status).toBe('cancelled');
        expect(
          (
            await cancelConversationRun(
              deps,
              ownerId,
              conversationId,
              started.runId,
              randomUUID(),
              { idempotency_key: randomUUID() },
            )
          ).status,
        ).toBe('cancelled');

        // 4) Committed remote owner deactivation (`notifyOwnerDisabled`) aborts active Run via PG NOTIFY.
        const second = makeWaitTransport();
        const { userId: owner2, sessionId: session2 } = await seedAdmittedSession(db.pool);
        const { id: provider2 } = await createProvider(db.pool, owner2, 'Disable model');
        await updateProvider(db.pool, owner2, provider2, {
          base_url: 'https://controlled-disable.invalid/v1',
        });
        const model2 = { provider_id: provider2, model_id: 'disable-signal-fixture' };
        await addModel(db.pool, owner2, provider2, model2.model_id);
        const conv2 = await createFixtureConversation(db.pool, owner2, { modelSelection: model2 });
        await startConversationRun(
          {
            ...deps,
            harness: {
              maxIterations: 8,
              maxTokens: 8_000,
              contextPolicy: createContextPolicy({ model: model2.model_id, completionCap: 512 }),
            },
            modelTransport: second.transport,
          },
          owner2,
          randomUUID(),
          {
            conversation_id: conv2,
            raw_text: '请继续长思考任务',
            execution: 'harness',
            authorization_revision: 'delegation/1',
          },
          randomUUID(),
          session2,
        );
        await second.entered;

        const disableAt = performance.now();
        await withTransaction(db.pool, async (client) => {
          await client.query("UPDATE users SET status='disabled' WHERE id=$1", [owner2]);
          await notifyOwnerDisabled(client, owner2);
        });
        await Promise.race([
          second.aborted,
          delay(2_000).then(() => {
            throw new Error('owner deactivation did not abort model via PG NOTIFY');
          }),
        ]);
        expect(second.isAborted()).toBe(true);
        expect(performance.now() - disableAt).toBeLessThan(1_500);
      } finally {
        await driver.shutdown();
        await driverHub.close();
      }
    }, 30_000);

    test('WakeablePoller wakes on local RunDriver slot release, bot_openings PG NOTIFY, retry release, and followup enqueue', async () => {
      // Observe exact PostgreSQL Notification processIds so parallel CI schemas
      // sharing `along_signal` cannot cause false positives for this test's assertions.
      const observedNotifications: Array<{ pid: number; payload: string | undefined }> = [];
      const notificationWaiters = new Set<() => void>();
      const pollerHub = new SignalHub(db.pool, {
        isolateLocalBus: true,
        createClient: (config) => {
          const real = new Client(config);
          real.on('notification', (msg: Notification) => {
            observedNotifications.push({ pid: msg.processId, payload: msg.payload });
            for (const wake of [...notificationWaiters]) wake();
          });
          return real;
        },
      });
      const waitForPidTopic = async (
        pid: number,
        topic: 'followups' | 'bot_openings',
        sinceIndex: number,
        timeoutMs = 1_500,
      ): Promise<void> => {
        const expected = JSON.stringify({ k: 'wake', topic });
        const matched = () =>
          observedNotifications
            .slice(sinceIndex)
            .some((item) => item.pid === pid && item.payload === expected);
        if (matched()) return;
        await new Promise<void>((resolve, reject) => {
          const onNotify = () => {
            if (!matched()) return;
            cleanup();
            resolve();
          };
          const timer = setTimeout(() => {
            cleanup();
            reject(new Error(`did not observe PG NOTIFY topic=${topic} from pid=${pid}`));
          }, timeoutMs);
          const cleanup = () => {
            clearTimeout(timer);
            notificationWaiters.delete(onNotify);
          };
          notificationWaiters.add(onNotify);
        });
      };

      const driver = createRunDriver(db.pool);
      try {
        expect(await pollerHub.ensureConnected()).toBe(true);

        // 1) Process-local RunDriver slot release wakes followup poller (without DB-global topic noise).
        const followupPoller = startWakeablePoller({
          name: 'test-followups-slot',
          run: () => runFollowupTick({ pool: db.pool, timeContext, runDriver: driver }),
          subscribeWake: [(onWake) => driver.onSlotReleased(onWake)],
          fallbackMs: 15_000,
        });

        // 2) Bot-openings poller proves THIS test's conversation is woken & claimed via PG NOTIFY.
        const { userId: ownerId } = await seedAdmittedSession(db.pool);
        const botId = await seedFixtureBot(db.pool, ownerId);
        let targetConversationId: string | null = null;
        let claimedOpening: Awaited<ReturnType<typeof claimBotOpenings>>[number] | null = null;
        const targetClaimed =
          Promise.withResolvers<Awaited<ReturnType<typeof claimBotOpenings>>[number]>();
        let retrySawFutureDelay = false;
        const retryWoken = Promise.withResolvers<void>();

        const openingsPoller = startWakeablePoller({
          name: 'test-bot-openings',
          run: async () => {
            if (targetConversationId && !claimedOpening) {
              const jobs = await claimBotOpenings(db.pool, randomUUID(), 1, {
                ownerId,
                conversationId: targetConversationId,
              });
              if (jobs[0]) {
                claimedOpening = jobs[0];
                targetClaimed.resolve(jobs[0]);
              }
            } else if (targetConversationId && claimedOpening && !retrySawFutureDelay) {
              const { rows } = await db.pool.query<{ claim_id: string | null }>(
                'SELECT claim_id FROM bot_openings WHERE conversation_id=$1',
                [targetConversationId],
              );
              if (rows[0]?.claim_id === null) {
                retrySawFutureDelay = true;
                retryWoken.resolve();
              }
            }
            return { hasMore: false, nextDelayMs: null };
          },
          signalHub: pollerHub,
          topic: 'bot_openings',
          fallbackMs: 15_000,
        });

        try {
          const initDeadline = Date.now() + 2_000;
          while (followupPoller.completedTicks < 1 && Date.now() < initDeadline) {
            await delay(15);
          }
          expect(followupPoller.completedTicks).toBe(1);

          // Idle for 600ms with no slot releases: strictly 0 extra ticks (no 500ms polling).
          await delay(600);
          expect(followupPoller.completedTicks).toBe(1);

          // Release a real RunDriver slot -> followupPoller wakes immediately.
          const slot = await driver.acquire(randomUUID());
          const releaseAt = performance.now();
          await driver.release(slot);
          const slotDeadline = Date.now() + 1_500;
          while (followupPoller.completedTicks < 2 && Date.now() < slotDeadline) {
            await delay(15);
          }
          expect(followupPoller.completedTicks).toBeGreaterThanOrEqual(2);
          expect(performance.now() - releaseAt).toBeLessThan(1_000);

          // Create first bot conversation -> capture targetConversationId BEFORE COMMIT so
          // the LISTEN notification cannot race ahead, and verify exact publisher backend PID.
          const createNotifyIdx = observedNotifications.length;
          const createdAt = performance.now();
          const created = await withTransaction(db.pool, async (client) => {
            const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
              .rows[0]!.pid;
            const id = await createFirstBotConversation(client, ownerId, botId, null, null);
            targetConversationId = id;
            return { pid, id };
          });
          await waitForPidTopic(created.pid, 'bot_openings', createNotifyIdx);
          const claimed = await Promise.race([
            targetClaimed.promise,
            delay(1_500).then(() => {
              throw new Error(
                'bot_openings poller did not claim target conversation via PG NOTIFY',
              );
            }),
          ]);
          expect(performance.now() - createdAt).toBeLessThan(1_500);
          expect(claimed.conversationId).toBe(created.id);

          // Releasing with positive retryDelay (2s) via a dedicated 1-connection pool lets us
          // assert the exact publisher PID emitted PG NOTIFY AND woke the openings poller.
          const dedicatedPool = createPool({ connectionString: db.connectionString, max: 1 });
          if (!dedicatedPool) throw new Error('dedicated pool unavailable');
          try {
            const dedicatedPid = (
              await dedicatedPool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
            ).rows[0]!.pid;

            const retryNotifyIdx = observedNotifications.length;
            const retryAt = performance.now();
            await releaseBotOpening(dedicatedPool, claimed, 2);
            await waitForPidTopic(dedicatedPid, 'bot_openings', retryNotifyIdx);
            await Promise.race([
              retryWoken.promise,
              delay(1_500).then(() => {
                throw new Error('positive retryDelay release did not wake bot_openings poller');
              }),
            ]);
            expect(performance.now() - retryAt).toBeLessThan(1_500);

            // Verify enqueueDueFollowups emits atomic PG NOTIFY from dedicatedPid on new inbox insert.
            const convId = await createFixtureConversation(db.pool, ownerId);
            const runId = randomUUID();
            const msgId = randomUUID();
            await db.pool.query(
              `INSERT INTO messages(id,owner_id,conversation_id,role,content)
               VALUES($1,$2,$3,'user','check doc')`,
              [msgId, ownerId, convId],
            );
            await db.pool.query(
              `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
                budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
               VALUES($1,$2,$3,'rev-1','chat','done',8,4096,'harness','["workspace_read"]'::jsonb,'{}'::jsonb,$4)`,
              [runId, ownerId, convId, msgId],
            );
            await db.pool.query(
              `INSERT INTO agent_followups(owner_id,conversation_id,bot_id,source_run_id,input_message_id,
                workspace_id,document_path,condition,workspace_grant,due_at,expires_at,payload_hash,status)
               VALUES($1,$2,$3,$4,$5,'docs','a.md','done','{}'::jsonb,
                clock_timestamp() - interval '1 second',clock_timestamp() + interval '5 minutes',$6,'scheduled')`,
              [ownerId, convId, botId, runId, msgId, 'a'.repeat(64)],
            );
            const enqueueNotifyIdx = observedNotifications.length;
            const advanced = await enqueueDueFollowups(dedicatedPool);
            expect(advanced).toBeGreaterThanOrEqual(1);
            await waitForPidTopic(dedicatedPid, 'followups', enqueueNotifyIdx);
          } finally {
            await dedicatedPool.end();
          }
        } finally {
          await followupPoller.stop();
          await openingsPoller.stop();
        }
        expect(pollerHub.activeListenerCount).toBe(0);
      } finally {
        await driver.shutdown();
        await pollerHub.close();
      }
    }, 30_000);

    test('real startWorkerLoop delivers notifications via isolated receivePool under max:1 main pool and /readyz fails fast under saturation', async () => {
      // 1) Prove startWorkerLoop's internal receivePool (max:1) avoids receive lock-ring deadlock
      //    even when the main workerPool has max:1 (outer runSendPhase holds the sole main client).
      const seed = await seedApproval(db.pool);
      const { detail } = await getApprovalDetail({ pool: db.pool }, seed.ownerId, seed.id);
      const confirmed = await confirmApproval({ pool: db.pool }, seed.ownerId, seed.id, {
        presentation_hash: seed.presentationHash,
        seen_content: detail.echo_text,
        idempotency_key: randomUUID(),
      });
      await runSchedulePhase(db.pool);
      await setFixtureFireTime(db.pool, confirmed.task_id, 10);

      const singleConnWorkerPool = createPool({
        connectionString: db.connectionString,
        max: 1,
        connectionTimeoutMillis: 1_500,
      });
      if (!singleConnWorkerPool) throw new Error('worker pool unavailable');
      const errors: unknown[] = [];
      const worker = startWorkerLoop({
        pool: singleConnWorkerPool,
        intervalMs: 60_000,
        onError: (_phase, err) => errors.push(err),
      });
      try {
        await worker.tick();
        expect(errors).toEqual([]);
        const task = await getTaskDetail({ pool: db.pool }, seed.ownerId, confirmed.task_id);
        expect(task.state).toBe('fired');
        const notifications = await db.pool.query(
          'SELECT 1 FROM notifications WHERE task_id = $1',
          [confirmed.task_id],
        );
        expect(notifications.rowCount).toBe(1);
      } finally {
        await worker.stop();
        await singleConnWorkerPool.end();
      }

      // 2) Prove /readyz returns typed NOT_READY within deadline when main pool is saturated,
      //    and recovers immediately once saturated queries complete (zero leaked clients).
      const tinyMain = createPool({
        connectionString: db.connectionString,
        max: 2,
        connectionTimeoutMillis: 3_000,
      });
      if (!tinyMain) throw new Error('tinyMain unavailable');
      try {
        const sleeper1 = tinyMain.query('SELECT pg_sleep(1.0)');
        const sleeper2 = tinyMain.query('SELECT pg_sleep(1.0)');
        await delay(50);

        const readyStart = performance.now();
        const degraded = await readiness(tinyMain, timeContext, 200);
        expect(degraded).toEqual({ status: 'not_ready', reason: 'NOT_READY' });
        expect(performance.now() - readyStart).toBeLessThan(600);

        await Promise.all([sleeper1, sleeper2]);
        expect(await readiness(tinyMain, timeContext)).toEqual({ status: 'ok' });
      } finally {
        await tinyMain.end();
      }
    }, 30_000);

    test('repeated followup admission transaction failures apply bounded backoff instead of self-waking via slot release', async () => {
      const driver = createRunDriver(db.pool);
      const { userId: ownerId } = await seedAdmittedSession(db.pool);
      const botId = await seedFixtureBot(db.pool, ownerId);
      const convId = await createFixtureConversation(db.pool, ownerId);
      const runId = randomUUID();
      const msgId = randomUUID();
      await db.pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content)
         VALUES($1,$2,$3,'user','check doc')`,
        [msgId, ownerId, convId],
      );
      await db.pool.query(
        `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
          budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
         VALUES($1,$2,$3,'rev-1','chat','done',8,4096,'harness','["workspace_read"]'::jsonb,'{}'::jsonb,$4)`,
        [runId, ownerId, convId, msgId],
      );
      const payloadHash = 'b'.repeat(64);
      const followupId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO agent_followups(owner_id,conversation_id,bot_id,source_run_id,input_message_id,
            workspace_id,document_path,condition,workspace_grant,due_at,expires_at,payload_hash,status)
           VALUES($1,$2,$3,$4,$5,'docs','a.md','done','{}'::jsonb,
            clock_timestamp() - interval '1 second',clock_timestamp() + interval '5 minutes',$6,'queued')
           RETURNING id`,
          [ownerId, convId, botId, runId, msgId, payloadHash],
        )
      ).rows[0]!.id;
      const eventId = (
        await db.pool.query<{ id: string }>(
          `INSERT INTO agent_event_inbox(owner_id,conversation_id,source,source_key,payload_hash)
           VALUES($1,$2,'followup',$3,$4) RETURNING id`,
          [ownerId, convId, followupId, payloadHash],
        )
      ).rows[0]!.id;

      // Inject a DB error inside `ownership.transaction()` right when `admitDueFollowup` tries
      // to reject or hand off this event — forcing `!started` -> `runDriver.release(ownership)`.
      await db.pool.query(`
        CREATE FUNCTION fail_p1b_followup_admission() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected p1b admission failure'; END $$;
        CREATE TRIGGER fail_p1b_followup_admission BEFORE UPDATE ON agent_event_inbox
        FOR EACH ROW WHEN (OLD.id = '${eventId}')
        EXECUTE FUNCTION fail_p1b_followup_admission()
      `);

      const errors: unknown[] = [];
      const errorTimestamps: number[] = [];
      const deps = {
        pool: db.pool,
        timeContext,
        runDriver: driver,
        harness: {
          maxIterations: 4,
          maxTokens: 4_000,
          contextPolicy: createContextPolicy({ model: 'fault-test', completionCap: 256 }),
        },
        modelTransport: async () => ({
          measure: measureSdkContext,
          model: async function* () {
            yield {
              type: 'complete' as const,
              reply: { message: { content: null, tool_calls: [] }, usage: null },
            };
          },
        }),
      };

      const poller = startWakeablePoller({
        name: 'test-admission-backoff',
        run: () =>
          runFollowupTick(deps, (err) => {
            errors.push(err);
            errorTimestamps.push(Date.now());
          }),
        subscribeWake: [(onWake) => driver.onSlotReleased(onWake)],
        fallbackMs: 15_000,
        errorRetryMs: 120,
      });
      try {
        // Under continuous admission failure with errorRetryMs=120ms, poll up to 2s for 2 errors
        // and verify retry spacing obeys backoff (never a 0ms self-wake storm).
        const retryDeadline = Date.now() + 2_000;
        while (errors.length < 2 && Date.now() < retryDeadline) {
          await delay(20);
        }
        expect(errors.length).toBeGreaterThanOrEqual(2);
        expect(errorTimestamps[1]! - errorTimestamps[0]!).toBeGreaterThanOrEqual(90);
        expect(poller.completedTicks).toBeLessThanOrEqual(5);

        // Remove injected fault: without calling poller.wake(), automatic error retry recovers
        // and resolves the inbox event (rejected cleanly as invalid_source_authority).
        await db.pool.query(`
          DROP TRIGGER IF EXISTS fail_p1b_followup_admission ON agent_event_inbox;
          DROP FUNCTION IF EXISTS fail_p1b_followup_admission()
        `);
        const deadline = Date.now() + 2_000;
        let resolved = false;
        while (!resolved && Date.now() < deadline) {
          const row = (
            await db.pool.query<{ run_id: string | null; rejected_at: Date | null }>(
              'SELECT run_id, rejected_at FROM agent_event_inbox WHERE id=$1',
              [eventId],
            )
          ).rows[0];
          if (row && (row.run_id !== null || row.rejected_at !== null)) resolved = true;
          else await delay(25);
        }
        expect(resolved).toBe(true);
      } finally {
        await poller.stop();
        await db.pool
          .query(
            `DROP TRIGGER IF EXISTS fail_p1b_followup_admission ON agent_event_inbox;
             DROP FUNCTION IF EXISTS fail_p1b_followup_admission()`,
          )
          .catch(() => undefined);
        await driver.shutdown();
      }
    }, 30_000);
  },
);
