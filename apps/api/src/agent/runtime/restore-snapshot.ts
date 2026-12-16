import type { PoolClient } from 'pg';
import { decodeHistoricalSnapshot, decodeCompactSnapshot } from './snapshot-codec.js';
import type { HarnessSnapshot, HarnessR3Snapshot } from '@along/contracts';
import { stateConflict } from '../../platform/errors.js';
import { readRunSnapshotPayload, type RunRow } from '../../features/conversations/public.js';

export async function readSnapshot(
  client: PoolClient,
  run: RunRow,
  checkpointId: string,
): Promise<HarnessSnapshot | HarnessR3Snapshot> {
  const payload = await readRunSnapshotPayload(
    client,
    {
      ownerId: run.owner_id,
      conversationId: run.conversation_id,
      runId: run.id,
    },
    checkpointId,
  );
  if (run.frozen_context?.execution_profile === 'compact-memory/1')
    return decodeCompactSnapshot(payload);
  const snapshot = decodeHistoricalSnapshot(payload);
  // Snapshot v1 only served retired legacy task-approval Runs.
  if (snapshot.version === 1) throw stateConflict('retired historical snapshot cannot resume');
  return snapshot;
}
