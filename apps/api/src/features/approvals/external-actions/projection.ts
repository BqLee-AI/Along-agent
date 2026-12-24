import type { PoolClient } from 'pg';
import type {
  ExternalActionApprovalDetail,
  ExternalActionApprovalRef,
  ExternalActionApprovalSummary,
} from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { ApplicationError, notFound, unauthorized } from '../../../platform/errors.js';
import { isActiveOwner, readViewerAccess } from '../../identity/public.js';
import { lockOwner } from '../../model-providers/public.js';
import { backgroundPauseGate, isBackgroundOpportunitySkipped } from '../../oversight/public.js';
import { assertFrozenPresentation } from './presentation.js';
import {
  correlationBlocker,
  loadApproval,
  lockAuthority,
  verifyOnline,
  type ExternalActionDeps,
  type ExternalActionRow,
} from './store.js';
import {
  prepareViewerDisclosure,
  viewerTransaction,
  type ExternalActionViewer,
} from './service.js';

async function eligible(client: PoolClient, row: ExternalActionRow) {
  const {
    rows: [time],
  } = await client.query<{ valid: boolean }>('SELECT $1::timestamptz>clock_timestamp() AS valid', [
    row.expires_at,
  ]);
  return row.state === 'pending' && time!.valid && !(await correlationBlocker(client, row));
}
export async function readExternalAction(
  deps: ExternalActionDeps,
  viewer: ExternalActionViewer,
  id: string,
): Promise<ExternalActionApprovalDetail> {
  const ownerId = viewer.ownerId.toLowerCase();
  id = id.toLowerCase();
  const normalizedViewer = { ownerId, sessionId: viewer.sessionId };
  const online = await prepareViewerDisclosure(deps, normalizedViewer, id);
  return viewerTransaction(deps, normalizedViewer, async (client) => {
    const row = await loadApproval(client, ownerId, id);
    if (!row) throw notFound();
    assertFrozenPresentation(row);
    const disclose = online && (await lockAuthority(client, deps.config, row, 'disclosure'));
    const {
      rows: [facts],
    } = await client.query<{
      decision: 'confirm' | 'reject' | null;
      decided_at: Date | null;
      resolved_at: Date | null;
      successor: string | null;
      current: boolean;
      conflict: boolean;
    }>(
      `SELECT
      (SELECT action FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2 AND action IN ('confirm','reject')) AS decision,
      (SELECT created_at FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2 AND action IN ('confirm','reject')) AS decided_at,
      (SELECT created_at FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2 AND action='resolve_not_effective') AS resolved_at,
      (SELECT id FROM external_action_approvals WHERE owner_id=$1 AND replaces_approval_id=$2) AS successor,
      $3::timestamptz>clock_timestamp() AS current,
      EXISTS(SELECT 1 FROM external_action_approvals a JOIN external_action_decisions d ON d.owner_id=a.owner_id AND d.target_approval_id=a.id AND d.action='resolve_not_effective' WHERE a.owner_id=$1 AND a.action_correlation_key=$4 AND a.effect_state='executed') AS conflict`,
      [ownerId, id, row.expires_at, row.action_correlation_key],
    );
    const pending = row.state === 'pending' && facts!.current;
    const actionable = pending && disclose && !(await correlationBlocker(client, row));
    const paused = actionable && (await backgroundPauseGate.isBackgroundPaused(client, ownerId));
    // Re-check session expiry after waiting on business locks before disclosing detail.
    if (!(await readViewerAccess(client, ownerId, normalizedViewer.sessionId, null, 'session')))
      throw unauthorized();
    const reconcile =
      row.effect_state === 'unknown' &&
      row.dispatch_ended_at !== null &&
      facts!.resolved_at === null;
    return {
      approval_kind: 'external_action',
      approval_id: row.id,
      action_kind: row.action_kind,
      state: row.state === 'pending' && !facts!.current ? 'expired' : row.state,
      created_at: row.created_at.toISOString(),
      expires_at: row.expires_at.toISOString(),
      presentation_version: disclose ? row.presentation_version : null,
      presentation_hash: disclose ? row.presentation_hash : null,
      action_correlation_key: disclose || reconcile ? row.action_correlation_key : null,
      preview: disclose ? { body: row.seen_content, action: row.frozen_action } : null,
      decision: facts!.decision
        ? { action: facts!.decision, created_at: facts!.decided_at!.toISOString() }
        : null,
      effect: {
        status: row.effect_state,
        permit_id: row.permit_id,
        permitted_at: row.permitted_at?.toISOString() ?? null,
        upstream_receipt_id: disclose ? row.upstream_receipt_id : null,
        dispatch_ended_at: row.dispatch_ended_at?.toISOString() ?? null,
        resolved_at: facts!.resolved_at?.toISOString() ?? null,
        conflict: facts!.conflict,
      },
      can_confirm: actionable && !paused,
      can_reject: pending && disclose,
      can_revise: actionable,
      can_reconcile: reconcile,
      replaces_approval_id: row.replaces_approval_id,
      successor_approval_id: facts!.successor,
      blocked_by_approval_id: row.blocked_by_approval_id,
    };
  });
}

export type ExternalActionDisclosurePreparation = {
  owner_id: string;
  approval_id: string;
  presentation_hash: string;
  verified_at: number;
};
const DISCLOSURE_PREPARATION_TTL_MS = 30_000;
const consumedPreparations = new WeakSet<ExternalActionDisclosurePreparation>();

function isValidFrozenPresentation(row: ExternalActionRow): boolean {
  try {
    assertFrozenPresentation(row);
    return true;
  } catch (error) {
    if (error instanceof ApplicationError && error.errorCode === 'PRESENTATION_MISMATCH')
      return false;
    throw error;
  }
}
export type ExternalActionDelivery =
  | { status: 'eligible'; summary: ExternalActionApprovalSummary }
  | { status: 'skipped'; reason: 'ineligible' };

export interface ExternalActionProposalReceiptRow {
  approval_id: string;
  owner_id: string;
  source_kind: 'conversation' | 'standing';
  source_invocation_id: string | null;
  action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
  presentation_hash: string;
  expires_at: string;
}

/**
 * Public use-case for `agent/tools/invocations/accept.ts` to verify that an
 * `external_action_proposal` receipt matches the persisted frozen proposal row
 * in the same transaction without querying `external_action_approvals` directly.
 */
export async function readExternalActionProposalReceipt(
  client: PoolClient,
  ownerId: string,
  approvalId: string,
): Promise<ExternalActionProposalReceiptRow | null> {
  const {
    rows: [row],
  } = await client.query<{
    id: string;
    owner_id: string;
    source_kind: 'conversation' | 'standing';
    source_invocation_id: string | null;
    action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
    presentation_hash: string;
    expires_at: Date;
  }>(
    `SELECT id, owner_id, source_kind, source_invocation_id, action_kind, presentation_hash, expires_at
     FROM external_action_approvals
     WHERE owner_id = $1 AND id = $2`,
    [ownerId.toLowerCase(), approvalId.toLowerCase()],
  );
  if (!row) return null;
  return {
    approval_id: row.id,
    owner_id: row.owner_id,
    source_kind: row.source_kind,
    source_invocation_id: row.source_invocation_id,
    action_kind: row.action_kind,
    presentation_hash: row.presentation_hash,
    expires_at: row.expires_at.toISOString(),
  };
}

export interface StandingRunActionProposalRow {
  standing_run_id: string;
  approval_id: string;
  ordinal: number;
  action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
  state: string;
  effect_state: string;
  blocked_by_approval_id: string | null;
}

/** Public read projection for standing-tasks so it never queries `external_action_approvals` directly. */
export async function listStandingRunActionProposals(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  runIds: readonly string[],
): Promise<StandingRunActionProposalRow[]> {
  if (runIds.length === 0) return [];
  const { rows } = await client.query<{
    standing_run_id: string;
    id: string;
    source_action_ordinal: number;
    action_kind: 'email_send' | 'feishu_calendar_upsert' | 'feishu_doc_write';
    state: string;
    effect_state: string;
    blocked_by_approval_id: string | null;
  }>(
    `SELECT standing_run_id, id, source_action_ordinal, action_kind, state, effect_state, blocked_by_approval_id
     FROM external_action_approvals
     WHERE owner_id = $1 AND source_kind = 'standing'
       AND standing_run_id = ANY($2::uuid[]) AND replaces_approval_id IS NULL
     ORDER BY standing_run_id, source_action_ordinal`,
    [ownerId.toLowerCase(), runIds],
  );
  return rows.map((p) => ({
    standing_run_id: p.standing_run_id,
    approval_id: p.id,
    ordinal: p.source_action_ordinal,
    action_kind: p.action_kind,
    state: p.state,
    effect_state: p.effect_state,
    blocked_by_approval_id: p.blocked_by_approval_id,
  }));
}

/** Never hand #401 frozen source material or an old summary to reuse. Preparation
 * runs external checks outside PG; callers must obtain the final result before
 * locking their delivery/binding rows. Only a fresh, unconsumed eligible result may be sent.
 */
export function createExternalActionApprovalProjection(deps: ExternalActionDeps) {
  async function prepareDisclosure(
    ownerId: string,
    ref: ExternalActionApprovalRef,
  ): Promise<ExternalActionDisclosurePreparation | null> {
    ownerId = ownerId.toLowerCase();
    const approvalId = ref.approval_id.toLowerCase();
    const row = await withOwnerTransaction(deps.pool, ownerId, async (client) => {
      if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return null;
      await lockOwner(client, ownerId);
      const row = await loadApproval(client, ownerId, approvalId);
      if (
        !row ||
        !isValidFrozenPresentation(row) ||
        !(await lockAuthority(client, deps.config, row, 'disclosure')) ||
        !(await eligible(client, row))
      )
        return null;
      return row;
    });
    if (!row || !(await verifyOnline(deps.config, row, 'disclosure'))) return null;
    return {
      owner_id: ownerId,
      approval_id: row.id,
      presentation_hash: row.presentation_hash,
      verified_at: Date.now(),
    };
  }
  async function revalidateForDelivery(
    client: PoolClient,
    ownerId: string,
    preparation: ExternalActionDisclosurePreparation | null,
  ): Promise<ExternalActionDelivery> {
    const skipped = { status: 'skipped', reason: 'ineligible' } as const;
    ownerId = ownerId.toLowerCase();
    if (!preparation || preparation.owner_id !== ownerId) return skipped;
    if (consumedPreparations.has(preparation)) return skipped;
    consumedPreparations.add(preparation);
    const age = Date.now() - preparation.verified_at;
    if (!Number.isFinite(age) || age < 0 || age > DISCLOSURE_PREPARATION_TTL_MS) return skipped;
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return skipped;
    await lockOwner(client, ownerId);
    const before = await loadApproval(client, ownerId, preparation.approval_id);
    if (
      !before ||
      !isValidFrozenPresentation(before) ||
      !(await lockAuthority(client, deps.config, before, 'disclosure'))
    )
      return skipped;
    const row = await loadApproval(client, ownerId, before.id, true);
    if (
      !row ||
      !isValidFrozenPresentation(row) ||
      row.presentation_hash !== preparation.presentation_hash ||
      !(await eligible(client, row)) ||
      (await isBackgroundOpportunitySkipped(client, ownerId, row.created_at))
    )
      return skipped;
    const title =
      row.action_kind === 'email_send'
        ? '邮件发送待审批'
        : row.action_kind === 'feishu_calendar_upsert'
          ? '日历变更待审批'
          : '在线文档变更待审批';
    return {
      status: 'eligible',
      summary: {
        approval_kind: 'external_action',
        approval_id: row.id,
        href: `/external-action-approvals/${row.id}`,
        title,
        expires_at: row.expires_at.toISOString(),
      },
    };
  }
  return {
    prepareDisclosure,
    revalidateForDelivery,
    async readSummary(ownerId: string, ref: ExternalActionApprovalRef) {
      const prep = await prepareDisclosure(ownerId, ref);
      return withOwnerTransaction(deps.pool, ownerId, (client) =>
        revalidateForDelivery(client, ownerId, prep),
      );
    },
  };
}
