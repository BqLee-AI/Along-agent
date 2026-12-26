// Lightweight process-local + PostgreSQL LISTEN/NOTIFY wakeup hub.
// Never buffers private event payloads or maintains a second sequence space:
// signals carry only opaque IDs so subscribers re-check durable PostgreSQL facts.
import { Client, type ClientConfig, type Notification, type Pool, type PoolClient } from 'pg';
import { onAfterCommit } from './transaction.js';

export const SIGNAL_CHANNEL = 'along_signal';
const IDLE_DISCONNECT_MS = 1_000;
const RECONNECT_DELAYS_MS = [200, 500, 1_000, 2_000] as const;

export type WakeTopic = 'followups' | 'bot_openings' | 'channel_deliveries' | 'channel_inbound';

export type SignalMessage =
  | { k: 'run'; id: string }
  | { k: 'cancel'; id: string }
  | { k: 'bot_changed'; owner: string; bot: string }
  | { k: 'owner_disabled'; owner: string }
  | { k: 'desktop_revoke'; owner: string; device: string }
  | { k: 'wake'; topic: WakeTopic }
  | {
      k: 'revoke';
      owner: string;
      session?: string;
      keepSession?: string;
    };

export interface WakeSubscription {
  /**
   * Wait until a wakeup signal arrives, `signal` aborts, or `fallbackMs` elapses.
   * Signals arriving before `wait()` is entered are coalesced into a sticky dirty flag
   * so the read-DB -> subscribe handoff never misses a terminal or state transition.
   */
  wait(signal: AbortSignal, fallbackMs: number): Promise<'woken' | 'timeout' | 'aborted'>;
  /** Manually trigger this wakeup handle (e.g. when a revocation/reconnect check is requested). */
  wake(): void;
  /** Unregister immediately on close, revocation, or error to prevent leaks. */
  close(): void;
}

export interface ViewerTarget {
  ownerId: string;
  sessionId?: string | null;
}

export interface ListenClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: 'notification', listener: (msg: Notification) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  removeAllListeners(): unknown;
}

export interface SignalHubOptions {
  /** Disable process-local bus fanout so multi-instance tests force cross-connection PG NOTIFY. */
  isolateLocalBus?: boolean;
  /** Artificial delay before delivering PG NOTIFY messages (for race-condition tests). */
  notifyDelayMs?: number;
  /** Keep LISTEN connection idle timeout configurable for tests. */
  idleDisconnectMs?: number;
  /** Test hook invoked when a run subscription actually parks inside `wait()`. */
  onWaitEntered?: (runId: string) => void;
  /** Test hook to inject a controlled LISTEN client factory. */
  createClient?: (config: ClientConfig) => ListenClient;
}

interface RunListener {
  wake: () => void;
}

interface RevokeListener {
  target: ViewerTarget;
  onRevoke: () => void;
}

class LocalSignalBus {
  private readonly hubs = new Set<SignalHub>();

  register(hub: SignalHub): void {
    this.hubs.add(hub);
  }

  unregister(hub: SignalHub): void {
    this.hubs.delete(hub);
  }

  emit(message: SignalMessage): void {
    for (const hub of this.hubs) hub.dispatch(message);
  }
}

const processLocalBus = new LocalSignalBus();
const poolHubs = new WeakMap<Pool, SignalHub>();

function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}

function isWakeTopic(value: unknown): value is WakeTopic {
  return (
    value === 'followups' ||
    value === 'bot_openings' ||
    value === 'channel_deliveries' ||
    value === 'channel_inbound'
  );
}

function parseSignal(raw: string | undefined): SignalMessage | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const msg = parsed as Record<string, unknown>;
    if ((msg.k === 'run' || msg.k === 'cancel') && typeof msg.id === 'string') {
      return { k: msg.k, id: normalizeId(msg.id) };
    }
    if (msg.k === 'bot_changed' && typeof msg.owner === 'string' && typeof msg.bot === 'string') {
      return { k: 'bot_changed', owner: normalizeId(msg.owner), bot: normalizeId(msg.bot) };
    }
    if (msg.k === 'owner_disabled' && typeof msg.owner === 'string') {
      return { k: 'owner_disabled', owner: normalizeId(msg.owner) };
    }
    if (
      msg.k === 'desktop_revoke' &&
      typeof msg.owner === 'string' &&
      typeof msg.device === 'string'
    ) {
      return {
        k: 'desktop_revoke',
        owner: normalizeId(msg.owner),
        device: normalizeId(msg.device),
      };
    }
    if (msg.k === 'wake' && isWakeTopic(msg.topic)) {
      return { k: 'wake', topic: msg.topic };
    }
    if (msg.k === 'revoke' && typeof msg.owner === 'string') {
      return {
        k: 'revoke',
        owner: normalizeId(msg.owner),
        ...(typeof msg.session === 'string' ? { session: normalizeId(msg.session) } : {}),
        ...(typeof msg.keepSession === 'string'
          ? { keepSession: normalizeId(msg.keepSession) }
          : {}),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeMessage(message: SignalMessage): SignalMessage {
  if (message.k === 'run' || message.k === 'cancel') {
    return { k: message.k, id: normalizeId(message.id) };
  }
  if (message.k === 'bot_changed') {
    return {
      k: 'bot_changed',
      owner: normalizeId(message.owner),
      bot: normalizeId(message.bot),
    };
  }
  if (message.k === 'owner_disabled') {
    return { k: 'owner_disabled', owner: normalizeId(message.owner) };
  }
  if (message.k === 'desktop_revoke') {
    return {
      k: 'desktop_revoke',
      owner: normalizeId(message.owner),
      device: normalizeId(message.device),
    };
  }
  if (message.k === 'wake') {
    return message;
  }
  return {
    k: 'revoke',
    owner: normalizeId(message.owner),
    ...(message.session ? { session: normalizeId(message.session) } : {}),
    ...(message.keepSession ? { keepSession: normalizeId(message.keepSession) } : {}),
  };
}

function normalizeTarget(target: ViewerTarget): ViewerTarget {
  return {
    ownerId: normalizeId(target.ownerId),
    sessionId: target.sessionId ? normalizeId(target.sessionId) : target.sessionId,
  };
}

function revocationMatches(
  msg: Extract<SignalMessage, { k: 'revoke' }>,
  target: ViewerTarget,
): boolean {
  if (msg.owner !== target.ownerId) return false;
  if (msg.session) return target.sessionId === msg.session;
  if (msg.keepSession) {
    // Bulk revocation keeping one session only spares that exact web session.
    if (target.sessionId && target.sessionId === msg.keepSession) return false;
    return true;
  }
  // Account-wide deactivation or full revocation affects every viewer of this owner.
  return true;
}

/**
 * Coordinates in-process wakeup handles and a single lazily-started PostgreSQL LISTEN
 * connection per pool. Signals are lightweight accelerators only; callers remain
 * responsible for authoritative transactional checks against PostgreSQL.
 */
export class SignalHub {
  private readonly runListeners = new Map<string, Set<RunListener>>();
  private readonly cancelListeners = new Map<string, Set<() => void>>();
  private readonly botChangedListeners = new Map<string, Set<() => void>>();
  private readonly ownerDisabledListeners = new Map<string, Set<() => void>>();
  private readonly desktopRevokeListeners = new Map<string, Set<() => void>>();
  private readonly wakeListeners = new Map<WakeTopic, Set<() => void>>();
  private readonly revokeListeners = new Map<string, Set<RevokeListener>>();
  private readonly isolateLocalBus: boolean;
  private readonly idleDisconnectMs: number;
  private readonly onWaitEntered?: (runId: string) => void;
  private readonly createClient: (config: ClientConfig) => ListenClient;
  private notifyDelayMs: number;

  private client: ListenClient | null = null;
  private connecting: Promise<void> | null = null;
  private connected = false;
  private closed = false;
  private reconnectPaused = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private holdGateDepth = 0;
  private heldNotifications: SignalMessage[] = [];

  constructor(
    private readonly pool: Pool,
    options: SignalHubOptions = {},
  ) {
    this.isolateLocalBus = options.isolateLocalBus ?? false;
    this.notifyDelayMs = options.notifyDelayMs ?? 0;
    this.idleDisconnectMs = options.idleDisconnectMs ?? IDLE_DISCONNECT_MS;
    this.onWaitEntered = options.onWaitEntered;
    this.createClient = options.createClient ?? ((config) => new Client(config));
    if (!this.isolateLocalBus) processLocalBus.register(this);
  }

  /** Whether the PostgreSQL LISTEN control connection is currently healthy. */
  isConnected(): boolean {
    return this.connected && !this.closed;
  }

  /** Total active listener handles (exposed for leak tests). */
  get activeListenerCount(): number {
    let total = 0;
    for (const set of this.runListeners.values()) total += set.size;
    for (const set of this.cancelListeners.values()) total += set.size;
    for (const set of this.botChangedListeners.values()) total += set.size;
    for (const set of this.ownerDisabledListeners.values()) total += set.size;
    for (const set of this.desktopRevokeListeners.values()) total += set.size;
    for (const set of this.wakeListeners.values()) total += set.size;
    for (const set of this.revokeListeners.values()) total += set.size;
    return total;
  }

  /** Number of PG NOTIFY messages currently queued behind `holdNotifications()`. */
  get heldNotificationCount(): number {
    return this.heldNotifications.length;
  }

  /** Test control: adjust artificial delay on PG NOTIFY delivery. */
  setNotifyDelayMs(ms: number): void {
    this.notifyDelayMs = Math.max(0, ms);
  }

  /**
   * Test control: deterministically pause PG NOTIFY dispatch until the returned
   * release callback is invoked (without relying on wall-clock sleep windows).
   */
  holdNotifications(): () => void {
    this.holdGateDepth++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holdGateDepth = Math.max(0, this.holdGateDepth - 1);
      if (this.holdGateDepth === 0 && !this.closed && this.heldNotifications.length > 0) {
        const queued = this.heldNotifications;
        this.heldNotifications = [];
        for (const msg of queued) this.dispatch(msg);
      }
    };
  }

  /** Test control: force-close the LISTEN connection to exercise fallback and reconnect. */
  simulateDisconnect(options: { pauseReconnect?: boolean } = {}): void {
    this.reconnectPaused = options.pauseReconnect ?? false;
    if (this.reconnectPaused && this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const active = this.client;
    this.client = null;
    this.connected = false;
    if (active) {
      active.removeAllListeners();
      void active.end().catch(() => undefined);
    }
    // Wake already-waiting run & slow-consumer subscribers so they recheck PostgreSQL
    // and switch immediately from 30s connected wait to the bounded disconnected fallback.
    this.wakeAllSubscribers();
    if (!this.closed && !this.reconnectPaused && this.activeListenerCount > 0) {
      this.scheduleReconnect();
    }
  }

  /** Wait until the LISTEN connection is established (useful in multi-instance tests). */
  async ensureConnected(): Promise<boolean> {
    if (this.closed) return false;
    this.reconnectPaused = false;
    if (this.connected) return true;
    await this.startListening();
    return this.connected;
  }

  subscribeRun(runId: string): WakeSubscription {
    return this.subscribeIdWake(this.runListeners, runId, this.onWaitEntered);
  }

  private subscribeIdWake(
    registry: Map<string, Set<RunListener>>,
    id: string,
    onWaitEntered?: (normalizedId: string) => void,
  ): WakeSubscription {
    const key = normalizeId(id);
    let dirty = false;
    let disposed = false;
    let resolveWait: ((result: 'woken' | 'timeout' | 'aborted') => void) | null = null;

    const listener: RunListener = {
      wake: () => {
        if (disposed) return;
        if (resolveWait) {
          const resolve = resolveWait;
          resolveWait = null;
          resolve('woken');
        } else {
          // Coalesce signals arriving while the subscriber is reading PostgreSQL.
          dirty = true;
        }
      },
    };

    let set = registry.get(key);
    if (!set) {
      set = new Set();
      registry.set(key, set);
    }
    set.add(listener);
    this.onListenerAdded();

    return {
      wait: (signal: AbortSignal, fallbackMs: number) => {
        if (disposed || signal.aborted) return Promise.resolve('aborted');
        if (dirty) {
          dirty = false;
          return Promise.resolve('woken');
        }
        return new Promise<'woken' | 'timeout' | 'aborted'>((resolve) => {
          const finish = (outcome: 'woken' | 'timeout' | 'aborted') => {
            if (resolveWait === onWake) resolveWait = null;
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(outcome);
          };
          const onWake = (outcome: 'woken' | 'timeout' | 'aborted') => finish(outcome);
          const onAbort = () => finish('aborted');
          const timer = setTimeout(() => finish('timeout'), fallbackMs);
          timer.unref?.();
          resolveWait = onWake;
          signal.addEventListener('abort', onAbort, { once: true });
          if (disposed || signal.aborted) {
            finish('aborted');
          } else {
            onWaitEntered?.(key);
          }
        });
      },
      wake: () => listener.wake(),
      close: () => {
        if (disposed) return;
        disposed = true;
        if (resolveWait) {
          const resolve = resolveWait;
          resolveWait = null;
          resolve('aborted');
        }
        const bucket = registry.get(key);
        if (bucket) {
          bucket.delete(listener);
          if (bucket.size === 0) registry.delete(key);
        }
        this.onListenerRemoved();
      },
    };
  }

  subscribeRunCancel(runId: string, onCancel: () => void): () => void {
    const key = normalizeId(runId);
    let set = this.cancelListeners.get(key);
    if (!set) {
      set = new Set();
      this.cancelListeners.set(key, set);
    }
    set.add(onCancel);
    this.onListenerAdded();
    return () => {
      const bucket = this.cancelListeners.get(key);
      if (bucket) {
        bucket.delete(onCancel);
        if (bucket.size === 0) this.cancelListeners.delete(key);
      }
      this.onListenerRemoved();
    };
  }

  subscribeBotChanged(botId: string, onChanged: () => void): () => void {
    const key = normalizeId(botId);
    let set = this.botChangedListeners.get(key);
    if (!set) {
      set = new Set();
      this.botChangedListeners.set(key, set);
    }
    set.add(onChanged);
    this.onListenerAdded();
    return () => {
      const bucket = this.botChangedListeners.get(key);
      if (bucket) {
        bucket.delete(onChanged);
        if (bucket.size === 0) this.botChangedListeners.delete(key);
      }
      this.onListenerRemoved();
    };
  }

  subscribeOwnerDisabled(ownerId: string, onDisabled: () => void): () => void {
    const key = normalizeId(ownerId);
    let set = this.ownerDisabledListeners.get(key);
    if (!set) {
      set = new Set();
      this.ownerDisabledListeners.set(key, set);
    }
    set.add(onDisabled);
    this.onListenerAdded();
    return () => {
      const bucket = this.ownerDisabledListeners.get(key);
      if (bucket) {
        bucket.delete(onDisabled);
        if (bucket.size === 0) this.ownerDisabledListeners.delete(key);
      }
      this.onListenerRemoved();
    };
  }

  /**
   * Subscribe to revocation signals for a specific desktop companion device.
   * Listeners must re-verify durable PostgreSQL state on wakeup (reconnects
   * also trigger `wakeAllSubscribers()`).
   */
  subscribeDesktopDeviceRevocation(
    ownerId: string,
    deviceId: string,
    onRevoke: () => void,
  ): () => void {
    const key = `${normalizeId(ownerId)}:${normalizeId(deviceId)}`;
    let set = this.desktopRevokeListeners.get(key);
    if (!set) {
      set = new Set();
      this.desktopRevokeListeners.set(key, set);
    }
    set.add(onRevoke);
    this.onListenerAdded();
    return () => {
      const bucket = this.desktopRevokeListeners.get(key);
      if (bucket) {
        bucket.delete(onRevoke);
        if (bucket.size === 0) this.desktopRevokeListeners.delete(key);
      }
      this.onListenerRemoved();
    };
  }

  subscribeWakeTopic(topic: WakeTopic, onWake: () => void): () => void {
    let set = this.wakeListeners.get(topic);
    if (!set) {
      set = new Set();
      this.wakeListeners.set(topic, set);
    }
    set.add(onWake);
    this.onListenerAdded();
    return () => {
      const bucket = this.wakeListeners.get(topic);
      if (bucket) {
        bucket.delete(onWake);
        if (bucket.size === 0) this.wakeListeners.delete(topic);
      }
      this.onListenerRemoved();
    };
  }

  /** Directly wake local subscribers for a topic without any database write (e.g. slot release). */
  wakeTopicLocal(topic: WakeTopic): void {
    if (this.closed) return;
    const listeners = this.wakeListeners.get(topic);
    if (listeners) for (const fn of [...listeners]) fn();
  }

  subscribeViewerRevocation(target: ViewerTarget, onRevoke: () => void): () => void {
    const normalized = normalizeTarget(target);
    const entry: RevokeListener = { target: normalized, onRevoke };
    let set = this.revokeListeners.get(normalized.ownerId);
    if (!set) {
      set = new Set();
      this.revokeListeners.set(normalized.ownerId, set);
    }
    set.add(entry);
    this.onListenerAdded();
    return () => {
      const bucket = this.revokeListeners.get(normalized.ownerId);
      if (bucket) {
        bucket.delete(entry);
        if (bucket.size === 0) this.revokeListeners.delete(normalized.ownerId);
      }
      this.onListenerRemoved();
    };
  }

  dispatch(rawMessage: SignalMessage): void {
    if (this.closed) return;
    const message = normalizeMessage(rawMessage);
    if (message.k === 'run') {
      const listeners = this.runListeners.get(message.id);
      if (listeners) for (const listener of [...listeners]) listener.wake();
      return;
    }
    if (message.k === 'cancel') {
      const cancels = this.cancelListeners.get(message.id);
      if (cancels) for (const fn of [...cancels]) fn();
      const runs = this.runListeners.get(message.id);
      if (runs) for (const listener of [...runs]) listener.wake();
      return;
    }
    if (message.k === 'bot_changed') {
      const listeners = this.botChangedListeners.get(message.bot);
      if (listeners) for (const fn of [...listeners]) fn();
      return;
    }
    if (message.k === 'owner_disabled') {
      const listeners = this.ownerDisabledListeners.get(message.owner);
      if (listeners) for (const fn of [...listeners]) fn();
      return;
    }
    if (message.k === 'desktop_revoke') {
      const listeners = this.desktopRevokeListeners.get(`${message.owner}:${message.device}`);
      if (listeners) for (const fn of [...listeners]) fn();
      return;
    }
    if (message.k === 'wake') {
      const listeners = this.wakeListeners.get(message.topic);
      if (listeners) for (const fn of [...listeners]) fn();
      return;
    }
    if (message.k === 'revoke') {
      const revokes = this.revokeListeners.get(message.owner);
      if (revokes) {
        for (const entry of [...revokes]) {
          if (revocationMatches(message, entry.target)) entry.onRevoke();
        }
      }
    }
  }

  private wakeAllRuns(): void {
    for (const listeners of this.runListeners.values()) {
      for (const listener of [...listeners]) listener.wake();
    }
  }

  /** Wake every active subscriber when LISTEN becomes ready or drops so state is reconciled. */
  private wakeAllSubscribers(): void {
    this.wakeAllRuns();
    for (const listeners of this.cancelListeners.values()) {
      for (const fn of [...listeners]) fn();
    }
    for (const listeners of this.botChangedListeners.values()) {
      for (const fn of [...listeners]) fn();
    }
    for (const listeners of this.ownerDisabledListeners.values()) {
      for (const fn of [...listeners]) fn();
    }
    for (const listeners of this.desktopRevokeListeners.values()) {
      for (const fn of [...listeners]) fn();
    }
    for (const listeners of this.wakeListeners.values()) {
      for (const fn of [...listeners]) fn();
    }
    for (const listeners of this.revokeListeners.values()) {
      for (const entry of [...listeners]) entry.onRevoke();
    }
  }

  private onListenerAdded(): void {
    if (this.closed) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.connected && !this.connecting) {
      void this.startListening();
    }
  }

  private onListenerRemoved(): void {
    if (this.closed || this.activeListenerCount > 0) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (!this.client) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeListenerCount === 0) this.disconnectClient();
    }, this.idleDisconnectMs);
    this.idleTimer.unref?.();
  }

  private async startListening(): Promise<void> {
    if (this.closed || this.connected || this.reconnectPaused) return;
    if (this.connecting) return this.connecting;
    const task = (async () => {
      const opts = this.pool.options;
      const client = this.createClient({
        connectionString: opts.connectionString,
        host: opts.host,
        port: opts.port,
        database: opts.database,
        user: opts.user,
        password: opts.password,
        ssl: opts.ssl,
        application_name: 'along-signal-hub',
        connectionTimeoutMillis: 3_000,
      });
      const onNotification = (msg: Notification) => {
        if (msg.channel !== SIGNAL_CHANNEL) return;
        const parsed = parseSignal(msg.payload);
        if (!parsed) return;
        if (this.holdGateDepth > 0) {
          this.heldNotifications.push(parsed);
          return;
        }
        if (this.notifyDelayMs > 0) {
          const timer = setTimeout(() => {
            this.pendingTimers.delete(timer);
            if (this.holdGateDepth > 0) {
              this.heldNotifications.push(parsed);
            } else {
              this.dispatch(parsed);
            }
          }, this.notifyDelayMs);
          timer.unref?.();
          this.pendingTimers.add(timer);
        } else {
          this.dispatch(parsed);
        }
      };
      const onDrop = () => {
        if (this.client !== client) return;
        this.client = null;
        this.connected = false;
        client.removeAllListeners();
        void client.end().catch(() => undefined);
        // Immediately wake all run & slow-consumer subscribers so they recheck PostgreSQL
        // and switch from the 30s connected wait to the bounded disconnected fallback.
        this.wakeAllSubscribers();
        if (!this.closed && !this.reconnectPaused && this.activeListenerCount > 0) {
          this.scheduleReconnect();
        }
      };
      client.on('notification', onNotification);
      client.on('error', onDrop);
      client.on('end', onDrop);
      try {
        await client.connect();
        await client.query(`LISTEN ${SIGNAL_CHANNEL}`);
        if (this.closed || this.reconnectPaused) {
          client.removeAllListeners();
          await client.end().catch(() => undefined);
          return;
        }
        // Keep a dedicated LISTEN socket from pinning idle test processes open.
        const stream = (client as unknown as { connection?: { stream?: { unref?: () => void } } })
          .connection?.stream;
        stream?.unref?.();
        this.client = client;
        this.connected = true;
        this.reconnectAttempt = 0;
        // Reconcile on EVERY LISTEN establishment (both initial connect and reconnect)
        // so commits racing before LISTEN became active are never stuck until 30s fallback.
        this.wakeAllSubscribers();
        // If all listeners disconnected while connect was in flight, adopt the live client
        // and let the idle timer close it cleanly so any concurrent new subscriber reuses it
        // immediately instead of racing against an async `client.end()`.
        if (this.activeListenerCount === 0) this.onListenerRemoved();
      } catch {
        client.removeAllListeners();
        await client.end().catch(() => undefined);
      }
    })().finally(() => {
      this.connecting = null;
      // Re-verify invariant after `connecting` clears: if active listeners registered
      // while a failed/closing attempt was settling, ensure reconnect is scheduled.
      if (
        !this.closed &&
        !this.connected &&
        !this.reconnectPaused &&
        this.activeListenerCount > 0 &&
        !this.reconnectTimer
      ) {
        this.scheduleReconnect();
      }
    });
    this.connecting = task;
    return task;
  }

  private scheduleReconnect(): void {
    if (
      this.closed ||
      this.reconnectPaused ||
      this.reconnectTimer ||
      this.activeListenerCount === 0
    )
      return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]!;
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.startListening();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private disconnectClient(): void {
    const active = this.client;
    this.client = null;
    this.connected = false;
    if (active) {
      active.removeAllListeners();
      void active.end().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    processLocalBus.unregister(this);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.holdGateDepth = 0;
    this.heldNotifications = [];
    const active = this.client;
    this.client = null;
    this.connected = false;
    if (active) {
      active.removeAllListeners();
      await active.end().catch(() => undefined);
    }
  }
}

export function getSignalHub(pool: Pool): SignalHub {
  let hub = poolHubs.get(pool);
  if (!hub) {
    hub = new SignalHub(pool);
    poolHubs.set(pool, hub);
  }
  return hub;
}

export async function closeSignalHub(pool: Pool | null | undefined): Promise<void> {
  if (!pool) return;
  const hub = poolHubs.get(pool);
  if (!hub) return;
  poolHubs.delete(pool);
  await hub.close();
}

async function emitTransactionalSignal(
  client: PoolClient,
  rawMessage: SignalMessage,
): Promise<void> {
  const message = normalizeMessage(rawMessage);
  await client.query('SELECT pg_notify($1, $2)', [SIGNAL_CHANNEL, JSON.stringify(message)]);
  // Local wakeup fires only after COMMIT succeeds (never on ROLLBACK).
  onAfterCommit(client, () => processLocalBus.emit(message));
}

/** Notify local and remote subscribers that a Run appended visible events or changed status. */
export function notifyRunChanged(client: PoolClient, runId: string): Promise<void> {
  return emitTransactionalSignal(client, { k: 'run', id: runId });
}

/** Notify local and remote execution drivers/subscribers that a Run cancellation committed. */
export function notifyRunCancelled(client: PoolClient, runId: string): Promise<void> {
  return emitTransactionalSignal(client, { k: 'cancel', id: runId });
}

/** Notify local and remote in-flight sandbox jobs that a Bot config update committed. */
export function notifyBotChanged(
  client: PoolClient,
  ownerId: string,
  botId: string,
): Promise<void> {
  return emitTransactionalSignal(client, { k: 'bot_changed', owner: ownerId, bot: botId });
}

/** Notify local and remote execution drivers that an owner account was deactivated. */
export function notifyOwnerDisabled(client: PoolClient, ownerId: string): Promise<void> {
  return emitTransactionalSignal(client, { k: 'owner_disabled', owner: ownerId });
}

/** Notify local and remote API replicas that a desktop companion device was revoked. */
export function notifyDesktopDeviceRevoked(
  client: PoolClient,
  ownerId: string,
  deviceId: string,
): Promise<void> {
  return emitTransactionalSignal(client, {
    k: 'desktop_revoke',
    owner: ownerId,
    device: deviceId,
  });
}

/** Notify local and remote WakeablePollers that durable work for a topic changed. */
export function notifyWakeTopic(client: PoolClient, topic: WakeTopic): Promise<void> {
  return emitTransactionalSignal(client, { k: 'wake', topic });
}

/**
 * Emit a process-local wakeup for a topic immediately after a single-statement
 * PostgreSQL query that already issued `pg_notify` atomically.
 */
export function emitLocalWakeTopic(topic: WakeTopic): void {
  processLocalBus.emit({ k: 'wake', topic });
}

/** Notify local and remote SSE streams that an owner or session was revoked. */
export function notifyAuthRevoked(
  client: PoolClient,
  scope: {
    ownerId: string;
    sessionId?: string;
    keepSessionId?: string;
  },
): Promise<void> {
  return emitTransactionalSignal(client, {
    k: 'revoke',
    owner: scope.ownerId,
    ...(scope.sessionId ? { session: scope.sessionId } : {}),
    ...(scope.keepSessionId ? { keepSession: scope.keepSessionId } : {}),
  });
}
