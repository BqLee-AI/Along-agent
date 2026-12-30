import type { PoolClient } from 'pg';
import { HarnessR3SnapshotSchema, type HarnessR3Snapshot } from '../../platform/harness-contracts';
import { notifyRunChanged } from '../../db/signal-hub.js';
import { stateConflict } from '../../platform/errors.js';
import {
  hasBlockingInvocationFailure,
  readRunInvocationStates,
} from '../tools/invocations/run-state.js';
import type { RunContext } from '../execution/contracts.js';
import { encodeRunSnapshot, type LockedRun } from '../../features/conversations/public.js';
import type { createSnapshotValidator } from './snapshot.js';

interface PauseState {
  nextPermit: boolean;
  stopped: boolean;
}

export function createPauseHandlers(
  context: RunContext,
  state: PauseState,
  guarded: <T>(action: (client: PoolClient, locked: LockedRun) => Promise<T>) => Promise<T>,
  assertActionAuthority: (client: PoolClient) => Promise<void>,
  validateSnapshot: ReturnType<typeof createSnapshotValidator>,
) {
  async function pauseProbe() {
    return guarded(async (client) => {
      await assertActionAuthority(client);
      const pending =
        (
          await client.query(
            `SELECT 1 FROM harness_pauses WHERE owner_id=$1 AND run_id=$2 AND attempt_id=$3 AND state='pending'`,
            [context.ownerId, context.runId, context.attemptId],
          )
        ).rowCount !== 0;
      state.nextPermit = !pending;
      return { pending };
    });
  }

  async function pausePoint(request: { context: HarnessR3Snapshot }) {
    const paused = await guarded(async (client) => {
      const snapshot = HarnessR3SnapshotSchema.parse(request.context);
      const pending = (
        await client.query<{ id: string }>(
          `SELECT id FROM harness_pauses WHERE owner_id=$1 AND run_id=$2
           AND attempt_id=$3 AND state='pending' FOR UPDATE`,
          [context.ownerId, context.runId, context.attemptId],
        )
      ).rows[0];
      if (!pending) {
        state.nextPermit = true;
        return false;
      }
      await assertActionAuthority(client);
      if (snapshot.waiting) throw stateConflict('pause cannot consume approval waiting');
      // Both pause and approval use the same snapshot validator, including
      // exact pending-model identity and complete delivered slot order.
      const states = await readRunInvocationStates(client, context);
      if (states.some((row) => row.state !== 'completed' || hasBlockingInvocationFailure(row)))
        throw stateConflict('pause requires all tool effects to be resolved');
      await validateSnapshot(client, snapshot, states);
      const storedSnapshot = await encodeRunSnapshot(
        client,
        {
          ...context,
          kind: 'pause',
          id: pending.id,
        },
        snapshot,
      );
      await client.query(
        `UPDATE harness_pauses SET state='paused',snapshot=$2::jsonb WHERE id=$1`,
        [pending.id, storedSnapshot],
      );
      await client.query(`UPDATE agent_runs SET status='paused' WHERE id=$1`, [context.runId]);
      await client.query(`UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1`, [
        context.attemptId,
      ]);
      await notifyRunChanged(client, context.runId);
      return true;
    });
    if (paused) state.stopped = true;
    return { paused };
  }

  return { pauseProbe, pausePoint };
}
