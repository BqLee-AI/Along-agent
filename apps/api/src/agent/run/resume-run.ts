import {
  listRunEvents,
  requirePool,
  isServerOwnedLifecycle,
  type LockedRun,
} from '../../features/conversations/public.js';
import type { PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { runWithDbOwner } from '../../db/rls-context.js';
import { assertWritableHistory } from '../../db/legacy-history.js';
import { executeRuntimeCompact } from '../compact/runtime-compact.js';
import { unavailable, withLatest } from '../runtime/context.js';
import type { ConversationDeps, StartResult } from '../execution/contracts.js';
import type { RunOwnership } from '../execution/driver/ownership.js';
import { stateConflict } from '../../platform/errors.js';
import { lockOwner } from '../../features/model-providers/public.js';

/** Acquire before the locked transaction and hand off only after it commits. */
export async function resumeRun(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  runId: string,
  key: string,
  point: { kind: 'pause' | 'approval'; id: string },
  resume: (client: PoolClient, locked: LockedRun, ownership?: RunOwnership) => Promise<StartResult>,
): Promise<StartResult> {
  const pause = point.kind === 'pause';
  const receipt = pause ? 'harness_pause_resumes' : 'harness_resumes';
  const column = pause ? 'pause_id' : 'checkpoint_id';
  const { rows } = await withOwnerRead(requirePool(deps), ownerId, (client) =>
    client.query<{
      lifecycle: string | null;
      prior: boolean;
      read_only: boolean;
    }>(
      `SELECT r.frozen_context->>'execution_lifecycle' AS lifecycle,
       EXISTS(SELECT 1 FROM ${receipt} WHERE owner_id=$1 AND idempotency_key=$4) AS prior,
       h.bot_id IS NOT NULL AS read_only
     FROM agent_runs r
     JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
     LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
     WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.id=$3`,
      [ownerId, conversationId, runId, key],
    ),
  );
  let ownership: RunOwnership | undefined;
  if (
    rows[0] &&
    isServerOwnedLifecycle(rows[0].lifecycle) &&
    !rows[0].prior &&
    !rows[0].read_only
  ) {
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
        const { rows } = await client.query<{
          run_id: string;
          point_id: string;
          attempt_id: string;
          status: string | null;
        }>(
          `SELECT receipt.run_id, receipt.${column} AS point_id, receipt.attempt_id,
                  ${pause ? 'NULL' : 'attempt.status'} AS status
           FROM ${receipt} receipt
           ${pause ? '' : 'LEFT JOIN run_attempts attempt ON attempt.id=receipt.attempt_id'}
           WHERE receipt.owner_id=$1 AND receipt.idempotency_key=$2`,
          [ownerId, key],
        );
        const prior = rows[0];
        if (!prior) {
          assertWritableHistory(locked.readOnly);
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
        if (!pause && prior.status === 'running' && !locked.readOnly)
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
    deps.runDriver!.start(deps, result.context, executeRuntimeCompact);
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
