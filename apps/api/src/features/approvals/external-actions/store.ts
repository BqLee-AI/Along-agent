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
