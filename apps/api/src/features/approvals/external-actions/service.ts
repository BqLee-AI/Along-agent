import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  ExternalAction,
  ExternalActionApprovalRef,
  ExternalActionDecisionBody,
  ExternalActionOperationReceipt,
  ExternalActionRevisionBody,
  ExternalActionReconciliationBody,
  ExternalActionState,
} from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import {
  approvalExpired,
  notFound,
  presentationMismatch,
  stateConflict,
  unauthorized,
  validationError,
} from '../../../platform/errors.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { isActiveOwner, lockViewerAccess, readViewerAccess } from '../../identity/public.js';
import { lockOwner } from '../../model-providers/public.js';
import { requireBackgroundRunning } from '../../oversight/public.js';
import { assertFrozenPresentation, digest, freezePresentation } from './presentation.js';
import { enqueueApprovalNoticesIfEnabled } from '../notice.js';
import {
  correlationBlocker,
  isCalendarActionSupportedForProposal,
  loadApproval,
  lockAuthoritiesBatch,
  lockAuthority,
  lockCandidates,
  lockCandidatesBatch,
  recoverDocumentCorrelationBaseline,
  verifyOnline,
  type CreateExternalActionInput,
  type ExternalActionConfig,
  type ExternalActionDeps,
  type ExternalActionRow,
} from './store.js';
import type { StandingActionBlockReason } from '@along/contracts';

export interface ExternalActionViewer {
  ownerId: string;
  sessionId: string;
}
type FrozenFields = Pick<
  ExternalActionRow,
  | 'id'
  | 'owner_id'
  | 'source_kind'
  | 'source_invocation_id'
  | 'standing_run_id'
  | 'source_action_ordinal'
  | 'delegation_id'
  | 'source_evidence'
  | 'correlation_basis'
  | 'action_correlation_key'
  | 'target_connection_id'
  | 'target_purpose'
  | 'target_grant_revision'
  | 'action_kind'
  | 'created_at'
  | 'expires_at'
  | 'replaces_approval_id'
  | 'frozen_action'
  | 'presentation_version'
  | 'presentation_hash'
  | 'seen_content'
>;
interface DecisionRow {
  action: ExternalActionOperationReceipt['action'];
  target_approval_id: string;
  request_hash: string;
  successor_approval_id: string | null;
  created_at: Date;
}

async function insertApproval(client: PoolClient, row: FrozenFields) {
  await client.query(
    `INSERT INTO external_action_approvals(id,owner_id,source_kind,source_invocation_id,standing_run_id,source_action_ordinal,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,created_at,expires_at,replaces_approval_id,frozen_action,presentation_version,presentation_hash,seen_content)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
    [
      row.id,
      row.owner_id,
      row.source_kind,
      row.source_invocation_id,
      row.standing_run_id,
      row.source_action_ordinal,
      row.delegation_id,
      row.source_evidence,
      row.correlation_basis,
      row.action_correlation_key,
      row.target_connection_id,
      row.target_purpose,
      row.target_grant_revision,
      row.action_kind,
      row.created_at,
      row.expires_at,
      row.replaces_approval_id,
      row.frozen_action,
      row.presentation_version,
      row.presentation_hash,
      row.seen_content,
    ],
  );
  await enqueueApprovalNoticesIfEnabled(client, row.owner_id, {
    approvalKind: 'external_action',
    approvalId: row.id,
    expiresAt: row.expires_at,
  });
}
async function databaseNow(client: PoolClient): Promise<Date> {
  const { rows } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return rows[0]!.now;
}

/** Runtime calls inside the acceptance transaction, after its attempt, Run,
 * invocation and memory/model locks, with identity qualification already established.
 * The composite FK to immutable tool_invocations(owner_id,invocation_id) takes
 * KEY SHARE, compatible with runtime NO KEY UPDATE; never fetch Runtime row locks here.
 * Connector preflight is outside this transaction (source authority must be local PG only).
 */
export async function createExternalAction(
  client: PoolClient,
  config: ExternalActionConfig,
  ownerId: string,
  input: CreateExternalActionInput,
): Promise<ExternalActionApprovalRef> {
  ownerId = ownerId.toLowerCase();
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw unauthorized();
  await lockOwner(client, ownerId);
  const sourceId = (
    input.source.kind === 'conversation' ? input.source.invocation_id : input.source.run_id
  ).toLowerCase();
  const ordinal = input.source.kind === 'standing' ? input.source.ordinal : null;
  const {
    rows: [existing],
  } = await client.query<{ id: string }>(
    `SELECT id FROM external_action_approvals WHERE owner_id=$1 AND replaces_approval_id IS NULL AND ((source_kind='conversation' AND source_invocation_id=$2 AND $3::int IS NULL) OR (source_kind='standing' AND standing_run_id=$2 AND source_action_ordinal=$3))`,
    [ownerId, sourceId, ordinal],
  );
  if (existing) return { approval_kind: 'external_action', approval_id: existing.id };
  if (!config.source || !config.targets?.[input.action.kind])
    throw stateConflict('External write capability unavailable.');
  await requireBackgroundRunning(client, ownerId);
  const identity = await config.source.verifyCreation(client, ownerId, input);
  if (
    !identity.delegation_id ||
    !identity.correlation_basis.namespace ||
    !identity.correlation_basis.identity
  )
    throw validationError('Missing trusted delegation or business identity.');
  // The host chooses the natural identity from authoritative source/target facts.
  // Never derive it from mutable content, grant generation, or an invocation ID.
  const { namespace, identity: businessIdentity } = identity.correlation_basis;
  const action = input.action;
  if (!isCalendarActionSupportedForProposal(action)) {
    throw validationError(
      'Feishu Calendar v4 only permits event creation without participants or invitations.',
    );
  }
  const createdAt = await databaseNow(client);
  if (!(input.expires_at > createdAt)) throw approvalExpired();
  const row = {
    id: randomUUID(),
    owner_id: ownerId,
    source_kind: input.source.kind,
    source_invocation_id: input.source.kind === 'conversation' ? sourceId : null,
    standing_run_id: input.source.kind === 'standing' ? sourceId : null,
    source_action_ordinal: ordinal,
    ...identity,
    action_correlation_key: digest(
      'external-action-correlation/v1',
      ownerId,
      action.kind,
      namespace,
      businessIdentity,
    ),
    target_connection_id: input.target_connection_id.toLowerCase(),
    target_grant_revision: input.target_grant_revision.toLowerCase(),
    target_purpose:
      action.kind === 'email_send'
        ? 'email_send'
        : action.kind === 'feishu_calendar_upsert'
          ? 'calendar_write'
          : 'document_write',
    action_kind: action.kind,
    created_at: createdAt,
    expires_at: input.expires_at,
    replaces_approval_id: null,
  } as const;
  const frozen: FrozenFields = { ...row, ...freezePresentation(row, action) };
  const pending: ExternalActionRow = {
    ...frozen,
    state: 'pending',
    effect_state: 'not_started',
    permit_id: null,
    permitted_at: null,
    executor_instance_id: null,
    executor_process_identity: null,
    dispatch_ended_at: null,
    dispatch_end_reason: null,
    dispatch_end_evidence: null,
    upstream_receipt_id: null,
    upstream_receipt: null,
    effect_updated_at: null,
    blocked_by_approval_id: null,
    blocked_reason: null,
  };
  if (!(await lockAuthority(client, config, pending, 'execution')))
    throw stateConflict('External write capability unavailable.');
  // Recover immutable document anchor baseline AFTER owner + authority locks,
  // BEFORE locking candidate approval rows, so rev 10 & rev 11 never split keys.
  let finalFrozen = frozen;
  let finalPending = pending;
  if (action.kind === 'feishu_doc_write') {
    const recovered = await recoverDocumentCorrelationBaseline(client, ownerId, action.document_id);
    if (recovered.kind === 'ambiguous') {
      throw stateConflict('The related action requires review.', {
        approval_kind: 'external_action',
        approval_id: recovered.approval_id,
        action_correlation_key: recovered.action_correlation_key,
        reason: recovered.reason,
      });
    }
    if (
      recovered.kind === 'anchor' &&
      recovered.action_correlation_key !== pending.action_correlation_key
    ) {
      const anchoredRow = {
        ...row,
        correlation_basis: recovered.correlation_basis,
        action_correlation_key: recovered.action_correlation_key,
      };
      finalFrozen = { ...anchoredRow, ...freezePresentation(anchoredRow, action) };
      finalPending = { ...pending, ...finalFrozen };
    }
  }
  await lockCandidates(client, ownerId, finalPending.action_correlation_key);
  const blocker = await correlationBlocker(client, finalPending);
  if (blocker)
    throw stateConflict('The related action requires review.', {
      approval_kind: 'external_action',
      ...blocker,
    });
  await insertApproval(client, finalFrozen);
  await recordSecurityAuditEvent(client, {
    ownerId,
    eventType: 'external_action.approval',
    outcome: 'succeeded',
    resourceType: 'external_action_approval',
    resourceId: finalFrozen.id,
    metadata: { action: 'propose' },
  });
  return { approval_kind: 'external_action', approval_id: finalFrozen.id };
}

export type BatchExternalActionItem =
  | { kind: 'proposal'; ordinal: number; input: CreateExternalActionInput }
  | {
      kind: 'identity_blocked';
      ordinal: number;
      action_kind: ExternalAction['kind'];
      reason: 'missing_correlation_identity' | 'ambiguous_correlation_identity';
    };

export interface BatchExternalActionBlocked {
  ordinal: number;
  action_kind: ExternalAction['kind'];
  reason: StandingActionBlockReason;
  action_correlation_key: string | null;
  blocked_by_approval_id: string | null;
}

export interface BatchExternalActionResult {
  created: Array<{
    ordinal: number;
    ref: ExternalActionApprovalRef;
    action_correlation_key: string;
  }>;
  blocked: BatchExternalActionBlocked[];
}

/**
 * Standing multi-action deterministic preflight and atomic acceptance.
 * Acquires ALL source locks, then ALL target write locks, BEFORE locking ANY
 * external_action_approvals rows in ascending id order. Structural, evidence,
 * authorization, and storage errors always throw (never downgraded to partial success).
 */
export async function createExternalActionsBatch(
  client: PoolClient,
  config: ExternalActionConfig,
  ownerId: string,
  items: readonly BatchExternalActionItem[],
): Promise<BatchExternalActionResult> {
  ownerId = ownerId.toLowerCase();
  if (items.length === 0) return { created: [], blocked: [] };
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw unauthorized();
  await lockOwner(client, ownerId);
  await requireBackgroundRunning(client, ownerId);

  const created: BatchExternalActionResult['created'] = [];
  const blocked: BatchExternalActionBlocked[] = [];
  const createdAt = await databaseNow(client);

  // Phase 1: Deterministic preflight & replay lookup (NO approval row locks yet).
  interface PreparedProposal {
    ordinal: number;
    rowBase: Omit<
      FrozenFields,
      'frozen_action' | 'presentation_version' | 'presentation_hash' | 'seen_content'
    >;
    action: ExternalAction;
    frozen: FrozenFields;
    pending: ExternalActionRow;
  }
  const toCreate: PreparedProposal[] = [];

  for (const item of items) {
    if (item.kind === 'identity_blocked') {
      blocked.push({
        ordinal: item.ordinal,
        action_kind: item.action_kind,
        reason: item.reason,
        action_correlation_key: null,
        blocked_by_approval_id: null,
      });
      continue;
    }
    const { input } = item;
    if (input.source.kind !== 'standing') {
      throw validationError('Batch creation supports standing proposals only.');
    }
    const sourceId = input.source.run_id.toLowerCase();
    const ordinal = input.source.ordinal;
    const {
      rows: [existing],
    } = await client.query<{ id: string; action_correlation_key: string }>(
      `SELECT id, action_correlation_key FROM external_action_approvals
       WHERE owner_id=$1 AND replaces_approval_id IS NULL
         AND source_kind='standing' AND standing_run_id=$2 AND source_action_ordinal=$3`,
      [ownerId, sourceId, ordinal],
    );
    if (existing) {
      created.push({
        ordinal,
        ref: { approval_kind: 'external_action', approval_id: existing.id },
        action_correlation_key: existing.action_correlation_key,
      });
      continue;
    }
    if (!config.source || !config.targets?.[input.action.kind]) {
      throw stateConflict('External write capability unavailable.');
    }
    if (!isCalendarActionSupportedForProposal(input.action)) {
      throw validationError(
        'Feishu Calendar v4 only permits event creation without participants or invitations.',
      );
    }
    if (!(input.expires_at > createdAt)) throw approvalExpired();
    const identity = await config.source.verifyCreation(client, ownerId, input);
    if (
      !identity.delegation_id ||
      !identity.correlation_basis.namespace ||
      !identity.correlation_basis.identity
    ) {
      throw validationError('Missing trusted delegation or business identity.');
    }
    const action = input.action;
    const rowBase = {
      id: randomUUID(),
      owner_id: ownerId,
      source_kind: 'standing' as const,
      source_invocation_id: null,
      standing_run_id: sourceId,
      source_action_ordinal: ordinal,
      ...identity,
      action_correlation_key: digest(
        'external-action-correlation/v1',
        ownerId,
        action.kind,
        identity.correlation_basis.namespace,
        identity.correlation_basis.identity,
      ),
      target_connection_id: input.target_connection_id.toLowerCase(),
      target_grant_revision: input.target_grant_revision.toLowerCase(),
      target_purpose:
        action.kind === 'email_send'
          ? ('email_send' as const)
          : action.kind === 'feishu_calendar_upsert'
            ? ('calendar_write' as const)
            : ('document_write' as const),
      action_kind: action.kind,
      created_at: createdAt,
      expires_at: input.expires_at,
      replaces_approval_id: null,
    };
    const frozen: FrozenFields = { ...rowBase, ...freezePresentation(rowBase, action) };
    const pending: ExternalActionRow = {
      ...frozen,
      state: 'pending',
      effect_state: 'not_started',
      permit_id: null,
      permitted_at: null,
      executor_instance_id: null,
      executor_process_identity: null,
      dispatch_ended_at: null,
      dispatch_end_reason: null,
      dispatch_end_evidence: null,
      upstream_receipt_id: null,
      upstream_receipt: null,
      effect_updated_at: null,
      blocked_by_approval_id: null,
      blocked_reason: null,
    };
    toCreate.push({ ordinal, rowBase, action, frozen, pending });
  }

  if (toCreate.length === 0) {
    created.sort((a, b) => a.ordinal - b.ordinal);
    blocked.sort((a, b) => a.ordinal - b.ordinal);
    return { created, blocked };
  }

  // Phase 2: Lock ALL source authorities then ALL target write authorities BEFORE any approval lock.
  const authResults = await lockAuthoritiesBatch(
    client,
    config,
    toCreate.map((c) => c.pending),
    'execution',
  );
  if (authResults.some((ok) => !ok)) {
    throw stateConflict('External write capability unavailable.');
  }

  // Phase 3: Recover document anchor baselines and lock ALL candidate approval rows once (ORDER BY id).
  const ambiguousByOrdinal = new Map<
    number,
    { approval_id: string; action_correlation_key: string; reason: StandingActionBlockReason }
  >();
  for (const candidate of toCreate) {
    if (candidate.action.kind !== 'feishu_doc_write') continue;
    const recovered = await recoverDocumentCorrelationBaseline(
      client,
      ownerId,
      candidate.action.document_id,
    );
    if (recovered.kind === 'ambiguous') {
      ambiguousByOrdinal.set(candidate.ordinal, {
        approval_id: recovered.approval_id,
        action_correlation_key: recovered.action_correlation_key,
        reason: recovered.reason as StandingActionBlockReason,
      });
    } else if (
      recovered.kind === 'anchor' &&
      recovered.action_correlation_key !== candidate.pending.action_correlation_key
    ) {
      const anchoredRow = {
        ...candidate.rowBase,
        correlation_basis: recovered.correlation_basis,
        action_correlation_key: recovered.action_correlation_key,
      };
      candidate.frozen = { ...anchoredRow, ...freezePresentation(anchoredRow, candidate.action) };
      candidate.pending = { ...candidate.pending, ...candidate.frozen };
    }
  }

  await lockCandidatesBatch(
    client,
    ownerId,
    toCreate.map((c) => c.pending.action_correlation_key),
  );

  // Phase 4: Evaluate correlation blockers & in-batch duplicates in deterministic ordinal order.
  const seenInBatch = new Map<string, string>();
  for (const existing of created) {
    if (!seenInBatch.has(existing.action_correlation_key)) {
      seenInBatch.set(existing.action_correlation_key, existing.ref.approval_id);
    }
  }
  const ordered = [...toCreate].sort((a, b) => a.ordinal - b.ordinal);
  for (const candidate of ordered) {
    const ambiguous = ambiguousByOrdinal.get(candidate.ordinal);
    if (ambiguous) {
      blocked.push({
        ordinal: candidate.ordinal,
        action_kind: candidate.action.kind,
        reason: ambiguous.reason,
        action_correlation_key: ambiguous.action_correlation_key,
        blocked_by_approval_id: ambiguous.approval_id,
      });
      continue;
    }
    const existingBlocker = await correlationBlocker(client, candidate.pending);
    if (existingBlocker) {
      blocked.push({
        ordinal: candidate.ordinal,
        action_kind: candidate.action.kind,
        reason: existingBlocker.reason as StandingActionBlockReason,
        action_correlation_key: candidate.pending.action_correlation_key,
        blocked_by_approval_id: existingBlocker.approval_id,
      });
      continue;
    }
    const dupApprovalId = seenInBatch.get(candidate.pending.action_correlation_key);
    if (dupApprovalId) {
      blocked.push({
        ordinal: candidate.ordinal,
        action_kind: candidate.action.kind,
        reason: 'duplicate_in_batch',
        action_correlation_key: candidate.pending.action_correlation_key,
        blocked_by_approval_id: dupApprovalId,
      });
      continue;
    }
    await insertApproval(client, candidate.frozen);
    await recordSecurityAuditEvent(client, {
      ownerId,
      eventType: 'external_action.approval',
      outcome: 'succeeded',
      resourceType: 'external_action_approval',
      resourceId: candidate.frozen.id,
      metadata: { action: 'propose' },
    });
    seenInBatch.set(candidate.pending.action_correlation_key, candidate.frozen.id);
    created.push({
      ordinal: candidate.ordinal,
      ref: { approval_kind: 'external_action', approval_id: candidate.frozen.id },
      action_correlation_key: candidate.pending.action_correlation_key,
    });
  }

  created.sort((a, b) => a.ordinal - b.ordinal);
  blocked.sort((a, b) => a.ordinal - b.ordinal);
  return { created, blocked };
}

export async function viewerTransaction<T>(
  deps: ExternalActionDeps,
  viewer: ExternalActionViewer,
  work: (client: PoolClient) => Promise<T>,
) {
  const ownerId = viewer.ownerId.toLowerCase();
  return withOwnerTransaction(deps.pool, ownerId, async (client) => {
    if (!(await lockViewerAccess(client, ownerId, viewer.sessionId, null, 'session')))
      throw unauthorized();
    await lockOwner(client, ownerId);
    return work(client);
  });
}

export async function prepareViewerDisclosure(
  deps: ExternalActionDeps,
  viewer: ExternalActionViewer,
  id: string,
  operation?: 'confirm' | 'revise',
  replacement?: ExternalAction,
) {
  const ownerId = viewer.ownerId.toLowerCase();
  id = id.toLowerCase();
  const before = await viewerTransaction(deps, { ...viewer, ownerId }, async (client) => {
    const row = await loadApproval(client, ownerId, id);
    if (!row) throw notFound();
    assertFrozenPresentation(row);
    if (!(await lockAuthority(client, deps.config, row, 'disclosure'))) return null;
    if (!(await readViewerAccess(client, ownerId, viewer.sessionId, null, 'session')))
      throw unauthorized();
    return row;
  });
  if (!before) return false;
  if (!(await verifyOnline(deps.config, before, 'disclosure'))) return false;
  if (!operation) return true;
  return verifyOnline(
    deps.config,
    replacement && before.action_kind === replacement.kind
      ? { ...before, frozen_action: replacement }
      : before,
    'execution',
  );
}

function receipt(row: DecisionRow, duplicate: boolean): ExternalActionOperationReceipt {
  const status: ExternalActionState =
    row.action === 'confirm' || row.action === 'resolve_not_effective'
      ? 'approved'
      : row.action === 'reject'
        ? 'rejected'
        : 'superseded';
  return {
    approval_id: row.target_approval_id,
    action: row.action,
    status,
    successor_approval_id: row.successor_approval_id,
    duplicate,
  };
}
function sameEditableTarget(original: ExternalAction, replacement: ExternalAction): boolean {
  if (original.kind === 'email_send' && replacement.kind === 'email_send')
    return original.sender === replacement.sender;
  if (original.kind === 'feishu_calendar_upsert' && replacement.kind === 'feishu_calendar_upsert')
    return (
      original.mode === replacement.mode &&
      original.calendar_id === replacement.calendar_id &&
      original.event_id === replacement.event_id &&
      original.base_version === replacement.base_version &&
      digest('time', original.start, original.end) ===
        digest('time', replacement.start, replacement.end) &&
      original.invitation_effect === replacement.invitation_effect
    );
  if (original.kind === 'feishu_doc_write' && replacement.kind === 'feishu_doc_write')
    return (
      original.document_id === replacement.document_id &&
      original.position === replacement.position &&
      original.base_version === replacement.base_version &&
      original.before === replacement.before &&
      original.visibility_effect === replacement.visibility_effect
    );
  return false;
}

type Operation =
  | { action: 'confirm' | 'reject'; body: ExternalActionDecisionBody }
  | { action: 'revise'; body: ExternalActionRevisionBody }
  | { action: 'resolve_not_effective'; body: ExternalActionReconciliationBody };
export async function decideExternalAction(
  deps: ExternalActionDeps,
  viewer: ExternalActionViewer,
  id: string,
  operation: Operation,
): Promise<ExternalActionOperationReceipt> {
  const ownerId = viewer.ownerId.toLowerCase();
  id = id.toLowerCase();
  const normalizedViewer = { ownerId, sessionId: viewer.sessionId };
  const action = operation.action;
  const body =
    operation.action === 'resolve_not_effective'
      ? {
          ...operation.body,
          idempotency_key: operation.body.idempotency_key.toLowerCase(),
          permit_id: operation.body.permit_id.toLowerCase(),
        }
      : {
          ...operation.body,
          idempotency_key: operation.body.idempotency_key.toLowerCase(),
        };
  // Reject and reconciliation do not confer permission or disclose revoked contents.
  // A replay returns only its previously accepted decision receipt.
  const needsAuthority = action === 'confirm' || action === 'revise';
  const requestHash = digest('external-action-decision/v1', ownerId, id, action, body);
  const lookupReplay = async (client: PoolClient) => {
    const {
      rows: [prior],
    } = await client.query<DecisionRow>(
      'SELECT * FROM external_action_decisions WHERE owner_id=$1 AND idempotency_key=$2',
      [ownerId, body.idempotency_key],
    );
    if (!prior) return null;
    if (
      prior.request_hash !== requestHash ||
      prior.action !== action ||
      prior.target_approval_id !== id
    )
      throw stateConflict('Idempotency key was already used.');
    return receipt(prior, true);
  };
  const replay = await viewerTransaction(deps, normalizedViewer, lookupReplay);
  if (replay) return replay;
  const online = needsAuthority
    ? await prepareViewerDisclosure(
        deps,
        normalizedViewer,
        id,
        action,
        operation.action === 'revise' ? operation.body.replacement : undefined,
      )
    : false;
  const result = await viewerTransaction(deps, normalizedViewer, async (client) => {
    const duplicate = await lookupReplay(client);
    if (duplicate) return duplicate;
    const before = await loadApproval(client, ownerId, id);
    if (!before) throw notFound();
    const local = await lockAuthority(client, deps.config, before, 'execution');
    const replacementLocal =
      operation.action !== 'revise' ||
      (sameEditableTarget(before.frozen_action, operation.body.replacement) &&
        (await lockAuthority(
          client,
          deps.config,
          { ...before, frozen_action: operation.body.replacement },
          'execution',
        )));
    // Reconciliation is read-only on approval state, serialized against Worker
    // effect updates by owner lock; it does not need a Worker-only column privilege.
    const row =
      action === 'resolve_not_effective'
        ? before
        : (await lockCandidates(client, ownerId, before.action_correlation_key)).find(
            (r) => r.id === id,
          )!;
    // Re-check session expiry after waiting on business locks. This acquires no
    // new lock, so the identity-first lock order stays intact.
    if (!(await readViewerAccess(client, ownerId, normalizedViewer.sessionId, null, 'session')))
      throw unauthorized();
    let successor: string | null = null;
    let basis: Record<string, unknown> | null = null;
    let state: ExternalActionState = row.state;
    if (operation.action === 'resolve_not_effective') {
      const command = body as ExternalActionReconciliationBody;
      if (
        row.effect_state !== 'unknown' ||
        !row.dispatch_ended_at ||
        row.upstream_receipt_id !== null ||
        row.permit_id !== command.permit_id ||
        row.action_correlation_key !== command.action_correlation_key
      )
        throw stateConflict('External effect still requires verification.');
      const { rowCount } = await client.query(
        "SELECT 1 FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2 AND action='resolve_not_effective'",
        [ownerId, id],
      );
      if (rowCount) throw stateConflict('Already reconciled.');
      basis = {
        permit_id: command.permit_id,
        action_correlation_key: command.action_correlation_key,
        basis: command.basis,
      };
    } else {
      if (row.state === 'expired') return null;
      if (row.state !== 'pending') throw stateConflict('Approval is no longer pending.');
      const now = await databaseNow(client);
      if (!(row.expires_at > now)) {
        await client.query(
          "UPDATE external_action_approvals SET state='expired' WHERE owner_id=$1 AND id=$2",
          [ownerId, id],
        );
        return null; // Commit the expiry before returning HTTP 410.
      }
      assertFrozenPresentation(row);
      if (operation.body.presentation_hash !== row.presentation_hash) throw presentationMismatch();
      if (operation.action === 'revise') {
        if (operation.body.presentation_version !== row.presentation_version)
          throw presentationMismatch();
      } else if (operation.body.seen_content !== row.seen_content) throw presentationMismatch();
      if (needsAuthority) {
        if (!local || !online || !replacementLocal || (await correlationBlocker(client, row)))
          throw stateConflict('External action is no longer eligible.');
        if (action === 'confirm') await requireBackgroundRunning(client, ownerId);
      }
      if (operation.action === 'revise') {
        const replacement = operation.body.replacement;
        if (!sameEditableTarget(row.frozen_action, replacement))
          throw stateConflict('Edit must preserve the original target.');
        successor = randomUUID();
        const frozen = { ...row, id: successor, replaces_approval_id: row.id, created_at: now };
        const updated = { ...frozen, ...freezePresentation(frozen, replacement) };
        await insertApproval(client, updated);
        state = 'superseded';
      } else state = action === 'confirm' ? 'approved' : 'rejected';
      await client.query(
        'UPDATE external_action_approvals SET state=$3 WHERE owner_id=$1 AND id=$2',
        [ownerId, id, state],
      );
    }
    const {
      rows: [accepted],
    } = await client.query<DecisionRow>(
      `INSERT INTO external_action_decisions(owner_id,idempotency_key,target_approval_id,action,request_hash,successor_approval_id,reconciliation_basis) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [ownerId, body.idempotency_key, id, action, requestHash, successor, basis],
    );
    await recordSecurityAuditEvent(client, {
      ownerId,
      actorId: ownerId,
      eventType: 'external_action.approval',
      outcome: 'succeeded',
      resourceType: 'external_action_approval',
      resourceId: id,
      metadata: { action },
    });
    return receipt(accepted!, false);
  });
  if (!result) throw approvalExpired();
  return result;
}
