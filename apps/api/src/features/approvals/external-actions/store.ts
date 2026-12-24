import type { Pool, PoolClient } from 'pg';
import type {
  ExternalAction,
  ExternalActionEffectState,
  ExternalActionKind,
  ExternalActionState,
} from '@along/contracts';

export type SourceIdentity =
  | { kind: 'conversation'; invocation_id: string }
  | { kind: 'standing'; run_id: string; ordinal: number };

export interface CreateExternalActionInput {
  source: SourceIdentity;
  target_connection_id: string;
  target_grant_revision: string;
  action: ExternalAction;
  expires_at: Date;
  // Opaque to approvals: only trusted host source authority may interpret this claim.
  source_claim: unknown;
}
export interface VerifiedProposalIdentity {
  delegation_id: string;
  source_evidence: Record<string, unknown>;
  /** Stable natural business identity, independent of Run/invocation, request text and grant revision. */
  correlation_basis: { namespace: string; identity: string };
}

const NO_INVITATION_EFFECTS = new Set([
  'none',
  'no_invitation',
  'no-invitation',
  '无邀请',
  '不邀请他人',
]);

/** B6 hard rule enforced before proposal creation (not only inside write adapters). */
export function isCalendarActionSupportedForProposal(action: ExternalAction): boolean {
  if (action.kind !== 'feishu_calendar_upsert') return true;
  if (action.mode !== 'create') return false;
  if (action.participants.length > 0) return false;
  return NO_INVITATION_EFFECTS.has(action.invitation_effect.trim().toLowerCase());
}

/**
 * Lock all candidate approval rows across a set of correlation keys in a single
 * ascending-id FOR UPDATE pass so multi-action standing acceptance never interleaves
 * authority locks with approval row locks.
 */
export async function lockCandidatesBatch(
  client: PoolClient,
  ownerId: string,
  keys: readonly string[],
): Promise<ExternalActionRow[]> {
  if (!keys.length) return [];
  const { rows } = await client.query<ExternalActionRow>(
    'SELECT * FROM external_action_approvals WHERE owner_id=$1 AND action_correlation_key = ANY($2::text[]) ORDER BY id FOR UPDATE',
    [ownerId, [...new Set(keys)]],
  );
  return rows;
}

/**
 * Recover the immutable anchor correlation baseline for a Feishu document write.
 * Includes active pending/approved(not_started)/dispatching/unresolved-unknown and
 * contradictory_upstream_receipt rows so rev 10 & rev 11 never split into two keys
 * before the first permit is claimed.
 * Never mutates or weakens `delegation_rejected` or permanent `blocked_by_approval_id`.
 */
export async function recoverDocumentCorrelationBaseline(
  client: PoolClient,
  ownerId: string,
  documentId: string,
): Promise<
  | { kind: 'none' }
  | {
      kind: 'anchor';
      action_correlation_key: string;
      correlation_basis: { namespace: string; identity: string };
    }
  | { kind: 'ambiguous'; approval_id: string; action_correlation_key: string; reason: string }
> {
  const { rows } = await client.query<{
    id: string;
    action_correlation_key: string;
    correlation_basis: { namespace: string; identity: string };
    state: ExternalActionState;
    effect_state: ExternalActionEffectState;
    resolved_not_effective: boolean;
  }>(
    `SELECT a.id,
            a.action_correlation_key,
            a.correlation_basis,
            a.state,
            a.effect_state,
            EXISTS (
              SELECT 1 FROM external_action_decisions d
              WHERE d.owner_id = a.owner_id AND d.target_approval_id = a.id
                AND d.action = 'resolve_not_effective'
            ) AS resolved_not_effective
     FROM external_action_approvals a
     WHERE a.owner_id = $1
       AND a.action_kind = 'feishu_doc_write'
       AND a.frozen_action->>'document_id' = $2
       AND (
         (a.state = 'pending' AND a.expires_at > clock_timestamp())
         OR (a.state = 'approved' AND a.effect_state = 'not_started')
         OR a.effect_state = 'dispatching'
         OR (a.effect_state = 'unknown' AND NOT EXISTS (
               SELECT 1 FROM external_action_decisions d
               WHERE d.owner_id = a.owner_id AND d.target_approval_id = a.id
                 AND d.action = 'resolve_not_effective'
             ))
         OR (a.effect_state = 'executed' AND EXISTS (
               SELECT 1 FROM external_action_decisions d
               WHERE d.owner_id = a.owner_id AND d.target_approval_id = a.id
                 AND d.action = 'resolve_not_effective'
             ))
       )
     ORDER BY
       CASE
         WHEN a.effect_state = 'executed' THEN 0
         WHEN a.effect_state = 'dispatching' THEN 1
         WHEN a.effect_state = 'unknown' THEN 2
         ELSE 3
       END,
       a.created_at ASC,
       a.id ASC`,
    [ownerId, documentId],
  );
  if (rows.length === 0) return { kind: 'none' };
  const distinctKeys = new Set(rows.map((r) => r.action_correlation_key));
  if (distinctKeys.size > 1) {
    const first = rows[0]!;
    const reason =
      first.effect_state === 'executed' && first.resolved_not_effective
        ? 'contradictory_upstream_receipt'
        : first.effect_state === 'dispatching'
          ? 'related_dispatch_permitted'
          : 'related_effect_unknown';
    return {
      kind: 'ambiguous',
      approval_id: first.id,
      action_correlation_key: first.action_correlation_key,
      reason,
    };
  }
  const anchor = rows[0]!;
  return {
    kind: 'anchor',
    action_correlation_key: anchor.action_correlation_key,
    correlation_basis: anchor.correlation_basis,
  };
}
export interface ExternalActionRow {
  id: string;
  owner_id: string;
  source_kind: 'conversation' | 'standing';
  source_invocation_id: string | null;
  standing_run_id: string | null;
  source_action_ordinal: number | null;
  delegation_id: string;
  source_evidence: Record<string, unknown>;
  correlation_basis: Record<string, unknown>;
  action_correlation_key: string;
  target_connection_id: string;
  target_purpose: 'email_send' | 'calendar_write' | 'document_write';
  target_grant_revision: string;
  action_kind: ExternalActionKind;
  frozen_action: ExternalAction;
  presentation_version: string;
  presentation_hash: string;
  seen_content: string;
  replaces_approval_id: string | null;
  created_at: Date;
  expires_at: Date;
  state: ExternalActionState;
  effect_state: ExternalActionEffectState;
  permit_id: string | null;
  permitted_at: Date | null;
  executor_instance_id: string | null;
  executor_process_identity: Record<string, unknown> | null;
  dispatch_ended_at: Date | null;
  dispatch_end_reason: 'transport_drained' | 'never_started' | 'process_exit_verified' | null;
  dispatch_end_evidence: Record<string, unknown> | null;
  upstream_receipt_id: string | null;
  upstream_receipt: Record<string, unknown> | null;
  effect_updated_at: Date | null;
  blocked_by_approval_id: string | null;
  blocked_reason: string | null;
}
// Execution authority must include current eligibility to use/disclose the
// original source. Adapters may require additional write-specific checks but
// cannot let execution succeed when the original disclosure grant is revoked.
export type AuthorityPurpose = 'execution' | 'disclosure';
export interface SourceAuthority {
  verifyCreation(
    client: PoolClient,
    ownerId: string,
    input: CreateExternalActionInput,
  ): Promise<VerifiedProposalIdentity>;
  lockLocal(
    client: PoolClient,
    row: ExternalActionRow,
    purpose: AuthorityPurpose,
  ): Promise<boolean>;
  verifyOnline(row: ExternalActionRow, purpose: AuthorityPurpose): Promise<void>;
}
export interface TargetWriteAuthority {
  lockLocal(
    client: PoolClient,
    row: ExternalActionRow,
    purpose: AuthorityPurpose,
  ): Promise<boolean>;
  verifyOnline(row: ExternalActionRow, purpose: AuthorityPurpose): Promise<void>;
}
export interface BoundUpstreamReceipt {
  permit_id: string;
  target_connection_id: string;
  target_grant_revision: string;
  action_kind: ExternalActionKind;
  presentation_hash: string;
  upstream_receipt_id: string;
  evidence: Record<string, unknown>;
}
export type ExternalActionOutcome =
  | { kind: 'executed'; receipt: BoundUpstreamReceipt }
  | { kind: 'failed' }
  | { kind: 'unknown' };
export interface ExternalActionExecutor {
  prepare(row: ExternalActionRow): Promise<unknown>;
  // The two promises are deliberately independent: result timeout is not socket closure.
  executeOnce(
    row: ExternalActionRow,
    prepared: unknown,
  ): {
    outcome: Promise<ExternalActionOutcome>;
    ended: Promise<Record<string, unknown>>;
  };
  verifyReceipt(row: ExternalActionRow, receipt: BoundUpstreamReceipt): boolean;
}
export interface ExternalActionCapability {
  authority: TargetWriteAuthority;
  executor: ExternalActionExecutor;
}
export interface ExternalActionConfig {
  source?: SourceAuthority;
  targets?: Partial<Record<ExternalActionKind, ExternalActionCapability>>;
}
export interface ExternalActionDeps {
  pool: Pool;
  config: ExternalActionConfig;
}

export async function loadApproval(
  client: PoolClient,
  ownerId: string,
  id: string,
  forUpdate = false,
) {
  const { rows } = await client.query<ExternalActionRow>(
    `SELECT * FROM external_action_approvals WHERE owner_id=$1 AND id=$2${forUpdate ? ' FOR UPDATE' : ''}`,
    [ownerId, id],
  );
  return rows[0] ?? null;
}
export async function lockCandidates(client: PoolClient, ownerId: string, key: string) {
  const { rows } = await client.query<ExternalActionRow>(
    'SELECT * FROM external_action_approvals WHERE owner_id=$1 AND action_correlation_key=$2 ORDER BY id FOR UPDATE',
    [ownerId, key],
  );
  return rows;
}

// Caller holds owner lock. Connector source implementations lock deduplicated source
// resources in fixed order before the independent write grant. No Runtime row lock
// is allowed here: Runtime creation may already hold attempt/Run/invocation before owner.
export async function lockAuthority(
  client: PoolClient,
  config: ExternalActionConfig,
  row: ExternalActionRow,
  purpose: AuthorityPurpose,
): Promise<boolean> {
  const target = config.targets?.[row.action_kind];
  if (!config.source || !target) return false;
  const source = await config.source.lockLocal(client, row, purpose);
  const write = await target.authority.lockLocal(client, row, purpose);
  return source && write;
}

/**
 * Lock deduplicated source authorities first, then deduplicated target write authorities,
 * in deterministic order so a batch creation transaction never interleaves authority locks
 * with approval row locks.
 */
export async function lockAuthoritiesBatch(
  client: PoolClient,
  config: ExternalActionConfig,
  rows: readonly ExternalActionRow[],
  purpose: AuthorityPurpose,
): Promise<boolean[]> {
  if (!config.source) return rows.map(() => false);
  const indices = rows.map((row, index) => ({
    index,
    row,
    sourceOrder: JSON.stringify([row.source_kind, row.source_evidence]),
    targetOrder: JSON.stringify([
      row.action_kind,
      row.target_connection_id,
      row.target_grant_revision,
    ]),
  }));
  const sourceOk = new Array<boolean>(rows.length).fill(false);
  const sortedSources = [...indices].sort((a, b) => a.sourceOrder.localeCompare(b.sourceOrder));
  for (const item of sortedSources) {
    sourceOk[item.index] = await config.source.lockLocal(client, item.row, purpose);
  }
  const writeOk = new Array<boolean>(rows.length).fill(false);
  const sortedTargets = [...indices].sort((a, b) => a.targetOrder.localeCompare(b.targetOrder));
  for (const item of sortedTargets) {
    const target = config.targets?.[item.row.action_kind];
    writeOk[item.index] = target
      ? await target.authority.lockLocal(client, item.row, purpose)
      : false;
  }
  return rows.map((_, i) => Boolean(sourceOk[i] && writeOk[i]));
}

// This also catches rejection of a sibling after it was queued. Resolution only
// removes its own unknown barrier; it never clears an existing permanent blocker.
export async function correlationBlocker(client: PoolClient, row: ExternalActionRow) {
  if (row.blocked_by_approval_id !== null)
    return { approval_id: row.blocked_by_approval_id, reason: row.blocked_reason! };
  // Returning the original approval reference (not a new proposal) lets a trusted
  // caller record why this natural business action requires review across Runs.
  const { rows } = await client.query<{ approval_id: string; reason: string }>(
    `SELECT approval_id,reason FROM (
       SELECT a.id AS approval_id, CASE
         WHEN a.effect_state='executed' AND EXISTS (
           SELECT 1 FROM external_action_decisions d WHERE d.owner_id=a.owner_id
           AND d.target_approval_id=a.id AND d.action='resolve_not_effective')
           THEN 'contradictory_upstream_receipt'
         WHEN a.id<>$4 AND a.effect_state='dispatching' THEN 'related_dispatch_permitted'
         WHEN a.id<>$4 AND a.effect_state='unknown' AND NOT EXISTS (
           SELECT 1 FROM external_action_decisions d WHERE d.owner_id=a.owner_id
           AND d.target_approval_id=a.id AND d.action='resolve_not_effective')
           THEN 'related_effect_unknown'
         WHEN a.state='rejected' AND a.delegation_id=$3 THEN 'delegation_rejected'
       END AS reason
       FROM external_action_approvals a
       WHERE a.owner_id=$1 AND a.action_correlation_key=$2
     ) candidates WHERE reason IS NOT NULL
     ORDER BY CASE WHEN reason='delegation_rejected' THEN 1 ELSE 0 END,approval_id LIMIT 1`,
    [row.owner_id, row.action_correlation_key, row.delegation_id, row.id],
  );
  return rows[0] ?? null;
}

export async function verifyOnline(
  config: ExternalActionConfig,
  row: ExternalActionRow,
  purpose: AuthorityPurpose,
) {
  const target = config.targets?.[row.action_kind];
  if (!config.source || !target) return false;
  try {
    await config.source.verifyOnline(row, purpose);
    await target.authority.verifyOnline(row, purpose);
    return true;
  } catch {
    // An unavailable check is not authority; never expose upstream error text.
    return false;
  }
}
