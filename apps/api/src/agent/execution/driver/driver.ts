import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool, type PoolClient } from 'pg';
import { resolveOwnershipPoolMax } from '../../../db/pool.js';
import { ownerRankSql } from '../../../platform/scheduling/fairness.js';
import { getSignalHub, type SignalHub } from '../../../db/signal-hub.js';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';
import type { ContinueCompact, ConversationDeps, RunContext } from '../contracts.js';
import { executeAttempt } from '../../runtime/execute.js';
import {
  commitRetiredTerminal,
  isActiveV2Run,
  isServerOwnedLifecycle,
  latestAttemptId,
  lockRun,
  failCompact,
  failCompactCandidates,
  recordCompactUsage,
} from '../../../features/conversations/public.js';
import { RunOwnership } from './ownership.js';
import { withSystemClient } from '../../../db/transaction.js';
import { runWithDbOwner } from '../../../db/rls-context.js';
import { commitTerminal } from '../result/commit.js';
import { isActiveOwner } from '../../../features/identity/public.js';

async function interruptPausedCompact(
  client: PoolClient,
  context: Pick<
    RunContext,
    'ownerId' | 'conversationId' | 'runId' | 'attemptId' | 'requestId' | 'ownership'
  >,
  code: string,
): Promise<void> {
  const operation = (
    await client.query<{
      pause_id: string;
      status: string;
      call_started: boolean;
      usage_recorded: boolean;
      summary_id: string | null;
      candidate_status: string;
    }>(
      `SELECT p.id AS pause_id,o.status,o.call_started,o.usage_recorded,o.summary_id,o.candidate_status
      FROM harness_pauses p JOIN compact_operations o ON o.pause_id=p.id
      WHERE p.owner_id=$1 AND p.run_id=$2 AND p.attempt_id=$3 AND p.state='paused' AND p.reason='runtime'
      FOR UPDATE OF p,o`,
      [context.ownerId, context.runId, context.attemptId],
    )
  ).rows[0];
  if (!operation) return;
  const binding = { ...context, pauseId: operation.pause_id };
  if (operation.call_started && !operation.usage_recorded)
    await recordCompactUsage(client, binding, null);
  if (operation.status === 'pending' || operation.status === 'running')
    await failCompact(client, binding, code);
  else if (
    operation.status === 'published' &&
    operation.summary_id &&
    operation.candidate_status === 'pending'
  )
    await failCompactCandidates(client, binding, operation.summary_id, code);
  const failedPayload = {
    conversation_id: context.conversationId,
    run_id: context.runId,
    error: { code, message: '服务端 compact 执行中断。', http_status: 503 },
  };
  const runFrozen = (
    await client.query<{
      frozen_context: {
        execution_profile?: string;
        authorization_revision?: string;
        compactControl?: boolean;
      } | null;
    }>(`SELECT frozen_context FROM agent_runs WHERE id=$1 AND owner_id=$2`, [
      context.runId,
      context.ownerId,
    ])
  ).rows[0]?.frozen_context;
  if (isActiveV2Run(runFrozen)) {
    await commitTerminal(client, context, 'failed', failedPayload, {
      preserveAttemptStatus: true,
    });
  } else {
    await commitRetiredTerminal(client, context, 'failed', failedPayload, {
      preserveAttemptStatus: true,
    });
  }
}

export const ORPHAN_SCAN_INTERVAL_MS = 5_000;
// Active-Run safety check interval (0 idle QPS since it runs only during active execution):
// API cancel/disable aborts immediately via PG NOTIFY, while 2s keeps out-of-band SQL
// disablement and disconnected control channels within the 3s acceptance boundary.
export const CONNECTED_CONTROL_CHECK_MS = 2_000;
export const DISCONNECTED_CONTROL_CHECK_MS = 2_000;
const MAX_ORPHAN_SCAN_PAGES = 16;
const ORPHAN_SCAN_CONTINUATION_MS = 50;

export interface RunDriverOptions {
  /** Cross-owner recovery requires worker-capable connection settings; disable on HTTP pools. */
  orphanScan?: boolean;
  /** Override orphan scanner interval (default 5_000ms to keep 6–8s crash recovery window). */
  orphanScanIntervalMs?: number;
  /** Maximum 32-row pages scanned per pass before yielding briefly to continue wrapping (default 16). */
  orphanScanMaxPages?: number;
  /** Periodic control safety check when LISTEN is healthy (default 2_000ms). */
  connectedCheckIntervalMs?: number;
  /** Bounded control fallback check while LISTEN is disconnected (default 2_000ms). */
  disconnectedCheckIntervalMs?: number;
  /** Optional explicit SignalHub (useful for multi-instance / isolated-bus tests). */
  signalHub?: SignalHub | null;
}

/** Use the control pool's connection settings, with a separate bounded pool. */
export function createRunDriver(pool: Pool, options: RunDriverOptions = {}): RunDriver {
  const max = resolveOwnershipPoolMax();
  const ownershipPool = new Pool({
    ...pool.options,
    password: pool.options.password,
    max,
    connectionTimeoutMillis: 3000,
    statement_timeout: 20_000,
    query_timeout: 25_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 1000,
  });
  ownershipPool.on('error', () => console.error('[run-owner] idle connection lost'));
  return new RunDriver(ownershipPool, max - 1, options);
}

// The lock pool is separate from the control pool: cancellation and reads must
// remain available even while all execution slots are occupied.
export class RunDriver {
  private slots = 0;
  private capacityBlocked = false;
  private stopping = false;
  private readonly executions = new Set<Promise<void>>();
  private readonly owners = new Set<RunOwnership>();
  private readonly slotReleaseListeners = new Set<() => void>();
  private readonly scanner?: NodeJS.Timeout;
  private scanContinuationTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly orphanScanMaxPages: number;
  private readonly connectedCheckIntervalMs: number;
  private readonly disconnectedCheckIntervalMs: number;
  private readonly signalHub: SignalHub | null;
  private scanning = false;
  private readonly scanned: string[] = [];

  constructor(
    private readonly ownershipPool: Pool,
    private readonly capacity = 4,
    options: RunDriverOptions = {},
  ) {
    this.orphanScanMaxPages = Math.max(1, options.orphanScanMaxPages ?? MAX_ORPHAN_SCAN_PAGES);
    this.connectedCheckIntervalMs = options.connectedCheckIntervalMs ?? CONNECTED_CONTROL_CHECK_MS;
    this.disconnectedCheckIntervalMs =
      options.disconnectedCheckIntervalMs ?? DISCONNECTED_CONTROL_CHECK_MS;
    this.signalHub = options.signalHub ?? null;
    if (options.orphanScan === false) return;
    this.scanner = setInterval(() => {
      void this.scan();
    }, options.orphanScanIntervalMs ?? ORPHAN_SCAN_INTERVAL_MS);
    this.scanner.unref();
    void this.scan();
  }

  /**
   * Register a process-local listener invoked whenever an execution capacity slot
   * is actually released (after `owner.close()` in `release()` or on failed `acquire()`).
   */
  onSlotReleased(listener: () => void): () => void {
    this.slotReleaseListeners.add(listener);
    return () => {
      this.slotReleaseListeners.delete(listener);
    };
  }

  private notifySlotReleased(): void {
    for (const listener of [...this.slotReleaseListeners]) {
      try {
        listener();
      } catch {
        // Best-effort local wakeup must never disrupt slot accounting.
      }
    }
  }

  async acquire(runId: string, waitForLock = false): Promise<RunOwnership> {
    if (this.stopping || this.slots >= this.capacity) {
      if (!this.stopping) this.capacityBlocked = true;
      throw stateConflict('server-owned execution capacity unavailable');
    }
    this.slots++;
    try {
      const deadline = Date.now() + (waitForLock ? 3000 : 0);
      for (;;) {
        const owner = await RunOwnership.tryAcquire(this.ownershipPool, runId);
        if (owner) {
          if (this.stopping) {
            await owner.close();
            throw stateConflict('server-owned execution is shutting down');
          }
          this.owners.add(owner);
          return owner;
        }
        if (this.stopping || Date.now() >= deadline)
          throw stateConflict('Run already has an execution owner');
        await delay(50);
      }
    } catch (error) {
      this.slots--;
      // Only wake local schedulers on failed `acquire()` if another caller actually hit
      // the capacity cap while this attempt was in flight; prevents infinite self-wake
      // error loops when ownership connections are failing under non-full capacity.
      if (this.capacityBlocked) {
        this.capacityBlocked = false;
        this.notifySlotReleased();
      }
      throw error;
    }
  }

  async release(
    owner: RunOwnership,
    options: { notifyOnlyIfCapacityBlocked?: boolean } = {},
  ): Promise<void> {
    if (!this.owners.delete(owner)) return;
    try {
      await owner.close();
    } finally {
      this.slots--;
      const shouldNotify =
        !this.stopping && (!options.notifyOnlyIfCapacityBlocked || this.capacityBlocked);
      this.capacityBlocked = false;
      if (shouldNotify) this.notifySlotReleased();
    }
  }

  start(
    deps: ConversationDeps,
    context: RunContext,
    continueCompact: ContinueCompact,
  ): Promise<void> {
    const owner = context.ownership;
    if (!owner || !this.owners.has(owner) || this.stopping)
      throw stateConflict('Run execution owner unavailable');
    let current = context;
    const interrupted = new AbortController();
    const hub = this.signalHub ?? (deps.pool ? getSignalHub(deps.pool) : null);
    let finished = false;
    let checking = false;
    let recheckPending = false;
    let checkTimer: ReturnType<typeof setTimeout> | null = null;

    const clearCheckTimer = () => {
      if (checkTimer !== null) {
        clearTimeout(checkTimer);
        checkTimer = null;
      }
    };

    const scheduleNextCheck = () => {
      if (finished || owner.signal.aborted || interrupted.signal.aborted) return;
      clearCheckTimer();
      const delayMs = hub?.isConnected()
        ? this.connectedCheckIntervalMs
        : this.disconnectedCheckIntervalMs;
      checkTimer = setTimeout(() => {
        checkTimer = null;
        void recheckInterrupt();
      }, delayMs);
      checkTimer.unref?.();
    };

    // Event-driven control verification: post-commit cancel / owner-deactivation signals
    // (local or remote via PG NOTIFY) trigger an immediate authoritative DB check;
    // when LISTEN is down, bounded disconnected fallback guarantees convergence.
    const recheckInterrupt = async (): Promise<void> => {
      if (finished || owner.signal.aborted || interrupted.signal.aborted) return;
      if (checking) {
        recheckPending = true;
        return;
      }
      clearCheckTimer();
      checking = true;
      recheckPending = false;
      try {
        const shouldInterrupt = await owner.transaction(async (client) => {
          const attemptId = await latestAttemptId(client, current.ownerId, current.runId);
          const locked = await lockRun(client, { ...current, attemptId }, false, false);
          await owner.assert(client, current.runId, attemptId);
          return (
            !['running', 'paused'].includes(locked.run.status) ||
            (locked.run.status === 'running' && locked.attempt.status !== 'running') ||
            !(await isActiveOwner(client, current.ownerId))
          );
        });
        if (shouldInterrupt) interrupted.abort();
      } catch (error) {
        console.error('[run-driver] recheckInterrupt revoking ownership', {
          runId: current.runId,
          name: error instanceof Error ? error.name : typeof error,
          code: error instanceof ApplicationError ? error.errorCode : undefined,
          message: error instanceof Error ? error.message.slice(0, 240) : String(error),
        });
        owner.revoke();
      } finally {
        checking = false;
        if (!finished && !owner.signal.aborted && !interrupted.signal.aborted) {
          if (recheckPending) {
            recheckPending = false;
            void recheckInterrupt();
          } else {
            scheduleNextCheck();
          }
        }
      }
    };

    let checkQueued = false;
    const onControlSignal = () => {
      if (finished || owner.signal.aborted || interrupted.signal.aborted || checkQueued) return;
      // Coalesce synchronous duplicate wakeups (e.g. wakeAllSubscribers hitting both
      // cancel and owner-disabled listeners) into a single DB verification.
      checkQueued = true;
      queueMicrotask(() => {
        checkQueued = false;
        void recheckInterrupt();
      });
    };
    const unsubCancel = hub?.subscribeRunCancel(current.runId, onControlSignal);
    const unsubOwnerDisabled = hub?.subscribeOwnerDisabled(current.ownerId, onControlSignal);
    scheduleNextCheck();

    const deadline = setTimeout(() => owner.revoke(), 5 * 60_000);
    deadline.unref();
    const execution = runWithDbOwner(context.ownerId, async () => {
      for (;;) {
        await executeAttempt(deps, current, async () => true, { interruption: interrupted.signal });
        if (owner.signal.aborted || interrupted.signal.aborted) break;
        const next = await continueCompact(deps, current, interrupted.signal);
        if (!next) break;
        current = next;
      }
    })
      .catch(async (error: unknown) => {
        if (owner.signal.aborted) return;
        try {
          await owner.transaction(async (client) => {
            const attemptId = await latestAttemptId(client, current.ownerId, current.runId);
            const binding = { ...current, attemptId };
            const locked = await lockRun(client, binding, false);
            await owner.assert(client, current.runId, attemptId);
            if (locked.run.status === 'paused')
              await interruptPausedCompact(
                client,
                binding,
                error instanceof ApplicationError ? error.errorCode : 'COMPACT_RUNTIME_FAILED',
              );
          });
        } catch {
          // Cancellation, authorization loss or database outage wins. The
          // worker's orphan scanner retries recovery once ownership is released.
        }
      })
      .finally(async () => {
        finished = true;
        clearCheckTimer();
        unsubCancel?.();
        unsubOwnerDisabled?.();
        clearTimeout(deadline);
        await this.release(owner);
      });
    this.executions.add(execution);
    void execution.catch(() => undefined).finally(() => this.executions.delete(execution));
    return execution;
  }

  private async scan(): Promise<void> {
    if (this.stopping || this.scanning) return;
    if (this.scanContinuationTimer !== null) {
      clearTimeout(this.scanContinuationTimer);
      this.scanContinuationTimer = null;
    }
    this.scanning = true;
    // One bounded ownership connection is reserved for recovery; using
    // the unbounded control pool can strand every later scan on a blackhole.
    // Advance boundedly across full 32-row pages within a single sweep; if the page
    // budget is reached before wrapping, schedule a brief continuation instead of
    // waiting another full 5s interval so orphan recovery stays inside 6–8s.
    let shouldContinue = false;
    try {
      for (let page = 0; page < this.orphanScanMaxPages && !this.stopping; page++) {
        const candidates = await withSystemClient(this.ownershipPool, (client) =>
          client.query<{
            id: string;
            owner_id: string;
            conversation_id: string;
          }>(
            `SELECT r.id,r.owner_id,r.conversation_id FROM agent_runs r
           JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
           LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
           WHERE h.bot_id IS NULL AND r.frozen_context->>'execution_lifecycle' IN ('server-owned','server-owned-skills/1')
             AND (r.status='running' OR (r.status='paused' AND EXISTS (
               SELECT 1 FROM harness_pauses p WHERE p.run_id=r.id AND p.state='paused' AND p.reason='runtime'
             ))) AND NOT (r.id=ANY($1::uuid[]))
           ORDER BY ${ownerRankSql('r.owner_id', 'r.created_at,r.id')},r.created_at,r.id LIMIT 32`,
            [this.scanned],
          ),
        );
        const hasMorePages = candidates.rows.length === 32;
        // Recovery removes rows and changes subsequent ranks. Neither OFFSET nor an id
        // cursor is safe. Exclude each probe (including failed repairs) until wrap.
        for (const row of candidates.rows) {
          if (this.stopping) break;
          if (hasMorePages) this.scanned.push(row.id);
          const owner = await RunOwnership.tryAcquire(this.ownershipPool, row.id, row.owner_id);
          if (!owner) continue;
          try {
            await owner.transaction(async (client) => {
              await owner.assert(client, row.id);
              const attemptId = await latestAttemptId(client, row.owner_id, row.id);
              const binding = {
                ownerId: row.owner_id,
                conversationId: row.conversation_id,
                runId: row.id,
                attemptId,
                requestId: randomUUID(),
              };
              const locked = await lockRun(client, binding, false, false);
              if (locked.run.status === 'paused' && locked.attempt.status === 'done') {
                await interruptPausedCompact(client, binding, 'COMPACT_RUNTIME_INTERRUPTED');
                return;
              }
              if (
                locked.run.status !== 'running' ||
                locked.attempt.status !== 'running' ||
                !isServerOwnedLifecycle(locked.run.frozen_context?.execution_lifecycle)
              )
                return;
              await client.query(
                "UPDATE run_attempts SET status='fenced_out',ended_at=now() WHERE id=$1",
                [attemptId],
              );
              await owner.assert(client, row.id);
              const failedPayload = {
                conversation_id: row.conversation_id,
                run_id: row.id,
                error: {
                  code: 'HARNESS_UNAVAILABLE',
                  message: '服务端执行中断。',
                  http_status: 503,
                },
              };
              if (isActiveV2Run(locked.run.frozen_context)) {
                await commitTerminal(client, binding, 'failed', failedPayload, {
                  preserveAttemptStatus: true,
                });
              } else {
                await commitRetiredTerminal(client, binding, 'failed', failedPayload, {
                  preserveAttemptStatus: true,
                });
              }
            });
          } catch {
            // Another control operation may have won. Retry the bounded scan later.
          } finally {
            await owner.close();
          }
        }
        if (!hasMorePages) break;
        if (page === this.orphanScanMaxPages - 1) shouldContinue = true;
      }
    } catch {
      shouldContinue = false;
      // Database outages leave facts untouched; wait for the next normal scan interval.
    } finally {
      this.scanning = false;
      if (!shouldContinue) this.scanned.length = 0;
      if (!this.stopping && shouldContinue && this.scanContinuationTimer === null) {
        this.scanContinuationTimer = setTimeout(() => {
          this.scanContinuationTimer = null;
          void this.scan();
        }, ORPHAN_SCAN_CONTINUATION_MS);
        this.scanContinuationTimer.unref?.();
      }
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    clearInterval(this.scanner);
    if (this.scanContinuationTimer !== null) {
      clearTimeout(this.scanContinuationTimer);
      this.scanContinuationTimer = null;
    }
    for (const owner of this.owners) owner.revoke();
    await Promise.allSettled([...this.executions]);
    await Promise.allSettled([...this.owners].map((owner) => this.release(owner)));
    await this.ownershipPool.end();
  }
}
