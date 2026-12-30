import type { Pool, PoolClient } from 'pg';
import {
  DocumentApprovalConfirmBodySchema,
  DocumentApprovalRejectBodySchema,
  type DocumentApprovalActionResult,
  type WorkspaceGrant,
} from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { ApplicationError, notReady, validationError } from '../../../platform/errors.js';
import {
  decideDocumentApprovalWithinTransaction,
  getDocumentApproval,
} from '../../../features/approvals/public.js';
import { lockDocumentApprovalRun } from '../../../features/conversations/public.js';
import { botScopeAllows, lockRunBotScope } from '../../../features/bots/public.js';
import { terminateRejectedDocumentRun } from './reject-document.js';
import { readRunSkillScope } from '../../tools/skill-scope.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';

type DocumentApprovalBinding = {
  ownerId: string;
  conversationId: string;
  runId: string;
  workspaceGrant: WorkspaceGrant;
};

// After attempt and Run are locked, a button can resolve a proposal, not replenish tool authority.
async function canAuthorizeDocumentApply(
  client: PoolClient,
  binding: DocumentApprovalBinding,
  phase: 'notice' | 'confirm',
): Promise<boolean> {
  try {
    try {
      await assertAccountMemoryScopeForRun(client, binding);
    } catch (error) {
      // Revoked shared memory makes a notice ineligible, but must still abort a confirmation.
      if (
        phase === 'notice' &&
        error instanceof ApplicationError &&
        error.errorCode === 'STATE_CONFLICT'
      ) {
        return false;
      }
      throw error;
    }
    const scope = await lockRunBotScope(client, binding);
    const skill = await readRunSkillScope(client, binding, scope);
    const tool = 'workspace_apply_replace';
    return (
      skill.allowedTools.has(tool) &&
      botScopeAllows(scope, tool, binding.workspaceGrant.workspace_id)
    );
  } catch (error) {
    // Deny new authorization while keeping idempotent confirmation replays reachable.
    if (error instanceof ApplicationError && error.errorCode === 'FORBIDDEN') return false;
    throw error;
  }
}

export async function lockDocumentApprovalNoticeAuthority(
  client: PoolClient,
  binding: DocumentApprovalBinding,
): Promise<{ canAuthorize: boolean }> {
  const authority = await lockDocumentApprovalRun(client, binding);
  return {
    canAuthorize:
      authority.canConfirm && (await canAuthorizeDocumentApply(client, binding, 'notice')),
  };
}

export async function confirmDocumentApproval(
  deps: { pool: Pool | null },
  ownerId: string,
  approvalId: string,
  body: unknown,
): Promise<DocumentApprovalActionResult> {
  const parsed = DocumentApprovalConfirmBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('invalid document confirm body');
  if (!deps.pool) throw notReady();
  return withOwnerTransaction(deps.pool, ownerId, (client) =>
    decideDocumentApproval(client, ownerId, approvalId, 'confirm', parsed.data),
  );
}

export async function rejectDocumentApproval(
  deps: { pool: Pool | null },
  ownerId: string,
  approvalId: string,
  body: unknown,
): Promise<DocumentApprovalActionResult> {
  const parsed = DocumentApprovalRejectBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('invalid document reject body');
  if (!deps.pool) throw notReady();
  return withOwnerTransaction(deps.pool, ownerId, (client) =>
    decideDocumentApproval(client, ownerId, approvalId, 'reject', parsed.data),
  );
}

async function decideDocumentApproval(
  client: PoolClient,
  ownerId: string,
  approvalId: string,
  action: 'confirm' | 'reject',
  body: {
    idempotency_key: string;
    presentation_hash?: string;
    seen_content?: string;
    reason?: string;
  },
): Promise<DocumentApprovalActionResult> {
  // Locate without locking, then retain attempt -> Run -> approval lock order.
  const located = await getDocumentApproval(client, ownerId, approvalId);
  const binding = {
    ownerId,
    conversationId: located.conversation_id,
    runId: located.run_id,
    workspaceGrant: located.workspace_grant,
  };
  const authority = await lockDocumentApprovalRun(client, binding);
  const canAuthorize =
    action === 'reject'
      ? authority.canAuthorize
      : authority.canConfirm && (await canAuthorizeDocumentApply(client, binding, 'confirm'));
  const { result, conversationId, runId } = await decideDocumentApprovalWithinTransaction(
    client,
    ownerId,
    approvalId,
    action,
    { canAuthorize },
    body,
  );
  if (action === 'reject' && !result.duplicate) {
    await terminateRejectedDocumentRun(client, {
      ownerId,
      conversationId,
      runId,
      approvalId,
      requestId: body.idempotency_key,
    });
  }
  return result;
}
