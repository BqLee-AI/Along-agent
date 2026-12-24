import type { PoolClient } from 'pg';
import type { ExternalActionApprovalSummary, WorkspaceGrant } from '@along/contracts';
import { assertWritableConversation } from '../../db/legacy-history.js';
import { ApplicationError } from '../../platform/errors.js';
import {
  buildDeliveryIdempotencyKey,
  enqueueChannelDelivery,
  listActiveChannelPreferencesForEnqueue,
  type SourceFenceResult,
} from '../channels/public.js';
import { lockCurrentWorkspaceGrant, WorkspaceDeniedError } from '../workspaces/public.js';
import { getDocumentApproval } from './document/document-query.js';
import { assertReminderBotScope } from './reminder/confirm.js';
import { getApprovalForUpdate } from './reminder/repository.js';

export type ApprovalNoticeKind = 'reminder' | 'document' | 'external_action';

export type DocumentRunAuthorityCheck = (
  client: PoolClient,
  binding: {
    ownerId: string;
    conversationId: string;
    runId: string;
    workspaceGrant: WorkspaceGrant;
  },
) => Promise<{ canAuthorize: boolean }>;

/**
 * Enqueue typed approval notices with an empty payload inside the caller's
 * creation/revision transaction. Sensitive summaries are never stored at enqueue
 * time; only a whitelisted notice is generated and frozen at first permit.
 */
export async function enqueueApprovalNoticesIfEnabled(
  client: PoolClient,
  ownerId: string,
  input: { approvalKind: ApprovalNoticeKind; approvalId: string; expiresAt?: Date },
): Promise<void> {
  const prefs = await listActiveChannelPreferencesForEnqueue(client, ownerId, 'approval_notice');
  if (prefs.length === 0) return;
  for (const pref of prefs) {
    await enqueueChannelDelivery(client, {
      ownerId,
      channelKind: pref.channel_kind,
      bindingId: pref.binding_id,
      sourceKind: 'approval_notice',
      sourceId: input.approvalId,
      idempotencyKey: buildDeliveryIdempotencyKey({
        sourceKind: 'approval_notice',
        approvalKind: input.approvalKind,
        approvalId: input.approvalId,
        channelKind: pref.channel_kind,
      }),
      payloadText: '',
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      metadata: {
        approval_kind: input.approvalKind,
        pref_revision: pref.revision,
      },
    });
  }
}

const BUSINESS_DENIAL_ERROR_CODES = new Set([
  'FORBIDDEN',
  'NOT_FOUND',
  'APPROVAL_EXPIRED',
  'APPROVAL_SUPERSEDED',
  'PRESENTATION_MISMATCH',
]);

function isBusinessDenial(error: unknown): boolean {
  if (error instanceof WorkspaceDeniedError) return true;
  return error instanceof ApplicationError && BUSINESS_DENIAL_ERROR_CODES.has(error.errorCode);
}

/**
 * Path C (reminder approval notice): preserves the existing approval-row-first lock order:
 *   users SHARE -> approvals UPDATE -> writable history / pending / expiry ->
 *   plain SELECT predecessor & tool_invocations -> personal_bots SHARE.
 * Never adds an approvals -> Run or approvals -> lockOwner edge.
 * Uses only whitelisted fields (generic title, effective expiry, deep link).
 */
export async function verifyReminderApprovalForNotice(
  client: PoolClient,
  ownerId: string,
  approvalId: string,
): Promise<SourceFenceResult> {
  try {
    const row = await getApprovalForUpdate(client, approvalId);
    if (!row || row.owner_id !== ownerId) {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    if (row.state !== 'pending') {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    await assertWritableConversation(client, ownerId, row.conversation_id);
    const {
      rows: [clock],
    } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const nowMs = clock!.now.getTime();
    const effectiveExpiryMs = Math.min(row.expires_at.getTime(), row.fire_at_utc.getTime());
    if (effectiveExpiryMs <= nowMs) {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    await assertReminderBotScope(client, row);
    const title = row.kind === 'cancel_task' ? '取消提醒待确认' : '新建提醒待确认';
    const expiresIso = new Date(effectiveExpiryMs).toISOString();
    return {
      ok: true,
      payloadText: `${title}\n有效期至：${expiresIso}\n请在网页端查看并确认：/approvals/${row.id}`,
    };
  } catch (error) {
    if (isBusinessDenial(error)) return { ok: false, failureCode: 'approval_ineligible' };
    throw error;
  }
}

/**
 * Path B (document approval notice): strictly matches document-decision lock order:
 *   users SHARE -> unlocked locate -> injected attempt UPDATE -> Run UPDATE ->
 *   memory/Bot/skill scope checks -> document_approvals UPDATE ->
 *   lockCurrentWorkspaceGrant (locks cloud_workspaces FOR UPDATE before check).
 * Only explicit business denials map to skipped; DB/lock/unknown errors propagate.
 * Uses only whitelisted fields (generic title, deep link; no path/name/preview/diff).
 */
export async function verifyDocumentApprovalForNotice(
  client: PoolClient,
  ownerId: string,
  approvalId: string,
  lockDocumentRunAuthority: DocumentRunAuthorityCheck,
): Promise<SourceFenceResult> {
  try {
    const located = await getDocumentApproval(client, ownerId, approvalId, false);
    if (located.state !== 'pending') {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    const authority = await lockDocumentRunAuthority(client, {
      ownerId,
      conversationId: located.conversation_id,
      runId: located.run_id,
      workspaceGrant: located.workspace_grant,
    });
    if (!authority.canAuthorize) {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    const row = await getDocumentApproval(client, ownerId, approvalId, true);
    if (row.state !== 'pending') {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    const summary = await lockCurrentWorkspaceGrant(client, ownerId, row.workspace_grant);
    if (!summary.writable_paths.includes(row.relative_path)) {
      return { ok: false, failureCode: 'approval_ineligible' };
    }
    return {
      ok: true,
      payloadText: `文档变更待审批\n请在网页端查看并确认：/document-approvals/${row.id}`,
    };
  } catch (error) {
    if (isBusinessDenial(error)) return { ok: false, failureCode: 'approval_ineligible' };
    throw error;
  }
}

/** Whitelist-only text formatter for external_action approval notices. */
export function formatExternalActionNoticePayload(summary: ExternalActionApprovalSummary): string {
  return `${summary.title}\n有效期至：${summary.expires_at}\n请在网页端查看并确认：${summary.href}`;
}
