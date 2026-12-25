import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { createAppPool, createWorkerPool, type Pool } from '../db/pool.js';
import { runWithoutDbOwner } from '../db/rls-context.js';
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
import { createDesktopAgentHub } from '../features/desktop/public.js';
import {
  createExternalActionWorker,
  type ExternalActionConfig,
} from '../features/approvals/public.js';
import {
  createOfficeLearning,
  createOfficeWriteService,
} from '../features/office-connectors/public.js';
import {
  createEmailConnectorService,
  createEmailProactiveAccess,
  createEmailSendActionCapability,
} from '../features/email-connectors/public.js';
import { startAccountWork } from '../worker/account-work.js';
import { createUserModelTransport } from '../features/model-providers/public.js';
import { loadTimeContext } from '../features/time/public.js';
import { loadWorkspaceRegistry } from '../features/workspaces/public.js';
import { startWorkerLoop, type WorkerLoopHandle } from '../worker/loop.js';
import { createConfiguredAccountService } from './identity.js';
import { parseRole, type Role } from './role.js';
import { createHostSourceAuthority } from './external-action-source.js';

export interface Application {
  role: Role;
  stop(): Promise<void>;
}

/** Own one process's resources. Importing this module starts none of them. */
export async function startApplication(
  options: Pick<AppDeps, 'remoteMcpOptions'> = {},
): Promise<Application> {
  const role = parseRole(process.env.ROLE);
  const appPool = role === 'worker' ? null : createAppPool();
  // Separate budgets even with one DSN: background saturation must not block HTTP.
  // An explicitly opted-in API process may recover orphans, but only with the
  // worker connection settings; the owner-scoped HTTP pool cannot enumerate them.
  const workerPool =
    role !== 'api' || process.env.RUN_DRIVER_ORPHAN_SCAN === 'true' ? createWorkerPool() : null;
  const drivers: RunDriver[] = [];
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
            ...drivers.map((driver) => driver.shutdown().catch(() => undefined)),
          ]);
        } finally {
          for (const pool of [appPool, workerPool]) {
            if (!pool) continue;
            await closeSignalHub(pool).catch(() => undefined);
            await pool.end().catch(() => undefined);
          }
        }
      })();
    }
    return stopping;
  }

  try {
    const registry = await loadWorkspaceRegistry();
    const timeContext = loadTimeContext(process.env.TZDB_VERSION);
    const harness = loadHarnessServices();
    function services(pool: Pool | null) {
      const officeLearning = pool
        ? createOfficeLearning(pool, undefined, undefined, async (ownerId, purpose) => {
            await syncDefaultAccountMemoryGrant(pool, ownerId, { wakeOffice: true });
            await syncDefaultProactiveService(pool, ownerId, undefined, {
              enableDocument: purpose === 'documents',
              enableCalendar: purpose === 'calendar',
            });
            // Immediately kick off document scanning & memory extraction after Feishu QR connect
            // so the user sees memories populate without waiting for the 15s/45s polling intervals.
            const learning = background?.officeLearning;
            if (workerPool && learning) {
              void runWithoutDbOwner(() =>
                learning
                  .runDue(8)
                  .then(() => runAccountMemoryLearning(workerPool, { office: learning })),
              ).catch((error: unknown) =>
                console.error('[worker] immediate feishu memory sync failed', {
                  kind: error instanceof Error ? error.name : 'UNKNOWN',
                }),
              );
            }
          })
        : undefined;
      const officeWrite = pool ? createOfficeWriteService(pool) : undefined;
      const emailConnector = pool ? createEmailConnectorService(pool) : undefined;
      const externalActionConfig: ExternalActionConfig =
        pool && officeWrite
          ? {
              source: createHostSourceAuthority(pool, {
                emailStanding: emailConnector?.standing,
              }),
              targets: {
                email_send: createEmailSendActionCapability(pool),
                feishu_calendar_upsert: officeWrite.calendarCapability,
                feishu_doc_write: officeWrite.docCapability,
              },
            }
          : {};
      const proactiveService = pool
        ? createProactiveService(pool, officeLearning, {
            time: timeContext,
            email: emailConnector?.standing
              ? createEmailProactiveAccess(pool, emailConnector.standing)
              : undefined,
          })
        : undefined;
      const standingTasks =
        pool && officeLearning
          ? createStandingTasksService(pool, {
              time: timeContext,
              office: officeLearning,
              email: emailConnector?.standing,
              externalActionConfig,
            })
          : undefined;
      // Cross-owner recovery belongs to the worker; never lend its driver to HTTP.
      const runDriver = pool
        ? createRunDriver(pool, { orphanScan: pool === workerPool })
        : undefined;
      if (runDriver) drivers.push(runDriver);
      return {
        pool,
        timeContext,
        runDriver,
        harness,
        modelTransport: createUserModelTransport,
        // Programmatic fixture DI only; production main supplies no outbound exceptions.
        remoteMcpOptions: options.remoteMcpOptions,
        officeLearning,
        officeWrite,
        emailConnector,
        proactiveService,
        standingTasks,
        externalActionConfig,
      };
    }
    // Compose each service graph with its own pool, including nested dependencies.
    const background = role === 'api' ? undefined : services(workerPool);
    // API-only opt-in starts just the recovery driver, not the other worker jobs.
    if (role === 'api' && workerPool) {
      // A shared DATABASE_URL can resolve to along_app even for the worker
      // pool. Do not start a scanner that silently sees an empty RLS scope.
      const { rows } = await workerPool.query<{ capable: boolean }>(
        'SELECT rolbypassrls OR rolsuper AS capable FROM pg_roles WHERE rolname=current_user',
      );
      if (rows[0]?.capable) drivers.push(createRunDriver(workerPool, { orphanScan: true }));
    }
    if (role === 'api' || role === 'all') {
      console.info(
        'Workspace registry:',
        registry.state,
        'accepted:',
        registry.accepted,
        'rejected:',
        registry.rejected,
      );
      const pool = appPool;
      const deps: AppDeps = {
        ...services(pool),
        ...(pool
          ? {
              accountService: createConfiguredAccountService(pool),
              invitedAccountService: createInvitedAccountService(pool),
              memoryService: createMemoryService({ pool, sources: conversationMemorySources }),
            }
          : {}),
        desktopHub: createDesktopAgentHub(),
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
    if (background) {
      const {
        pool,
        runDriver,
        officeLearning,
        proactiveService,
        standingTasks,
        externalActionConfig,
      } = background;
      worker = startWorkerLoop({
        pool,
        timeContext,
        standingTasks,
        proactiveService,
        externalActionConfig,
        conversationDeps: background,
        runFollowups: (reportError) => runFollowupTick(background, reportError),
        subscribeFollowupWake: runDriver ? (onWake) => runDriver.onSlotReleased(onWake) : undefined,
      });
      if (pool && officeLearning) {
        let standingExecution: Promise<void> | undefined;
        let externalActionExecution: Promise<void> | undefined;
        const externalActions = createExternalActionWorker({
          pool,
          config: background.externalActionConfig,
        });
        const stopPhases = startAccountWork([
          {
            name: 'external-actions',
            async run() {
              // External I/O must not hold up unrelated account phases.
              externalActionExecution ??= externalActions
                .tick()
                .catch((error: unknown) =>
                  console.error('[worker] external action execution failed', {
                    kind: error instanceof Error ? error.name : 'UNKNOWN',
                  }),
                )
                .finally(() => {
                  externalActionExecution = undefined;
                });
            },
          },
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
          externalActions.stop();
          await stopPhases();
          await Promise.all([standingExecution, externalActionExecution]);
        };
        // Event-driven bot openings: wakes immediately on Bot creation / immediate retry
        // via PG NOTIFY and tracks nearest lease/backoff `available_at` with 15s idle fallback.
        const botOpeningsPoller = startWakeablePoller({
          name: 'bot-openings',
          run: () => processBotOpenings(pool, officeLearning, background.modelTransport),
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
