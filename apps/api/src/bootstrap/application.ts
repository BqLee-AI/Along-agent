import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { createPool } from '../db/pool.js';
import { closeSignalHub, getSignalHub } from '../db/signal-hub.js';
import type { AppDeps } from '../http/contracts.js';
import { serve } from '../http/server.js';
import { createRunDriver, type RunDriver } from '../agent/execution/driver/driver.js';
import { runFollowupTick } from '../worker/followups.js';
import { startWakeablePoller } from '../worker/wakeable-poller.js';
import { loadHarnessServices } from './harness-services.js';
import { processBotOpenings } from '../features/bots/opening.js';
import { conversationMemorySources } from '../features/conversations/public.js';
import { createInvitedAccountService } from '../features/identity/public.js';
import {
  createMemoryService,
  runAccountMemoryLearning,
  syncDefaultAccountMemoryGrant,
} from '../features/memory/public.js';
import {
  createProactiveService,
  syncDefaultProactiveService,
} from '../features/proactive-service/public.js';
import { createStandingTasksService } from '../features/standing-tasks/public.js';
import { createOfficeLearning } from '../features/office-connectors/public.js';
import { createEmailConnectorService } from '../features/email-connectors/public.js';
import { startAccountWork } from '../worker/account-work.js';
import { createUserModelTransport } from '../features/model-providers/public.js';
import { loadTimeContext } from '../features/time/public.js';
import { loadWorkspaceRegistry } from '../features/workspaces/public.js';
import { startWorkerLoop, type WorkerLoopHandle } from '../worker/loop.js';
import { createConfiguredAccountService } from './identity.js';
import { parseRole, type Role } from './role.js';

export interface Application {
  role: Role;
  stop(): Promise<void>;
}

/** Own one process's resources. Importing this module starts none of them. */
export async function startApplication(): Promise<Application> {
  const role = parseRole(process.env.ROLE);
  const pool = createPool();
  let driver: RunDriver | undefined;
  let server: Server | undefined;
  let worker: WorkerLoopHandle | undefined;
  let stopAccountWork: (() => Promise<void>) | undefined;
  let stopBotOpenings: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;

  function stop(): Promise<void> {
    if (!stopping) {
      const { promise: serverClosed, resolve } = Promise.withResolvers<void>();
      if (server) server.close(() => resolve());
      else resolve();
      stopping = (async () => {
        try {
          await Promise.all([
            serverClosed,
            worker?.stop().catch(() => undefined),
            stopAccountWork?.(),
            stopBotOpenings?.(),
            driver?.shutdown().catch(() => undefined),
          ]);
        } finally {
          await closeSignalHub(pool).catch(() => undefined);
          await pool?.end().catch(() => undefined);
        }
      })();
    }
    return stopping;
  }

  try {
    const registry = await loadWorkspaceRegistry();
    const timeContext = loadTimeContext(process.env.TZDB_VERSION);
    const officeLearning = pool
      ? createOfficeLearning(pool, undefined, undefined, async (ownerId, purpose) => {
          await syncDefaultAccountMemoryGrant(pool, ownerId, { wakeOffice: true });
          await syncDefaultProactiveService(pool, ownerId, undefined, {
            enableDocument: purpose === 'documents',
            enableCalendar: purpose === 'calendar',
          });
          // Immediately kick off document scanning & memory extraction after Feishu QR connect
          // so the user sees memories populate without waiting for the 15s/45s polling intervals.
          if ((role === 'worker' || role === 'all') && officeLearning) {
            const learning = officeLearning;
            void learning
              .runDue(8)
              .then(() => runAccountMemoryLearning(pool, { office: learning }))
              .catch((error: unknown) =>
                console.error('[worker] immediate feishu memory sync failed', {
                  kind: error instanceof Error ? error.name : 'UNKNOWN',
                }),
              );
          }
        })
      : undefined;
    const emailConnector = pool ? createEmailConnectorService(pool) : undefined;
    const proactiveService = pool
      ? createProactiveService(pool, officeLearning, { time: timeContext })
      : undefined;
    const standingTasks =
      pool && officeLearning
        ? createStandingTasksService(pool, {
            time: timeContext,
            office: officeLearning,
            email: emailConnector?.standing,
          })
        : undefined;
    driver = pool ? createRunDriver(pool) : undefined;
    const runtime = {
      pool,
      timeContext,
      runDriver: driver,
      harness: loadHarnessServices(),
      modelTransport: createUserModelTransport,
    };
    if (role === 'api' || role === 'all') {
      console.info(
        'Workspace registry:',
        registry.state,
        'accepted:',
        registry.accepted,
        'rejected:',
        registry.rejected,
      );
      const deps: AppDeps = {
        ...runtime,
        officeLearning,
        emailConnector,
        proactiveService,
        standingTasks,
        ...(pool
          ? {
              accountService: createConfiguredAccountService(pool),
              invitedAccountService: createInvitedAccountService(pool),
              memoryService: createMemoryService({ pool, sources: conversationMemorySources }),
            }
          : {}),
      };
      const certPath = process.env.ALONG_HOST_TLS_CERT;
      const keyPath = process.env.ALONG_HOST_TLS_KEY;
      if ((certPath === undefined) !== (keyPath === undefined))
        throw new Error('configure both host TLS certificate and key paths');
      server = serve({
        port: Number(process.env.PORT ?? 3000),
        deps,
        tls:
          certPath !== undefined && keyPath !== undefined
            ? { cert: readFileSync(certPath), key: readFileSync(keyPath) }
            : undefined,
      });
    }
    if (role === 'worker' || role === 'all') {
      worker = startWorkerLoop({
        pool,
        timeContext,
        runFollowups: (reportError) => runFollowupTick(runtime, reportError),
        subscribeFollowupWake: driver ? (onWake) => driver!.onSlotReleased(onWake) : undefined,
      });
      if (pool && officeLearning) {
        let standingExecution: Promise<void> | undefined;
        const stopPhases = startAccountWork([
          { name: 'office-learning', run: () => officeLearning.runDue() },
          {
            name: 'memory-learning',
            run: () => runAccountMemoryLearning(pool, { office: officeLearning }),
          },
          ...(proactiveService
            ? [{ name: 'proactive-service', run: () => proactiveService.tick() }]
            : []),
          ...(standingTasks
            ? [
                {
                  name: 'standing-tasks',
                  async run() {
                    await standingTasks.tickSchedule();
                    // Keep admitting on each poll while an earlier batch is in
                    // model I/O. Start execution only after this poll's admission.
                    standingExecution ??= standingTasks
                      .tick()
                      .catch((error: unknown) =>
                        console.error('[worker] standing execution failed', {
                          kind: error instanceof Error ? error.name : 'UNKNOWN',
                        }),
                      )
                      .finally(() => {
                        standingExecution = undefined;
                      });
                  },
                },
                { name: 'standing-task-delivery', run: () => standingTasks.tickDelivery() },
              ]
            : []),
        ]);
        stopAccountWork = async () => {
          await stopPhases();
          await standingExecution;
        };
        // Event-driven bot openings: wakes immediately on Bot creation / immediate retry
        // via PG NOTIFY and tracks nearest lease/backoff `available_at` with 15s idle fallback.
        const botOpeningsPoller = startWakeablePoller({
          name: 'bot-openings',
          run: () => processBotOpenings(pool, officeLearning, runtime.modelTransport),
          signalHub: getSignalHub(pool),
          topic: 'bot_openings',
          onError: (error: unknown) =>
            console.error('[worker] account work failed: bot-openings', {
              kind: error instanceof Error ? error.name : 'UNKNOWN',
            }),
        });
        stopBotOpenings = () => botOpeningsPoller.stop();
      }
    }
    return { role, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
