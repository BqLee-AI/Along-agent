import type { Pool, PoolClient } from 'pg';
import {
  DocumentApprovalConfirmBodySchema,
  DocumentApprovalRejectBodySchema,
  type DocumentApprovalActionResult,
} from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { ApplicationError, notReady, validationError } from '../../../platform/errors.js';
import type { WorkspaceGrant } from '@along/contracts';
import {
  decideDocumentApprovalWithinTransaction,
  getDocumentApproval,
} from '../../../features/approvals/public.js';
import { lockDocumentApprovalRun } from '../../../features/conversations/public.js';
import { botScopeAllows, lockRunBotScope } from '../../../features/bots/public.js';
import { terminateRejectedDocumentRun } from './reject-document.js';
import { readRunSkillScope } from '../../tools/skill-scope.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';

/**
 * Reuse the exact document-approval confirmation authority chain (attempt -> Run ->
 * memory/owner -> Bot -> skills) for outbound approval notice gating without letting
 * features/approvals import agent/. Only explicit business denials return false;
 * DB/lock/unknown errors propagate to roll back the permit transaction.
 */
export async function lockDocumentApprovalNoticeAuthority(
  client: PoolClient,
  binding: {
    ownerId: string;
    conversationId: string;
    runId: string;
    workspaceGrant: WorkspaceGrant;
  },
): Promise<{ canAuthorize: boolean }> {
  const authority = await lockDocumentApprovalRun(client, binding);
  if (!authority.canConfirm) return { canAuthorize: false };
  try {
    await assertAccountMemoryScopeForRun(client, binding);
  } catch (error) {
    // assertCurrentMemoryRows / assertCurrentCatalogRows throw STATE_CONFLICT on revoked
    // shared memory destination, revision, disclosure scope, or source eligibility.
    if (
      error instanceof ApplicationError &&
      (error.errorCode === 'FORBIDDEN' || error.errorCode === 'STATE_CONFLICT')
    ) {
      return { canAuthorize: false };
    }
    throw error;
  }
  try {
    const scope = await lockRunBotScope(client, binding);
    const skill = await readRunSkillScope(client, binding, scope);
    return {
      canAuthorize:
        skill.allowedTools.has('workspace_apply_replace') &&
        botScopeAllows(scope, 'workspace_apply_replace', binding.workspaceGrant.workspace_id),
    };
  } catch (error) {
    if (error instanceof ApplicationError && error.errorCode === 'FORBIDDEN') {
      return { canAuthorize: false };
    }
    throw error;
  }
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
  const authority = await lockDocumentApprovalRun(client, {
    ownerId,
    conversationId: located.conversation_id,
    runId: located.run_id,
    workspaceGrant: located.workspace_grant,
  });
  let canAuthorize = authority.canAuthorize;
  if (action === 'confirm') {
    canAuthorize = false;
    if (authority.canConfirm) {
      const binding = { ownerId, conversationId: located.conversation_id, runId: located.run_id };
      try {
        await assertAccountMemoryScopeForRun(client, binding);
        const scope = await lockRunBotScope(client, binding);
        const skill = await readRunSkillScope(client, binding, scope);
        // A button can resolve a pending proposal, not replenish tool authority.
        canAuthorize =
          skill.allowedTools.has('workspace_apply_replace') &&
          botScopeAllows(scope, 'workspace_apply_replace', located.workspace_grant.workspace_id);
      } catch (error) {
        // Keep duplicate idempotent replays reachable after revocation; new confirms
        // still fail closed at decideDocumentApprovalWithinTransaction with 409.
        if (!(error instanceof ApplicationError && error.errorCode === 'FORBIDDEN')) throw error;
      }
    }
  }
  const { result, conversationId, runId } = await decideDocumentApprovalWithinTransaction(
    client,
    ownerId,
    approvalId,
    action,
    { canAuthorize, readOnly: authority.readOnly },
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
