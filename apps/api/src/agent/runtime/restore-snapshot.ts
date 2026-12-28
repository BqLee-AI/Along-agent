import type { PoolClient } from 'pg';
import type { HarnessR3Snapshot } from '../../platform/harness-contracts';
import { stateConflict } from '../../platform/errors.js';
import {
  readRunSnapshotPayload,
  isActiveExecutionProfile,
  type RunRow,
} from '../../features/conversations/public.js';
import { decodeCompactSnapshot } from './snapshot-codec.js';

export async function readSnapshot(
  client: PoolClient,
  run: RunRow,
  checkpointId: string,
): Promise<HarnessR3Snapshot> {
  if (!isActiveExecutionProfile(run.frozen_context?.execution_profile))
    throw stateConflict('retired historical snapshot cannot resume');
  const payload = await readRunSnapshotPayload(
    client,
    {
      ownerId: run.owner_id,
      conversationId: run.conversation_id,
      runId: run.id,
    },
    checkpointId,
  );
  if (!payload || typeof payload !== 'object' || !('version' in payload) || payload.version !== 4)
    throw stateConflict('retired historical snapshot cannot resume');
  return decodeCompactSnapshot(payload);
}
