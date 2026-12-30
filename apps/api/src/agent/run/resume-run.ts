import {
  decodeRunSnapshot,
  listRunEvents,
  readRunEventCursor,
  requirePool,
  isServerOwnedLifecycle,
  type LockedRun,
  type RunRow,
} from '../../features/conversations/public.js';
import type { PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { runWithDbOwner } from '../../db/rls-context.js';
import {
  HarnessR3SnapshotSchema,
  type HarnessApprovalDecision,
  type HarnessR3Snapshot,
} from '../../platform/harness-contracts';
import {
  buildHarnessStart,
  contextOf,
  readSnapshotObservations,
  restoreSnapshotContext,
  unavailable,
  withLatest,
} from '../runtime/context.js';
import type { ConversationDeps, RunContext, StartResult } from '../execution/contracts.js';
import type { RunOwnership } from '../execution/driver/ownership.js';
import { stateConflict } from '../../platform/errors.js';
import { lockOwner } from '../../features/model-providers/public.js';

type ResumePoint = { kind: 'pause' | 'approval'; id: string };
const PAUSE_RESUME_SCOPE = 'harness_pause_resume';
const APPROVAL_RESUME_SCOPE = 'harness_resume';

type ResumeReceipt = {
  run_id: string;
  point_id: string;
  attempt_id: string;
  status: string | null;
};

async function readResumeByKey(
  client: PoolClient,
  ownerId: string,
  key: string,
  kind: ResumePoint['kind'],
) {
  const pause = kind === 'pause';
  const { rows } = await client.query<ResumeReceipt>(
    `SELECT receipt.payload->>'run_id' AS run_id,
            receipt.payload->>'${pause ? 'pause_id' : 'checkpoint_id'}' AS point_id,
            receipt.payload->>'attempt_id' AS attempt_id,
            ${pause ? 'NULL' : 'attempt.status'} AS status
     FROM idempotency_keys receipt
     ${pause ? '' : "LEFT JOIN run_attempts attempt ON attempt.id=(receipt.payload->>'attempt_id')::uuid"}
     WHERE receipt.owner_id=$1 AND receipt.scope=$3 AND receipt.idempotency_key=$2`,
    [ownerId, key, pause ? PAUSE_RESUME_SCOPE : APPROVAL_RESUME_SCOPE],
  );
  return rows[0];
}

type ConsumedPause = { id: string; attempt_id: string; snapshot: unknown };
type ResumeOrigin =
  | { kind: 'approval'; checkpoint_id: string }
  | ({ kind: 'pause' } & ConsumedPause);

export async function readResumeByAttempt(
  client: PoolClient,
  binding: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId' | 'attemptId'>,
): Promise<ResumeOrigin | undefined> {
  const { rows } = await client.query<ResumeOrigin>(
    `WITH receipt AS (
      SELECT scope,payload FROM idempotency_keys
      WHERE scope IN ('${APPROVAL_RESUME_SCOPE}','${PAUSE_RESUME_SCOPE}')
        AND (payload->>'attempt_id')=$1::text AND owner_id=$3
    )
    (SELECT 'approval' AS kind, payload->>'checkpoint_id' AS checkpoint_id,
            NULL::uuid AS id, NULL::uuid AS attempt_id, NULL::jsonb AS snapshot
     FROM receipt
     WHERE scope='${APPROVAL_RESUME_SCOPE}' AND (payload->>'run_id')=$2::text
     LIMIT 1)
    UNION ALL
    (SELECT 'pause' AS kind, NULL, p.id, p.attempt_id, p.snapshot
     FROM receipt r JOIN harness_pauses p ON p.id=(r.payload->>'pause_id')::uuid
     WHERE r.scope='${PAUSE_RESUME_SCOPE}' AND (r.payload->>'run_id')=($2::uuid)::text
       AND p.state='consumed' AND p.run_id=$2::uuid AND p.owner_id=$3 AND p.conversation_id=$4
     LIMIT 1)`,
    [binding.attemptId, binding.runId, binding.ownerId, binding.conversationId],
  );
  if (rows.length > 1) throw stateConflict('ambiguous continuation');
  return rows[0];
}

export async function readPauseResumeSnapshot(
  client: PoolClient,
  binding: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId'>,
  pause: ConsumedPause,
): Promise<HarnessR3Snapshot> {
  const payload = await decodeRunSnapshot(
    client,
    {
      ownerId: binding.ownerId,
      conversationId: binding.conversationId,
      runId: binding.runId,
      kind: 'pause',
      id: pause.id,
      attemptId: pause.attempt_id,
    },
    pause.snapshot,
  );
  return HarnessR3SnapshotSchema.parse(payload);
}

export function resumeBudgetExhausted(run: RunRow, snapshot: HarnessR3Snapshot): boolean {
  return (
    snapshot.usage.iterations >= run.budget_max_iterations ||
    (snapshot.usage.tokens !== null && snapshot.usage.tokens >= run.budget_max_tokens)
  );
}

/** Prepare a start frame under the caller's locks, or with read-only release inspection. */
export async function prepareResume(
  client: PoolClient,
  deps: ConversationDeps,
  run: RunRow,
  attemptId: string,
  requestId: string,
  snapshot: HarnessR3Snapshot,
  approval: HarnessApprovalDecision | null,
  options: {
    checkpointId?: string;
    ownership?: RunOwnership;
    candidatePolicy?: { tableExists: boolean; modelBindingsExist: boolean };
  } = {},
) {
  const context = await contextOf(client, deps, run, attemptId, requestId, options);
  await restoreSnapshotContext(client, context, snapshot);
  // Preserve where each path reads its delivery cursor relative to frame validation.
  let afterSeq =
    options.ownership && options.checkpointId ? await readRunEventCursor(client, run.id) : null;
  const observations = await readSnapshotObservations(
    client,
    context,
    snapshot,
    options.candidatePolicy ? { inspectOnly: true } : undefined,
  );
  buildHarnessStart(context, snapshot, observations, approval);
  if (options.ownership && !options.checkpointId)
    afterSeq = await readRunEventCursor(client, run.id);
  return { context, afterSeq };
}

/** Acquire before the locked transaction and hand off only after it commits. */
export async function resumeRun(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  runId: string,
  key: string,
  point: ResumePoint,
  resume: (client: PoolClient, locked: LockedRun, ownership?: RunOwnership) => Promise<StartResult>,
): Promise<StartResult> {
  const pause = point.kind === 'pause';
  const scope = pause ? PAUSE_RESUME_SCOPE : APPROVAL_RESUME_SCOPE;
  const { rows } = await withOwnerRead(requirePool(deps), ownerId, (client) =>
    client.query<{
      lifecycle: string | null;
      prior: boolean;
    }>(
      `SELECT r.frozen_context->>'execution_lifecycle' AS lifecycle,
       EXISTS(
         SELECT 1 FROM idempotency_keys
          WHERE owner_id=$1 AND scope=$5 AND idempotency_key=$4
       ) AS prior
     FROM agent_runs r
     WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.id=$3`,
      [ownerId, conversationId, runId, key, scope],
    ),
  );
  let ownership: RunOwnership | undefined;
  if (rows[0] && isServerOwnedLifecycle(rows[0].lifecycle) && !rows[0].prior) {
    if (!deps.runDriver) throw unavailable();
    ownership = await runWithDbOwner(ownerId, () => deps.runDriver!.acquire(runId, true));
  }
  try {
    const result = await withLatest(
      deps,
      ownerId,
      conversationId,
      runId,
      async (client, locked) => {
        const prior = await readResumeByKey(client, ownerId, key, point.kind);
        if (!prior) {
          if (isServerOwnedLifecycle(locked.run.frozen_context?.execution_lifecycle) && !ownership)
            throw stateConflict('Run ownership required');
          // A fresh successor must share the owner's admission lock with new Runs.
          // Existing receipts replay without competing for an execution slot.
          await lockOwner(client, ownerId);
          return resume(client, locked, ownership);
        }
        if (prior.run_id !== runId || prior.point_id !== point.id)
          throw stateConflict(
            pause ? 'continue idempotency key conflict' : 'resume idempotency key conflict',
          );
        if (!pause && prior.status === 'running')
          throw stateConflict('resumed Run still running', {
            status: 'running',
            run_id: runId,
            attempt_id: prior.attempt_id,
          });
        return {
          conversationId,
          runId,
          context: null,
          replay: await listRunEvents(client, ownerId, runId, prior.attempt_id),
        };
      },
      true,
      ownership,
    );
    if (!ownership || !result.context) return result;
    deps.runDriver!.start(deps, result.context);
    ownership = undefined;
    return {
      conversationId,
      runId,
      context: null,
      replay: null,
      serverOwned: true,
      afterSeq: result.afterSeq ?? null,
    };
  } finally {
    if (ownership) await deps.runDriver!.release(ownership);
  }
}
