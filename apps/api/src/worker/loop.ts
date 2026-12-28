// Worker loop: single-tick scheduler for the `worker`/`all` roles. Ticks run
// phases in strict order — cancel -> schedule -> claim -> send -> ack ->
// missed — each phase guarded by a serial tick lock plus per-row try/catch
// so one bad row never breaks the loop cycle. Main owns the scheduler pool;
// this loop owns a separate, single-connection notification receive pool.
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { createPool, DEFAULT_RECEIVE_POOL_MAX, type Pool } from '../db/pool.js';
import { getSignalHub, type SignalHub } from '../db/signal-hub.js';
import {
  advanceRecurringReminders,
  OUTBOX_POLL_INTERVAL_MS,
  runAckPhase,
  runCancelPhase,
  runClaimPhase,
  runMissedPhase,
  runSchedulePhase,
  runSendPhase,
} from '../features/tasks/public.js';
import { createLocalInAppProvider } from '../features/notifications/public.js';
import { runIdentityMailTick } from '../features/identity/public.js';
import { runStorageGcTick } from '../features/storage/public.js';
import { configuredStorage } from '../platform/object-storage/index.js';
import { runNewsTick } from '../features/news-briefings/worker.js';
import type { ExternalActionConfig } from '../features/approvals/public.js';
import type { ProactiveService } from '../features/proactive-service/public.js';
import type { StandingTasksService } from '../features/standing-tasks/public.js';
import type { TimeContext } from '../features/time/public.js';
import type { ConversationDeps } from '../agent/execution/contracts.js';
import { runUnifiedChannelDeliveryTick } from './channel-deliveries.js';
import {
  DEFAULT_INBOUND_CONSUME_INTERVAL_MS,
  DEFAULT_INBOUND_POLL_INTERVAL_MS,
  runChannelInboundConsumeTick,
  runChannelInboundPollTick,
} from './channel-inbound.js';
import { FOLLOWUP_POLL_INTERVAL_MS } from './followups.js';
import { createPollerGroup, type WakeableTickResult } from './wakeable-poller.js';

const schedulerTicks = channel('along.scheduler.tick');

export interface WorkerLoopOptions {
  pool?: Pool | null;
  intervalMs?: number;
  workerId?: string;
  onError?: (phase: string, err: unknown) => void;
  timeContext?: TimeContext;
  standingTasks?: Pick<StandingTasksService, 'prepareWechatDelivery' | 'verifyWechatDelivery'>;
  proactiveService?: Pick<ProactiveService, 'prepareWechatDelivery' | 'verifyWechatDelivery'>;
  externalActionConfig?: ExternalActionConfig;
  runFollowups?: (reportError: (error: unknown) => void) => Promise<WakeableTickResult | void>;
  /** Optional local wake subscription (e.g. `driver.onSlotReleased`) for followups. */
  subscribeFollowupWake?: (onWake: () => void) => () => void;
  signalHub?: SignalHub | null;
  followupFallbackMs?: number;
  conversationDeps?: ConversationDeps;
  channelInboundEnabled?: boolean;
}

export interface WorkerLoopHandle {
  stop: () => Promise<void>;
  tick: () => Promise<void>;
  workerId: string;
}

const CHANNEL_DELIVERY_BATCH_SIZE = 16;
const INBOUND_POLL_BUSY_DELAY_MS = 50;
const INBOUND_POLL_ACTIVE_DELAY_MS = 200;
const STORAGE_GC_INTERVAL_MS = 30_000;

export function startWorkerLoop(options: WorkerLoopOptions = {}): WorkerLoopHandle {
  const pool = options.pool ?? null;
  const intervalMs = options.intervalMs ?? OUTBOX_POLL_INTERVAL_MS;
  const workerId = options.workerId ?? `worker-${randomUUID()}`;
  const onError = options.onError ?? (() => undefined);
  const resolvedSignalHub = pool ? (options.signalHub ?? getSignalHub(pool)) : null;
  // pg hides explicit passwords from enumeration on Pool.options.
  // Keep a dedicated 1-connection receive pool so runSendPhase holding a task lock on
  // the main pool can never deadlock on local in-app notification intake (v0-safety-contract).
  const receivePool = pool
    ? createPool({
        ...pool.options,
        password: pool.options.password,
        max: DEFAULT_RECEIVE_POOL_MAX,
      })
    : null;
  const provider = receivePool ? createLocalInAppProvider(receivePool) : null;
  let activeTick: Promise<void> | null = null;
  let stopped = false;
  let stopping: Promise<void> | null = null;

  async function runTick(): Promise<void> {
    if (!pool || !provider) return;
    let success = true;
    async function runPhase(name: string, fn: () => Promise<unknown>): Promise<void> {
      try {
        await fn();
      } catch (err) {
        success = false;
        onError(name, err);
      }
    }
    await runPhase('cancel', () => runCancelPhase(pool));
    await runPhase('schedule', () => runSchedulePhase(pool));
    await runPhase('claim', () => runClaimPhase(pool, workerId));
    await runPhase('send', () => runSendPhase(pool, provider));
    await runPhase('ack', () => runAckPhase(pool));
    await runPhase('missed', () => runMissedPhase(pool));
    // Start a fresh transaction: delivery must never acquire a series lock under a task lock.
    const time = options.timeContext;
    if (time) await runPhase('recurring', () => advanceRecurringReminders(pool, time));
    if (schedulerTicks.hasSubscribers) schedulerTicks.publish({ workerId, success });
  }

  function tick(): Promise<void> {
    // Serial guard: a slow tick never overlaps the next one.
    if (activeTick || stopped) return Promise.resolve();
    activeTick = runTick().finally(() => {
      activeTick = null;
    });
    return activeTick;
  }

  // Keep worker-only roles alive even when every PG connection is idle.
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  const pollers = createPollerGroup();
  const storage = configuredStorage();
  const inboundEnabled = Boolean(pool && options.channelInboundEnabled !== false);
  const { runFollowups } = options;

  if (pool) {
    // Email IO and news ticks run on independent serial pollers so they never stall scheduler deadlines.
    pollers.addPoller({
      name: 'identity-mail',
      initialDelayMs: intervalMs,
      fallbackMs: intervalMs,
      errorRetryMs: intervalMs,
      run: async () => {
        await runIdentityMailTick(pool);
      },
      onError: (error) => onError('identity-mail', error),
    });

    const newsTime = options.timeContext;
    if (newsTime) {
      pollers.addPoller({
        name: 'news',
        initialDelayMs: intervalMs,
        fallbackMs: intervalMs,
        errorRetryMs: intervalMs,
        run: async () => {
          await runNewsTick(pool, newsTime);
        },
        onError: (error) => onError('news', error),
      });
    }

    // Event-driven outbound channel delivery poller: wakes immediately on enqueue/Run completion.
    pollers.addPoller({
      name: 'channel-deliveries',
      run: async () => {
        const res = await runUnifiedChannelDeliveryTick(pool, {
          standingTasks: options.standingTasks,
          proactiveService: options.proactiveService,
          externalActionConfig: options.externalActionConfig,
          batchSize: CHANNEL_DELIVERY_BATCH_SIZE,
        });
        return { hasMore: res.processed >= CHANNEL_DELIVERY_BATCH_SIZE };
      },
      signalHub: resolvedSignalHub,
      topic: 'channel_deliveries',
      fallbackMs: intervalMs,
      onError: (error) => onError('channel-deliveries', error),
    });

    if (inboundEnabled) {
      // Adaptive backoff poller: stays brisk while messages arrive, backs off when idle.
      pollers.addPoller({
        name: 'channel-inbound-poll',
        initialDelayMs: DEFAULT_INBOUND_POLL_INTERVAL_MS,
        fallbackMs: DEFAULT_INBOUND_POLL_INTERVAL_MS,
        minDelayMs: INBOUND_POLL_BUSY_DELAY_MS,
        errorRetryMs: DEFAULT_INBOUND_POLL_INTERVAL_MS,
        run: async () => {
          const res = await runChannelInboundPollTick({ pool, workerId, onError });
          return {
            nextDelayMs:
              res.accepted > 0
                ? INBOUND_POLL_BUSY_DELAY_MS
                : res.polled > 0
                  ? INBOUND_POLL_ACTIVE_DELAY_MS
                  : null,
          };
        },
        onError: (error) => onError('channel-inbound-poll', error),
      });

      pollers.addPoller({
        name: 'channel-inbound-consume',
        run: async () => {
          const res = await runChannelInboundConsumeTick({
            pool,
            workerId,
            ...(options.conversationDeps ? { conversationDeps: options.conversationDeps } : {}),
            onError,
          });
          return { hasMore: res.consumed > 0 };
        },
        signalHub: resolvedSignalHub,
        topic: 'channel_inbound',
        fallbackMs: DEFAULT_INBOUND_CONSUME_INTERVAL_MS,
        onError: (error) => onError('channel-inbound-consume', error),
      });
    }

    if (storage) {
      // S3 latency must not delay scheduling or keep a stopped worker checking out clients.
      pollers.addPoller({
        name: 'storage-gc',
        initialDelayMs: STORAGE_GC_INTERVAL_MS,
        fallbackMs: STORAGE_GC_INTERVAL_MS,
        errorRetryMs: STORAGE_GC_INTERVAL_MS,
        run: async () => {
          await runStorageGcTick(pool, storage);
        },
        onError: (error) => onError('storage-gc', error),
      });
    }

    if (runFollowups) {
      const reportFollowupError = (error: unknown): void => {
        if (options.onError) options.onError('followups', error);
        else console.error('[worker] phase failed: followups', error);
      };
      pollers.addPoller({
        name: 'followups',
        run: () => runFollowups(reportFollowupError),
        signalHub: resolvedSignalHub,
        topic: 'followups',
        subscribeWake: options.subscribeFollowupWake ? [options.subscribeFollowupWake] : [],
        fallbackMs: options.followupFallbackMs ?? FOLLOWUP_POLL_INTERVAL_MS,
        onError: reportFollowupError,
      });
    }
  }

  return {
    stop: () => {
      if (!stopping) {
        stopped = true;
        clearInterval(timer);
        stopping = (async () => {
          try {
            await Promise.all([activeTick, pollers.stop()]);
          } finally {
            await receivePool?.end();
          }
        })();
      }
      return stopping;
    },
    tick,
    workerId,
  };
}
