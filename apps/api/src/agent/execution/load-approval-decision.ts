import type { PoolClient } from 'pg';
import type { HarnessApprovalDecision } from '../../platform/harness-contracts';
import { stateConflict } from '../../platform/errors.js';
import { readDocumentApprovalDecision } from '../../features/approvals/public.js';
import { readBrowserApprovalDecision } from '../../features/conversations/public.js';
import {
  readRunInvocationStates,
  type RunInvocationState,
} from '../tools/invocations/run-state.js';

// Approval storage selection comes only from tools' immutable invocation
// projection, never from a caller's kind claim or an untrusted approval UUID.
export async function readRunApprovalDecision(
  client: PoolClient,
  binding: { ownerId: string; conversationId: string; runId: string },
  invocationId: string,
  approvalId: string,
  // Optional immutable row read from this Run on the caller's current transaction.
  row?: RunInvocationState,
): Promise<HarnessApprovalDecision> {
  row ??= (await readRunInvocationStates(client, binding)).find(
    (state) => state.invocation_id === invocationId,
  );
  if (
    row?.invocation_id !== invocationId ||
    row.state !== 'completed' ||
    row.outcome_kind !== 'approval_pending' ||
    !row.approval_ref ||
    row.approval_ref.approval_id !== approvalId
  )
    throw stateConflict('invalid trusted approval invocation reference');
  if (row.approval_ref.kind === 'browser') {
    if (row.tool_id !== 'browser_use') throw stateConflict('browser approval tool mismatch');
    return readBrowserApprovalDecision(client, binding, approvalId);
  }
  if (row.approval_ref.kind === 'document') {
    if (row.tool_id !== 'workspace_propose_replace')
      throw stateConflict('document approval tool mismatch');
    const { run_id, ...decision } = await readDocumentApprovalDecision(
      client,
      binding.ownerId,
      approvalId,
    );
    if (run_id !== binding.runId) throw stateConflict('document approval Run mismatch');
    return decision;
  }
  throw stateConflict('retired task approval cannot resume');
}
