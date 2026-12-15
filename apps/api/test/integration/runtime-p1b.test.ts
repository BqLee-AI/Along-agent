// Issue #309 P1-B integration tests:
// - Post-commit cancellation & owner-deactivation abort via PG NOTIFY; rolled-back cancel and
//   ordinary sign-out never kill server-owned Runs
// - WakeablePoller eliminates idle 500ms/1s polling and wakes promptly on PG NOTIFY (bot_openings,
//   followups) and process-local RunDriver slot release
// - Bounded DB pool isolation (dedicated ownership & receive pools) and /readyz total deadline
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { cancelConversationRun, getRunView } from '../../src/agent/run/public.js';
import { createPool } from '../../src/db/pool.js';
import { SignalHub, notifyAuthRevoked, notifyRunCancelled } from '../../src/db/signal-hub.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createFirstBotConversation } from '../../src/features/conversations/first-conversation.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { readiness } from '../../src/http/health/model.js';
import { runFollowupTick } from '../../src/worker/followups.js';
import { startWakeablePoller } from '../../src/worker/wakeable-poller.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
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

    test('ordinary sign-out and rolled-back cancel do not kill server-owned Run; committed cancel aborts model via PG NOTIFY', async () => {
      // Isolate local bus on the driver's hub so remote cancellation must travel over PG NOTIFY.
      const driverHub = new SignalHub(db.pool, { isolateLocalBus: true });
      const driver = createRunDriver(db.pool, {
        signalHub: driverHub,
        connectedCheckIntervalMs: 30_000,
        disconnectedCheckIntervalMs: 2_500,
      });
      const modelEntered = Promise.withResolvers<void>();
      const modelAborted = Promise.withResolvers<void>();
      let abortedObserved = false;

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

        const modelTransport: ModelTransportFactory = async () => ({
          measure: measureSdkContext,
          model: async function* (_req, _tools, signal, authorize) {
            if (authorize) await authorize(() => {});
            modelEntered.resolve();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                abortedObserved = true;
                modelAborted.resolve();
                resolve();
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  abortedObserved = true;
                  modelAborted.resolve();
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

        const deps = {
          pool: db.pool,
          timeContext,
          runDriver: driver,
          harness: {
            maxIterations: 8,
            maxTokens: 8_000,
            contextPolicy: createContextPolicy({ model: model.model_id, completionCap: 512 }),
          },
          modelTransport,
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
        await modelEntered.promise;

        // 1) Ordinary sign-out revokes session access but MUST NOT abort the server-owned Run.
        await withTransaction(db.pool, async (client) => {
          await client.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND user_id=$2',
            [sessionId, ownerId],
          );
          await notifyAuthRevoked(client, { ownerId, sessionId });
        });
        await delay(120);
        expect(abortedObserved).toBe(false);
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
        expect(abortedObserved).toBe(false);
        expect(
          (
            await db.pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id=$1', [
              started.runId,
            ])
          ).rows[0]?.status,
        ).toBe('running');

        // 3) Committed remote cancellation (simulated without touching in-process activeExecutions
        //    by writing durable terminal + pg_notify directly) must abort model promptly via PG NOTIFY.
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
          modelAborted.promise,
          delay(2_000).then(() => {
            throw new Error('model was not aborted promptly via PG NOTIFY');
          }),
        ]);
        expect(abortedObserved).toBe(true);
        expect(performance.now() - cancelAt).toBeLessThan(1_500);

        // Also confirm regular cancelConversationRun remains idempotent/consistent on another run.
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
      } finally {
        await driver.shutdown();
        await driverHub.close();
      }
    }, 30_000);

    test('WakeablePoller avoids idle polling and wakes promptly on PG NOTIFY and RunDriver slot release', async () => {
      const pollerHub = new SignalHub(db.pool, { isolateLocalBus: true });
      const driver = createRunDriver(db.pool);
      try {
        expect(await pollerHub.ensureConnected()).toBe(true);

        // 1) Followups poller stays idle (only initial tick) instead of 500ms polling,
        //    and wakes immediately when a local RunDriver capacity slot is released.
        const followupPoller = startWakeablePoller({
          name: 'test-followups',
          run: () => runFollowupTick({ pool: db.pool, timeContext, runDriver: driver }),
          signalHub: pollerHub,
          topic: 'followups',
          subscribeWake: [(onWake) => driver.onSlotReleased(onWake)],
          fallbackMs: 15_000,
        });

        // 2) Bot-openings poller wakes immediately on transactional createFirstBotConversation PG NOTIFY.
        let openingWakes = 0;
        const openingWoken = Promise.withResolvers<void>();
        const openingsPoller = startWakeablePoller({
          name: 'test-bot-openings',
          run: async () => {
            openingWakes++;
            if (openingWakes >= 2) openingWoken.resolve();
            return { hasMore: false, nextDelayMs: null };
          },
          signalHub: pollerHub,
          topic: 'bot_openings',
          fallbackMs: 15_000,
        });

        try {
          // Wait for both pollers to complete their initial startup tick.
          const initDeadline = Date.now() + 2_000;
          while (
            (followupPoller.completedTicks < 1 || openingsPoller.completedTicks < 1) &&
            Date.now() < initDeadline
          ) {
            await delay(15);
          }
          expect(followupPoller.completedTicks).toBe(1);
          expect(openingsPoller.completedTicks).toBe(1);

          // Idle for 1.2s: under old 500ms/1s fixed timers this caused >=3 ticks; now strictly 0 extra ticks!
          await delay(1_200);
          expect(followupPoller.completedTicks).toBe(1);
          expect(openingsPoller.completedTicks).toBe(1);

          // Trigger process-local RunDriver slot release -> followupPoller wakes immediately.
          const slot = await driver.acquire(randomUUID());
          const releaseAt = performance.now();
          await driver.release(slot);
          const slotDeadline = Date.now() + 1_500;
          while (followupPoller.completedTicks < 2 && Date.now() < slotDeadline) {
            await delay(15);
          }
          expect(followupPoller.completedTicks).toBeGreaterThanOrEqual(2);
          expect(performance.now() - releaseAt).toBeLessThan(1_000);

          // Trigger remote transactional bot_opening creation -> openingsPoller wakes via PG NOTIFY.
          const { userId: ownerId } = await seedAdmittedSession(db.pool);
          const botId = randomUUID();
          await db.pool.query(
            `INSERT INTO personal_bots(id,owner_id,revision,config)
             VALUES($1,$2,1,'{"name":"WakeBot","role":"assistant","introduction":"hi","tools":[]}'::jsonb)`,
            [botId, ownerId],
          );
          const createdAt = performance.now();
          await withTransaction(db.pool, async (client) => {
            await createFirstBotConversation(client, ownerId, botId, null, null);
          });
          await Promise.race([
            openingWoken.promise,
            delay(1_500).then(() => {
              throw new Error('bot_openings poller was not woken via PG NOTIFY');
            }),
          ]);
          expect(performance.now() - createdAt).toBeLessThan(1_500);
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

    test('saturated small main pool does not block isolated receive pool and /readyz fails fast within deadline', async () => {
      const tinyMain = createPool({
        connectionString: db.connectionString,
        max: 2,
        connectionTimeoutMillis: 3_000,
      });
      const receivePool = createPool({
        connectionString: db.connectionString,
        max: 1,
        connectionTimeoutMillis: 1_500,
      });
      if (!tinyMain || !receivePool) throw new Error('pools unavailable');
      try {
        // Saturate 100% of tinyMain connections with slow work (simulating heavy concurrent load).
        const sleeper1 = tinyMain.query('SELECT pg_sleep(1.2)');
        const sleeper2 = tinyMain.query('SELECT pg_sleep(1.2)');
        await delay(50);

        // Isolated receive pool still responds immediately (no task-lock -> pool-saturation deadlock).
        const receiveStart = performance.now();
        const receiveRes = await receivePool.query<{ ok: number }>('SELECT 1 AS ok');
        expect(receiveRes.rows[0]?.ok).toBe(1);
        expect(performance.now() - receiveStart).toBeLessThan(500);

        // Readiness probe against the saturated main pool returns typed NOT_READY within deadline.
        const readyStart = performance.now();
        const degraded = await readiness(tinyMain, timeContext, 200);
        const readyElapsed = performance.now() - readyStart;
        expect(degraded).toEqual({ status: 'not_ready', reason: 'NOT_READY' });
        expect(readyElapsed).toBeLessThan(600);

        // Once sleepers finish, late-released clients do not leak and /readyz immediately recovers.
        await Promise.all([sleeper1, sleeper2]);
        const recovered = await readiness(tinyMain, timeContext);
        expect(recovered).toEqual({ status: 'ok' });
      } finally {
        await tinyMain.end();
        await receivePool.end();
      }
    }, 30_000);
  },
);
