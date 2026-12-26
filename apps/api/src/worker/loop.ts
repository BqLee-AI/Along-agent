// Worker loop: single-tick scheduler for the `worker`/`all` roles. Ticks run
// phases in strict order — cancel -> schedule -> claim -> send -> ack ->
// missed — each phase guarded by a serial tick lock plus per-row try/catch
// so one bad row never breaks the loop cycle. Main owns the scheduler pool;
// this loop owns a separate, single-connection notification receive pool.
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { createPool, DEFAULT_RECEIVE_POOL_MAX, type Pool } from '../db/pool.js';
import { getSignalHub, type SignalHub } from '../db/signal-hub.js';
import { OUTBOX_POLL_INTERVAL_MS, runCancelPhase } from '../features/tasks/public.js';
import { runSchedulePhase } from '../features/tasks/public.js';
import { runClaimPhase } from '../features/tasks/public.js';
import { runSendPhase } from '../features/tasks/public.js';
import { runAckPhase } from '../features/tasks/public.js';
import { advanceRecurringReminders, runMissedPhase } from '../features/tasks/public.js';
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
import {
  startWakeablePoller,
  type WakeablePollerHandle,
  type WakeableTickResult,
} from './wakeable-poller.js';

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
  let activeMailTick: Promise<void> | null = null;
  let activeNewsTick: Promise<void> | null = null;
  let activeChannelInboundPollTick: Promise<void> | null = null;
  let inboundPollTimer: ReturnType<typeof setTimeout> | null = null;
  const storage = configuredStorage();
  let activeStorageTick: Promise<void> | null = null;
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

  function mailTick(): void {
    if (!pool || activeMailTick || stopped) return;
    // Email IO has its own serial guard; it must not stall scheduler deadlines.
    activeMailTick = runIdentityMailTick(pool)
      .catch((error: unknown) => onError('identity-mail', error))
      .finally(() => {
        activeMailTick = null;
      });
  }

  // Keep worker-only roles alive even when every PG connection is idle.
  const timer = setInterval(() => {
    void tick();
    mailTick();
    if (pool && options.timeContext && !activeNewsTick && !stopped) {
      activeNewsTick = runNewsTick(pool, options.timeContext)
        .catch((error: unknown) => onError('news', error))
        .finally(() => {
          activeNewsTick = null;
        });
    }
  }, intervalMs);

  // Event-driven outbound channel delivery poller: wakes immediately when a delivery
  // is enqueued or a Run completes, instead of waiting for the 30s outbox fallback timer.
  const channelDeliveryPoller: WakeablePollerHandle | undefined = pool
    ? startWakeablePoller({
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
      })
    : undefined;

  // S3 latency must not delay scheduling or keep a stopped worker checking out clients.
  const inboundEnabled = Boolean(pool && options.channelInboundEnabled !== false);
  function scheduleInboundPoll(delayMs: number): void {
    if (!inboundEnabled || !pool || stopped) return;
    if (inboundPollTimer !== null) clearTimeout(inboundPollTimer);
    inboundPollTimer = setTimeout(() => {
      inboundPollTimer = null;
      if (!pool || activeChannelInboundPollTick || stopped) return;
      let nextDelay = DEFAULT_INBOUND_POLL_INTERVAL_MS;
      activeChannelInboundPollTick = runChannelInboundPollTick({
        pool,
        workerId,
        onError,
      })
        .then((res) => {
          if (res.accepted > 0) nextDelay = INBOUND_POLL_BUSY_DELAY_MS;
          else if (res.polled > 0) nextDelay = INBOUND_POLL_ACTIVE_DELAY_MS;
        })
        .catch((error: unknown) => onError('channel-inbound-poll', error))
        .finally(() => {
          activeChannelInboundPollTick = null;
          scheduleInboundPoll(nextDelay);
        });
    }, delayMs);
    inboundPollTimer.unref?.();
  }
  if (inboundEnabled) {
    scheduleInboundPoll(DEFAULT_INBOUND_POLL_INTERVAL_MS);
  }

  const inboundConsumePoller: WakeablePollerHandle | undefined =
    inboundEnabled && pool
      ? startWakeablePoller({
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
        })
      : undefined;
  const storageTimer =
    pool && storage
      ? setInterval(() => {
          if (activeStorageTick || stopped) return;
          activeStorageTick = runStorageGcTick(pool, storage)
            .catch((error: unknown) => onError('storage-gc', error))
            .finally(() => {
              activeStorageTick = null;
            });
        }, 30_000)
      : undefined;

  const { runFollowups } = options;
  function reportFollowupError(error: unknown): void {
    if (options.onError) options.onError('followups', error);
    else console.error('[worker] phase failed: followups', error);
  }
  const followupPoller: WakeablePollerHandle | undefined =
    pool && runFollowups
      ? startWakeablePoller({
          name: 'followups',
          run: () => runFollowups(reportFollowupError),
          signalHub: resolvedSignalHub,
          topic: 'followups',
          subscribeWake: options.subscribeFollowupWake ? [options.subscribeFollowupWake] : [],
          fallbackMs: options.followupFallbackMs ?? FOLLOWUP_POLL_INTERVAL_MS,
          onError: reportFollowupError,
        })
      : undefined;

  return {
    stop: () => {
      if (!stopping) {
        stopped = true;
        clearInterval(timer);
        clearInterval(storageTimer);
        if (inboundPollTimer !== null) {
          clearTimeout(inboundPollTimer);
          inboundPollTimer = null;
        }
        stopping = (async () => {
          try {
            await Promise.all([
              activeTick,
              activeMailTick,
              activeNewsTick,
              channelDeliveryPoller?.stop(),
              activeChannelInboundPollTick,
              inboundConsumePoller?.stop(),
              activeStorageTick,
              followupPoller?.stop(),
            ]);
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
