import { normalize } from '@along/time-core';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ApplicationError } from '../../platform/errors.js';
import { resolveWorkerConcurrencyBudget, runBounded } from '../../platform/scheduling/fairness.js';
import {
  requestDeferredAccountInference,
  type ModelTransportFactory,
} from '../model-providers/public.js';
import { BackgroundPausedError } from '../oversight/public.js';
import type { TimeContext } from '../time/public.js';
import type { AuthorityProof, StandingAuthority } from './authority.js';
import { assess, assessmentPrompt, type Material } from './basis.js';
import { saveDraft } from './delivery.js';
import {
  isAuthorityDenied,
  reportFailure,
  requireAuthority,
  requireBackground,
  StandingBlock,
  type BackgroundPauseGate,
} from './guard.js';
import { calculateSlot, type FrozenSlot } from './schedule.js';
import {
  advanceSlot,
  dueTasks,
  finishRun,
  insertRun,
  pendingRuns,
  taskById,
  workerOwner,
  type Address,
  type Clock,
  type FinalStatus,
  type Run,
  type ScheduleFailure,
  type Work,
} from './store.js';

export type WorkerDeps = {
  pool: Pool;
  time: TimeContext;
  clock: Clock;
  gate: BackgroundPauseGate;
  authority: StandingAuthority;
  modelTransport?: ModelTransportFactory;
};

// Keep the missed-slot cutoff short. An admitted, durable run can wait behind
// healthy inference calls without inheriting that cutoff.
const admissionWindowMs = 30_000;
const queuedExecutionMs = 5 * 60_000;
const runtimeLeaseMs = 3 * 60_000;
const maxMaterialBytes = 56 * 1024;
const timeErrors = {
  UNKNOWN_TIMEZONE: true,
  TZDB_UNAVAILABLE: true,
  NONEXISTENT_LOCAL_TIME: true,
  AMBIGUOUS_LOCAL_TIME: true,
};

async function admitSlot(deps: WorkerDeps, address: Address) {
  const { pool, time, clock, gate } = deps;
  await withOwnerTransaction(pool, address.owner_id, async (client) => {
    const active = await workerOwner(client, address.owner_id);
    const task = await taskById(client, address.owner_id, address.id, true);
    const now = await clock(client);
    const slot = task.next_fire_at;
    const recovering =
      active &&
      time.available &&
      task.status === 'active' &&
      !slot &&
      task.schedule_error?.code === 'TZDB_UNAVAILABLE';
    if (!recovering && (!slot || !task.next_slot || slot > now)) return;
    let next: FrozenSlot | null = null;
    let failure: ScheduleFailure | null = null;
    try {
      next = calculateSlot(
        time,
        now,
        task.definition.cadence,
        task.definition.timezone,
        task.definition.fold,
      );
    } catch (error) {
      if (!(error instanceof ApplicationError) || !Object.hasOwn(timeErrors, error.errorCode))
        throw error;
      failure = { code: error.errorCode, message: error.message, details: error.details };
    }
    // Both the slot's durable identity and its successor move in the same transaction.
    await advanceSlot(client, task, next, failure);
    // Recover the next future appointment without replaying any past slots.
    if (!slot || !task.next_slot) return;
    const run = await insertRun(
      client,
      task,
      slot,
      new Date(now.getTime() + queuedExecutionMs),
      now,
    );
    if (!run) return;
    try {
      await requireBackground(client, task, active, gate, run);
      if (slot.getTime() + admissionWindowMs <= now.getTime()) {
        await finishRun(client, run, 'missed', 'slot_expired', now);
        return;
      }
      const frozen = task.next_slot;
      const check =
        time.available &&
        normalize(frozen.wallTime, task.definition.timezone, task.definition.fold, time.ruleset);
      if (
        !check ||
        check.kind !== 'ok' ||
        check.ruleset_id !== frozen.rulesetId ||
        time.tzdb_version !== frozen.tzdbVersion ||
        check.fire_at_utc !== frozen.fireAt
      ) {
        await finishRun(client, run, 'failed', 'schedule_unavailable', now);
      }
    } catch (error) {
      if (!(error instanceof StandingBlock)) throw error;
      await finishRun(client, run, 'blocked', error.reason, now);
    }
  });
}

async function handoff(deps: WorkerDeps, run: Run): Promise<Work | null> {
  return withOwnerTransaction(deps.pool, run.owner_id, async (client) => {
    const { owner_id: owner, id } = run;
    const active = await workerOwner(client, owner);
    const task = await taskById(client, owner, run.standing_task_id, true);
    const now = await deps.clock(client);
    const {
      rows: [state],
    } = await client.query<{ completed: boolean; lease_until: Date | null }>(
      `SELECT EXISTS(SELECT FROM standing_task_results WHERE owner_id=$1 AND run_id=$2) AS completed,
              (SELECT lease_until FROM standing_task_handoffs WHERE owner_id=$1 AND run_id=$2)`,
      [owner, id],
    );
    if (state?.completed) return null;
    if (state?.lease_until) {
      // A previous process may already have made external calls; only record interruption.
      if (state.lease_until <= now)
        await finishRun(client, run, 'interrupted', 'lease_expired', now);
      return null;
    }
    try {
      await requireBackground(client, task, active, deps.gate, run);
      if (run.slot_end <= now) {
        await finishRun(client, run, 'missed', run.slot_at ? 'slot_expired' : 'trial_expired', now);
        return null;
      }
      await requireAuthority(client, task, deps.authority);
    } catch (error) {
      if (!(error instanceof StandingBlock)) throw error;
      await finishRun(client, run, 'blocked', error.reason, now);
      return null;
    }
    // The owner fence serializes handoffs across workers. Let live work settle its
    // shared budget reservation before admitting another run for the same owner.
    const busy = await client.query(
      `SELECT FROM standing_task_handoffs h WHERE h.owner_id=$1 AND h.lease_until>$2
       AND NOT EXISTS (
         SELECT FROM standing_task_results z WHERE (z.owner_id,z.run_id)=(h.owner_id,h.run_id)
       ) LIMIT 1`,
      [owner, now],
    );
    if (busy.rowCount) return null;
    await client.query(
      'INSERT INTO standing_task_handoffs(owner_id,run_id,started_at,lease_until) VALUES($1,$2,$3,$4)',
      [owner, id, now, new Date(now.getTime() + runtimeLeaseMs)],
    );
    return { run, task };
  });
}

async function executionPermit(deps: WorkerDeps, client: PoolClient, work: Work) {
  const { run } = work;
  const active = await workerOwner(client, run.owner_id);
  const task = await taskById(client, run.owner_id, run.standing_task_id, true);
  await requireBackground(client, task, active, deps.gate, run);
  const now = await deps.clock(client);
  const permitted = await client.query(
    `SELECT FROM standing_task_handoffs h WHERE owner_id=$1 AND run_id=$2 AND lease_until>$3
     AND NOT EXISTS(SELECT FROM standing_task_results r WHERE (r.owner_id,r.run_id)=(h.owner_id,h.run_id))`,
    [run.owner_id, run.id, now],
  );
  if (!permitted.rowCount) throw new StandingBlock('lease_expired');
  return now;
}

const emailFailureReason: Readonly<Record<string, string>> = {
  authentication: 'email_auth_failed',
  timeout: 'email_timeout',
  tls: 'email_tls_failed',
  folder_unavailable: 'email_folder_unavailable',
  connection: 'email_connection_failed',
  blocked_address: 'email_blocked_address',
  protocol: 'email_protocol_error',
};

function typedFailureReason(stage: string, error: unknown): string {
  if (
    error instanceof ApplicationError &&
    error.details &&
    typeof error.details === 'object' &&
    'emailFailure' in error.details &&
    typeof error.details.emailFailure === 'string' &&
    Object.hasOwn(emailFailureReason, error.details.emailFailure)
  ) {
    return emailFailureReason[error.details.emailFailure]!;
  }
  return `${stage}_failed`;
}

async function execute(deps: WorkerDeps, work: Work) {
  const { pool, authority } = deps;
  const { run, task } = work;
  const owner = run.owner_id;
  let stage = 'model_admission';
  let input: { material: Material[]; proof: AuthorityProof } | undefined;
  async function afterLocal(client: PoolClient) {
    const now = await executionPermit(deps, client, work);
    if (input) await authority.verifyLocal(client, owner, task.authority, input.proof);
    else await requireAuthority(client, task, authority);
    return now;
  }
  async function guardLiveRead() {
    await withOwnerTransaction(pool, owner, afterLocal);
  }
  try {
    const answer = await requestDeferredAccountInference(
      pool,
      {
        ownerId: owner,
        binding: task.definition.destination,
        purpose: 'service',
        featureSource: 'standing_task',
        system: assessmentPrompt,
        maxMaterialBytes,
        async prepare() {
          stage = 'read_sources';
          input = await authority.read(owner, task.authority, guardLiveRead);
          await authority.verifyLive(owner, task.authority, input.proof, guardLiveRead);
          stage = 'model';
          return JSON.stringify({
            scope: task.definition.scope,
            output: task.definition.output,
            material: input.material,
          });
        },
        async authorize(client) {
          await afterLocal(client);
        },
      },
      deps.modelTransport,
    );
    stage = 'accept_result';
    if (!input) throw new Error('standing task model ran without source evidence');
    const { material, proof } = input;
    const outcome = assess(answer, material);
    await authority.verifyLive(owner, task.authority, proof, guardLiveRead);
    await withOwnerTransaction(pool, owner, async (client) => {
      const now = await afterLocal(client);
      const {
        rows: [previous],
      } = await client.query<{ basis: Buffer }>(
        `SELECT z.basis FROM standing_task_results z JOIN standing_task_runs r ON (r.owner_id,r.id)=(z.owner_id,z.run_id)
         WHERE r.owner_id=$1 AND r.standing_task_id=$2 AND r.revision=$3 AND z.basis IS NOT NULL
          ORDER BY z.recorded_at DESC,r.id DESC LIMIT 1`,
        [owner, task.id, task.revision],
      );
      const deliver =
        !task.deliver_only_on_change ||
        (previous ? !previous.basis.equals(outcome.basis) : outcome.actionable);
      await finishRun(client, run, deliver ? 'draft' : 'silent', null, now, outcome.basis);
      if (deliver) await saveDraft(pool, client, task, run, proof, outcome.draft, deps.time, now);
    });
  } catch (error) {
    const block =
      error instanceof StandingBlock
        ? error.reason
        : error instanceof BackgroundPausedError
          ? 'background_paused'
          : isAuthorityDenied(error)
            ? 'authority_changed'
            : null;
    const budget = error instanceof ApplicationError && error.errorCode === 'BUDGET_EXCEEDED';
    const status: FinalStatus =
      block === 'lease_expired' ? 'interrupted' : block ? 'blocked' : budget ? 'budget' : 'failed';
    if (status === 'failed') reportFailure(stage, error);
    await withOwnerTransaction(pool, owner, async (client) => {
      await workerOwner(client, owner);
      await finishRun(
        client,
        run,
        status,
        block ?? (budget ? 'budget_exhausted' : typedFailureReason(stage, error)),
        await deps.clock(client),
      );
    });
  }
}

export async function admitStandingSlots(deps: WorkerDeps) {
  for (const address of await dueTasks(
    deps.pool,
    await withSystemClient(deps.pool, deps.clock),
    deps.time.available,
  )) {
    try {
      await admitSlot(deps, address);
    } catch (error) {
      reportFailure('admit_slot', error);
    }
  }
}

export async function runStandingTasksTick(deps: WorkerDeps) {
  const { pool, clock } = deps;
  const runs = await pendingRuns(pool, await withSystemClient(pool, clock));
  const byOwner = new Map<string, Run[]>();
  for (const run of runs) {
    const queue = byOwner.get(run.owner_id);
    if (queue) queue.push(run);
    else byOwner.set(run.owner_id, [run]);
  }
  const failures: unknown[] = [];
  // Each worker takes another owner as soon as it finishes its own queue.
  // Await them all so shutdown accounts for every durable handoff.
  await runBounded(
    [...byOwner.values()],
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    async (queue) => {
      for (const run of queue) {
        try {
          const work = await handoff(deps, run);
          if (work) await execute(deps, work);
        } catch (error) {
          failures.push(error);
        }
      }
    },
  );
  if (failures.length) throw new AggregateError(failures, 'standing task processing failed');
}
