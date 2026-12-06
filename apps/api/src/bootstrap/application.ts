import type { Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { createPool } from '../db/pool.js';
import type { AppDeps } from '../http/contracts.js';
import { serve } from '../http/server.js';
import { createRunDriver, type RunDriver } from '../agent/execution/driver/driver.js';
import { runFollowupTick } from '../worker/followups.js';
import { loadHarnessServices } from './harness-services.js';
import { createRoutingRuntime } from '../agent/routing/index.js';
import { conversationMemorySources } from '../features/conversations/public.js';
import { createInvitedAccountService } from '../features/identity/public.js';
import { createMemoryService } from '../features/memory/public.js';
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
  let readinessPool: ReturnType<typeof createPool> = null;
  let driver: RunDriver | undefined;
  let server: Server | undefined;
  let worker: WorkerLoopHandle | undefined;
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
            driver?.shutdown().catch(() => undefined),
          ]);
        } finally {
          await pool?.end().catch(() => undefined);
          await readinessPool?.end().catch(() => undefined);
        }
      })();
    }
    return stopping;
  }

  try {
    const registry = await loadWorkspaceRegistry();
    const timeContext = loadTimeContext(process.env.TZDB_VERSION);
    driver = pool ? createRunDriver(pool) : undefined;
    const runtime = {
      pool,
      timeContext,
      runDriver: driver,
      harness: loadHarnessServices(),
      modelTransport: createUserModelTransport,
    };
    if (role === 'api' || role === 'all') {
      const connectionString = process.env.DATABASE_URL;
      if (connectionString) {
        readinessPool = createPool({
          connectionString,
          max: 1,
          connectionTimeoutMillis: 1500,
          statement_timeout: 1500,
          query_timeout: 1500,
        });
      }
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
        readinessPool,
        routing: createRoutingRuntime(),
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
    if (role === 'worker' || role === 'all')
      worker = startWorkerLoop({
        pool,
        timeContext,
        runFollowups: (reportError) => runFollowupTick(runtime, reportError),
      });
    return { role, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
