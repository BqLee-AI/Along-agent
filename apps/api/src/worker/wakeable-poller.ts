// Event-driven, dynamic-sleep background poller replacing fixed high-frequency DB polling.
// Supports three distinct wakeup sources (design/08 & agent-runtime spec):
// 1. Transactional DB state changes via SignalHub PG LISTEN/NOTIFY + post-commit local wake
// 2. Process-local capacity events (e.g. RunDriver slot release in finally/acquire catch)
// 3. Local timers for nearest due/expiry/lease timestamps, batch backlog continuation, and fallback
import type { SignalHub, WakeTopic } from '../db/signal-hub.js';
import { runWithoutDbOwner } from '../db/rls-context.js';

export const DEFAULT_WAKEABLE_FALLBACK_MS = 15_000;
export const DEFAULT_WAKEABLE_DISCONNECTED_FALLBACK_MS = 2_500;
const DEFAULT_MIN_DELAY_MS = 25;
const DEFAULT_BACKLOG_DELAY_MS = 10;
const DEFAULT_ERROR_RETRY_MS = 2_000;

export interface WakeableTickResult {
  /** True when the tick hit a batch cap and made progress so remaining backlog should drain immediately. */
  hasMore?: boolean;
  /** True when the tick made zero progress due to transient errors and should apply error backoff. */
  hadErrors?: boolean;
  /** Milliseconds until the next known due/expiry/lease deadline from PostgreSQL clock_timestamp(), or null. */
  nextDelayMs?: number | null;
}

export interface WakeablePollerOptions {
  name: string;
  run: () => Promise<WakeableTickResult | void>;
  signalHub?: SignalHub | null;
  topic?: WakeTopic;
  /** Optional additional local wake subscriptions (e.g. `driver.onSlotReleased`). */
  subscribeWake?: ReadonlyArray<(onWake: () => void) => () => void>;
  /** Idle fallback interval when LISTEN is healthy (default 15_000ms, within 10–15s spec window). */
  fallbackMs?: number;
  /** Bounded fallback interval while LISTEN is disconnected (default 2_500ms). */
  disconnectedFallbackMs?: number;
  minDelayMs?: number;
  backlogDelayMs?: number;
  errorRetryMs?: number;
  /** Delay before the first tick (default 0ms for immediate startup catch-up). */
  initialDelayMs?: number;
  /** Keep Node/Bun event loop alive while timer is armed (true for worker-only processes). */
  keepAlive?: boolean;
  onError?: (error: unknown) => void;
}

export interface WakeablePollerHandle {
  /** Coalesced wakeup: runs immediately if sleeping, or schedules an immediate follow-up if a tick is in flight. */
  wake(): void;
  /** Stop scheduling new ticks, unsubscribe all wake sources, and await any in-flight tick. */
  stop(): Promise<void>;
  /** Total ticks completed (useful for idle QPS and wakeup assertions). */
  readonly completedTicks: number;
}

export function startWakeablePoller(options: WakeablePollerOptions): WakeablePollerHandle {
  const fallbackMs = options.fallbackMs ?? DEFAULT_WAKEABLE_FALLBACK_MS;
  const disconnectedFallbackMs =
    options.disconnectedFallbackMs ?? DEFAULT_WAKEABLE_DISCONNECTED_FALLBACK_MS;
  const minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
  const backlogDelayMs = options.backlogDelayMs ?? DEFAULT_BACKLOG_DELAY_MS;
  const errorRetryMs = options.errorRetryMs ?? DEFAULT_ERROR_RETRY_MS;
  const keepAlive = options.keepAlive ?? false;
  const onError =
    options.onError ??
    ((error: unknown) => console.error(`[worker] wakeable poller failed: ${options.name}`, error));

  let stopped = false;
  let running = false;
  let wakePending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeTick: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let completedTicks = 0;

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleIn(delayMs: number): void {
    if (stopped) return;
    clearTimer();
    timer = setTimeout(
      () => {
        timer = null;
        void executeTick();
      },
      Math.max(0, delayMs),
    );
    if (!keepAlive) timer.unref?.();
  }

  function computeSleepMs(result: WakeableTickResult | void, errored: boolean): number {
    if (result?.hasMore) return backlogDelayMs;
    let cap =
      options.signalHub && !options.signalHub.isConnected() ? disconnectedFallbackMs : fallbackMs;
    // Treat error retry as a bounded upper deadline, never overriding an earlier real
    // business due/expiry timestamp (`nextDelayMs`) or immediate backlog (`hasMore`).
    if (errored) cap = Math.min(cap, errorRetryMs);
    if (result?.nextDelayMs !== null && result?.nextDelayMs !== undefined) {
      if (!Number.isFinite(result.nextDelayMs)) return cap;
      return Math.min(cap, Math.max(minDelayMs, Math.ceil(result.nextDelayMs)));
    }
    return cap;
  }

  async function executeTick(): Promise<void> {
    if (stopped) return;
    if (running) {
      wakePending = true;
      return;
    }
    running = true;
    wakePending = false;
    let outcome: WakeableTickResult | void = undefined;
    let failed = false;
    const task = (async () => {
      try {
        // A post-commit wake may have scheduled this timer from an HTTP owner scope.
        outcome = await runWithoutDbOwner(options.run);
      } catch (error) {
        failed = true;
        onError(error);
      } finally {
        completedTicks++;
        running = false;
        activeTick = null;
        if (!stopped) {
          const errored = failed || outcome?.hadErrors === true;
          if (wakePending) {
            wakePending = false;
            scheduleIn(0);
          } else {
            scheduleIn(computeSleepMs(failed ? undefined : outcome, errored));
          }
        }
      }
    })();
    activeTick = task;
    await task;
  }

  function wake(): void {
    if (stopped) return;
    if (running) {
      // Coalesce wakeups arriving mid-tick so a concurrent commit or slot release is never lost.
      wakePending = true;
      return;
    }
    scheduleIn(0);
  }

  const unsubscribers: Array<() => void> = [];
  if (options.signalHub && options.topic) {
    unsubscribers.push(options.signalHub.subscribeWakeTopic(options.topic, wake));
  }
  if (options.subscribeWake) {
    for (const subscribe of options.subscribeWake) {
      unsubscribers.push(subscribe(wake));
    }
  }

  // Run an initial catch-up tick immediately unless caller requested a deferred start.
  scheduleIn(options.initialDelayMs ?? 0);

  return {
    wake,
    stop: () => {
      if (!stopping) {
        stopped = true;
        clearTimer();
        for (const unsub of unsubscribers) unsub();
        unsubscribers.length = 0;
        stopping = (async () => {
          await activeTick;
        })();
      }
      return stopping;
    },
    get completedTicks() {
      return completedTicks;
    },
  };
}

export interface PollerGroup {
  add(handle: WakeablePollerHandle): WakeablePollerHandle;
  addPoller(options: WakeablePollerOptions): WakeablePollerHandle;
  stop(): Promise<void>;
}

/** Manages a set of background wakeable pollers with unified idempotent shutdown. */
export function createPollerGroup(): PollerGroup {
  const pollers: WakeablePollerHandle[] = [];
  let stopping: Promise<void> | null = null;
  return {
    add(handle) {
      pollers.push(handle);
      return handle;
    },
    addPoller(options) {
      const handle = startWakeablePoller(options);
      pollers.push(handle);
      return handle;
    },
    stop() {
      stopping ??= Promise.all(pollers.map((poller) => poller.stop())).then(() => undefined);
      return stopping;
    },
  };
}

export interface BackgroundTaskRunner {
  trigger(): void;
  drain(): Promise<void>;
}

/** Single-flight fire-and-forget runner for slow decoupled background execution (with drain on stop). */
export function createBackgroundTaskRunner(
  run: () => Promise<unknown>,
  onError: (error: unknown) => void,
): BackgroundTaskRunner {
  let active: Promise<void> | undefined;
  return {
    trigger() {
      active ??= runWithoutDbOwner(run)
        .then(
          () => undefined,
          (error: unknown) => onError(error),
        )
        .finally(() => {
          active = undefined;
        });
    },
    async drain() {
      await active;
    },
  };
}
