import type { PoolClient } from 'pg';
import { stateConflict } from '../../../platform/errors.js';
import {
  commitRetiredTerminal,
  isActiveV2Run,
  latestAttemptId,
  lockRun,
  readLatestAttemptSnapshotId,
  readRunSnapshotPayload,
} from '../../../features/conversations/public.js';
import { commitTerminal } from '../../execution/result/commit.js';
import { readRunApprovalDecision } from '../../execution/load-approval-decision.js';
import { readSnapshot } from '../../runtime/restore-snapshot.js';

function waitingMatches(payload: unknown, invocationId: string, approvalId: string): boolean {
  if (!payload || typeof payload !== 'object' || !('waiting' in payload)) return false;
  const waiting = (payload as { waiting?: unknown }).waiting;
  if (!waiting || typeof waiting !== 'object') return false;
  const w = waiting as { invocation_id?: unknown; approval_id?: unknown };
  return w.invocation_id === invocationId && w.approval_id === approvalId;
}

// The approval decision and this transition share the caller's transaction.
// The caller already holds attempt -> Run -> approval; re-locking the same rows
// here only recovers the current Run snapshot, without introducing a new order.
export async function terminateRejectedDocumentRun(
  client: PoolClient,
  binding: {
    ownerId: string;
    conversationId: string;
    runId: string;
    approvalId: string;
    requestId: string;
  },
): Promise<void> {
  const attemptId = await latestAttemptId(client, binding.ownerId, binding.runId);
  const { run, attempt } = await lockRun(client, { ...binding, attemptId }, false, false);
  if (
    run.execution !== 'harness' ||
    run.frozen_context?.authorization_revision !== 'delegation/1' ||
    run.status !== 'suspended_approval' ||
    run.waiting_approval_id !== binding.approvalId ||
    !run.waiting_checkpoint_id ||
    !run.waiting_invocation_id
  )
    return;

  if ((await readLatestAttemptSnapshotId(client, attempt.id)) !== run.waiting_checkpoint_id)
    throw stateConflict('approval waiting checkpoint is not current');
  const used = await client.query('SELECT 1 FROM harness_resumes WHERE checkpoint_id=$1', [
    run.waiting_checkpoint_id,
  ]);
  if (used.rowCount) throw stateConflict('approval waiting point already resumed');

  const active = isActiveV2Run(run.frozen_context);
  if (active) {
    const snapshot = await readSnapshot(client, run, run.waiting_checkpoint_id);
    if (
      snapshot.waiting?.invocation_id !== run.waiting_invocation_id ||
      snapshot.waiting.approval_id !== binding.approvalId
    )
      throw stateConflict('waiting checkpoint reference conflict');
  } else {
    // Retired historical waiting points cannot be resumed via v4 readSnapshot,
    // but explicit document rejection still verifies the waiting checkpoint reference
    // and terminates the Run atomically in this same transaction.
    const rawSnapshot = await readRunSnapshotPayload(
      client,
      {
        ownerId: binding.ownerId,
        conversationId: binding.conversationId,
        runId: binding.runId,
      },
      run.waiting_checkpoint_id,
    );
    if (!waitingMatches(rawSnapshot, run.waiting_invocation_id, binding.approvalId))
      throw stateConflict('waiting checkpoint reference conflict');
  }

  const decision = await readRunApprovalDecision(
    client,
    binding,
    run.waiting_invocation_id,
    binding.approvalId,
  );
  if (decision.kind !== 'document' || decision.status !== 'rejected')
    throw stateConflict('waiting point is not the rejected document approval');

  const cancelledPayload = {
    conversation_id: binding.conversationId,
    run_id: binding.runId,
    reason: 'document_approval_rejected',
  };
  if (active) {
    await commitTerminal(
      client,
      { ...binding, attemptId: attempt.id },
      'cancelled',
      cancelledPayload,
      { preserveAttemptStatus: true },
    );
  } else {
    await commitRetiredTerminal(
      client,
      { ...binding, attemptId: attempt.id },
      'cancelled',
      cancelledPayload,
      { preserveAttemptStatus: true },
    );
  }
}
