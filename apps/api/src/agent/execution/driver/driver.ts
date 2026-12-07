import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool, type PoolClient } from 'pg';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';
import type { ContinueCompact, ConversationDeps, RunContext } from '../contracts.js';
import { executeAttempt } from '../attempt/execute.js';
import {
  latestAttemptId,
  lockRun,
  failCompact,
  failCompactCandidates,
  recordCompactUsage,
} from '../../../features/conversations/public.js';
import { RunOwnership } from './ownership.js';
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
  await commitTerminal(
    client,
    context,
    'failed',
    {
      conversation_id: context.conversationId,
      run_id: context.runId,
      error: { code, message: '服务端 compact 执行中断。', http_status: 503 },
    },
    { preserveAttemptStatus: true },
  );
}

/** Use the control pool's connection settings, with a separate bounded pool. */
export function createRunDriver(pool: Pool): RunDriver {
  const ownershipPool = new Pool({
    ...pool.options,
    max: 5,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
    query_timeout: 6000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 1000,
  });
  ownershipPool.on('error', () => console.error('[run-owner] idle connection lost'));
  return new RunDriver(ownershipPool, 4);
}

// The lock pool is separate from the control pool: cancellation and reads must
// remain available even while all execution slots are occupied.
export class RunDriver {
  private slots = 0;
  private stopping = false;
  private readonly executions = new Set<Promise<void>>();
  private readonly owners = new Set<RunOwnership>();
  private readonly scanner: NodeJS.Timeout;
  private scanning = false;
  private scanAfter: string | null = null;

  constructor(
    private readonly ownershipPool: Pool,
    private readonly capacity = 4,
  ) {
    this.scanner = setInterval(() => {
      void this.scan();
    }, 2000);
    this.scanner.unref();
    void this.scan();
  }

  async acquire(runId: string, waitForLock = false): Promise<RunOwnership> {
    if (this.stopping || this.slots >= this.capacity)
      throw stateConflict('server-owned execution capacity unavailable');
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
      throw error;
    }
  }

  async release(owner: RunOwnership): Promise<void> {
    if (!this.owners.delete(owner)) return;
    try {
      await owner.close();
    } finally {
      this.slots--;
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
    let checking = false;
    const probe = setInterval(() => {
      if (checking || owner.signal.aborted) return;
      checking = true;
      void owner
        .transaction(async (client) => {
          const attemptId = await latestAttemptId(client, current.ownerId, current.runId);
          const locked = await lockRun(client, { ...current, attemptId }, false, false);
          await owner.assert(client, current.runId, attemptId);
          return (
            !['running', 'paused'].includes(locked.run.status) ||
            (locked.run.status === 'running' && locked.attempt.status !== 'running') ||
            !(await isActiveOwner(client, current.ownerId))
          );
        })
        .then((shouldInterrupt) => {
          if (shouldInterrupt) interrupted.abort();
        })
        .catch(() => owner.revoke())
        .finally(() => {
          checking = false;
        });
    }, 1000);
    probe.unref();
    const deadline = setTimeout(() => owner.revoke(), 5 * 60_000);
    deadline.unref();
    const execution = (async () => {
      for (;;) {
        await executeAttempt(deps, current, async () => true, { interruption: interrupted.signal });
        if (owner.signal.aborted || interrupted.signal.aborted) break;
        const next = await continueCompact(deps, current, interrupted.signal);
        if (!next) break;
        current = next;
      }
    })()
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
          // orphan scanner retries recovery once ownership is released.
        }
      })
      .finally(async () => {
        clearInterval(probe);
        clearTimeout(deadline);
        await this.release(owner);
      });
    this.executions.add(execution);
    void execution.catch(() => undefined).finally(() => this.executions.delete(execution));
    return execution;
  }

  private async scan(): Promise<void> {
    if (this.stopping || this.scanning) return;
    this.scanning = true;
    // The fifth bounded ownership connection is reserved for recovery; using
    // the unbounded control pool can strand every later scan on a blackhole.
    try {
      const candidates = await this.ownershipPool.query<{
        id: string;
        owner_id: string;
        conversation_id: string;
      }>(
        `SELECT r.id,r.owner_id,r.conversation_id FROM agent_runs r
         JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
         LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
         WHERE h.bot_id IS NULL AND r.frozen_context->>'execution_lifecycle'='server-owned'
           AND (r.status='running' OR (r.status='paused' AND EXISTS (
             SELECT 1 FROM harness_pauses p WHERE p.run_id=r.id AND p.state='paused' AND p.reason='runtime'
           ))) AND ($1::uuid IS NULL OR r.id > $1::uuid)
         ORDER BY r.id LIMIT 32`,
        [this.scanAfter],
      );
      this.scanAfter = candidates.rows.length === 32 ? candidates.rows[31]!.id : null;
      for (const row of candidates.rows) {
        if (this.stopping) break;
        const owner = await RunOwnership.tryAcquire(this.ownershipPool, row.id);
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
              locked.run.frozen_context?.execution_lifecycle !== 'server-owned'
            )
              return;
            await client.query(
              "UPDATE run_attempts SET status='fenced_out',ended_at=now() WHERE id=$1",
              [attemptId],
            );
            await owner.assert(client, row.id);
            await commitTerminal(
              client,
              binding,
              'failed',
              {
                conversation_id: row.conversation_id,
                run_id: row.id,
                error: {
                  code: 'HARNESS_UNAVAILABLE',
                  message: '服务端执行中断。',
                  http_status: 503,
                },
              },
              { preserveAttemptStatus: true },
            );
          });
        } catch {
          // Another control operation may have won. Retry the bounded scan later.
        } finally {
          await owner.close();
        }
      }
    } catch {
      // Database outages leave facts untouched; a later scan can retry.
    } finally {
      this.scanning = false;
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    clearInterval(this.scanner);
    for (const owner of this.owners) owner.revoke();
    await Promise.allSettled([...this.executions]);
    await Promise.allSettled([...this.owners].map((owner) => this.release(owner)));
    await this.ownershipPool.end();
  }
}
