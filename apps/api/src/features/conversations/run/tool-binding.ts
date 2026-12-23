import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';
import { assertWritableHistory } from '../../../db/legacy-history.js';
import { forbidden } from '../../../platform/errors.js';
import { isActiveOwner } from '../../identity/public.js';
import { workspaceGrantSchema, type WorkspaceGrant } from '@along/contracts';
import { assertCurrentWorkspaceGrant, WorkspaceDeniedError } from '../../workspaces/public.js';
import { hasRejectedDocumentApproval } from '../../approvals/public.js';
import type { RunAuthority } from '../contracts.js';
import { latestAttemptId, lockRun } from './repository.js';
import { isActiveExecutionProfile, isServerOwnedLifecycle } from './execution-profile.js';

export interface ToolRunBinding {
  ownerId: string;
  conversationId: string;
  runId: string;
  attemptId: string;
  ownership?: RunAuthority;
}

type ToolScope = {
  allowlist?: readonly string[];
  workspaceGrant?: WorkspaceGrant | null;
  workspaceGrants?: WorkspaceGrant[];
  authorizationRevision?: 'delegation/1';
  feishuDocx?: unknown;
};

async function validateFrozenWorkspace(
  client: PoolClient,
  ownerId: string,
  frozenContext: {
    workspaceGrants?: unknown;
    authorization_revision?: unknown;
  } | null,
  binding: ToolScope,
  acceptRevokedFact = false,
): Promise<boolean> {
  if (
    'allowlist' in binding &&
    binding.authorizationRevision !== frozenContext?.authorization_revision
  )
    throw forbidden('authorization revision differs from frozen Run');
  const grants =
    frozenContext?.workspaceGrants == null
      ? []
      : workspaceGrantSchema.array().parse(frozenContext.workspaceGrants);
  if ('allowlist' in binding || 'workspaceGrants' in binding) {
    const supplied = workspaceGrantSchema.array().parse(binding.workspaceGrants ?? []);
    if (JSON.stringify(supplied) !== JSON.stringify(grants))
      throw forbidden('workspace scope differs from frozen Run grants');
  }
  const selected =
    binding.workspaceGrant == null ? null : workspaceGrantSchema.parse(binding.workspaceGrant);
  if (selected && !grants.some((grant) => JSON.stringify(grant) === JSON.stringify(selected)))
    throw forbidden('workspace grant is not a frozen Run member');
  try {
    if (selected) await assertCurrentWorkspaceGrant(client, ownerId, selected);
  } catch (error) {
    if (acceptRevokedFact && error instanceof WorkspaceDeniedError) return false;
    throw error;
  }
  return true;
}

export async function assertToolRunBinding(
  client: PoolClient,
  binding: Pick<ToolRunBinding, 'ownerId' | 'conversationId' | 'runId'> & ToolScope,
): Promise<void> {
  const row = (
    await client.query<{
      execution: string;
      tools_allowlist: string[];
      frozen_context: {
        workspaceGrants?: unknown;
        authorization_revision?: unknown;
        feishuDocx?: unknown;
      } | null;
    }>(
      `SELECT r.execution,r.tools_allowlist,r.frozen_context FROM agent_runs r
      JOIN conversations c ON c.id=r.conversation_id
      WHERE r.id=$1 AND r.owner_id=$2 AND c.owner_id=$2 AND r.conversation_id=$3`,
      [binding.runId, binding.ownerId, binding.conversationId],
    )
  ).rows[0];
  if (!row) throw forbidden('invalid tool conversation/Run binding');
  if (!(await isActiveOwner(client, binding.ownerId))) throw forbidden('Run authorization revoked');
  if (
    row.execution === 'harness' &&
    binding.allowlist?.some((tool) => !row.tools_allowlist.includes(tool))
  )
    throw forbidden('tool scope exceeds frozen Run grant');
  if (
    'feishuDocx' in binding &&
    !isDeepStrictEqual(binding.feishuDocx, row.frozen_context?.feishuDocx)
  )
    throw forbidden('Feishu scope differs from frozen Run grant');
  if ('allowlist' in binding || 'workspaceGrant' in binding || 'workspaceGrants' in binding)
    await validateFrozenWorkspace(client, binding.ownerId, row.frozen_context, binding);
}

// Internal interruption accounting only: immutable ownership/profile binding,
// not current execution eligibility or authorization to disclose content.
export async function assertToolRunInterruptionBinding(
  client: PoolClient,
  binding: Pick<ToolRunBinding, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<void> {
  const result = await client.query(
    `SELECT 1 FROM agent_runs r JOIN conversations c ON c.id=r.conversation_id
     LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
     WHERE r.id=$1 AND r.owner_id=$2 AND c.owner_id=$2 AND r.conversation_id=$3
       AND h.bot_id IS NULL
       AND r.execution='harness'
       AND r.frozen_context->>'authorization_revision'='delegation/1'`,
    [binding.runId, binding.ownerId, binding.conversationId],
  );
  if (!result.rows[0]) throw forbidden('invalid terminal accounting conversation/Run binding');
}

// Match terminal writers: attempt before Run. Never acquire either after an
// invocation lock. Holding both through the business transaction serializes
// execution with cancellation; a historical read never grants execution.
async function lockToolBinding(
  client: PoolClient,
  binding: ToolRunBinding & ToolScope,
  acceptRevokedFact: boolean,
): Promise<{ canExecute: boolean }> {
  const attempt = await client.query<{ status: string; attempt_no: number }>(
    `SELECT status, attempt_no FROM run_attempts
     WHERE id = $1 AND owner_id = $2 AND run_id = $3 FOR UPDATE`,
    [binding.attemptId, binding.ownerId, binding.runId],
  );
  const row = attempt.rows[0];
  if (!row) throw forbidden('invalid tool Run/attempt binding');
  const run = await client.query<{
    read_only: boolean;
    status: string;
    execution: string;
    tools_allowlist: string[];
    frozen_context: {
      workspaceGrants?: unknown;
      authorization_revision?: unknown;
      feishuDocx?: unknown;
      execution_lifecycle?: string;
    } | null;
  }>(
    `SELECT r.status,r.execution,r.tools_allowlist,r.frozen_context,h.bot_id IS NOT NULL AS read_only
     FROM agent_runs r JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
     LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
     WHERE r.id = $1 AND r.owner_id = $2 AND r.conversation_id = $3
     FOR UPDATE OF r`,
    [binding.runId, binding.ownerId, binding.conversationId],
  );
  if (!run.rows[0]) throw forbidden('invalid tool conversation/Run binding');
  assertWritableHistory(run.rows[0].read_only);
  const latest = await client.query<{ attempt_no: number }>(
    'SELECT max(attempt_no) AS attempt_no FROM run_attempts WHERE run_id = $1',
    [binding.runId],
  );
  let canExecute =
    run.rows[0].status === 'running' &&
    row.status === 'running' &&
    row.attempt_no === latest.rows[0]?.attempt_no;
  if (isServerOwnedLifecycle(run.rows[0].frozen_context?.execution_lifecycle)) {
    if (acceptRevokedFact) canExecute = false;
    else {
      if (!binding.ownership) throw forbidden('Run ownership required');
      await binding.ownership.assert(client, binding.runId, binding.attemptId);
    }
  }
  canExecute = canExecute && (await isActiveOwner(client, binding.ownerId));
  if (run.rows[0].execution === 'harness') {
    if (binding.allowlist?.some((tool) => !run.rows[0]!.tools_allowlist.includes(tool))) {
      if (!acceptRevokedFact) throw forbidden('tool scope exceeds frozen Run grant');
      canExecute = false;
    }
  }
  if (
    'feishuDocx' in binding &&
    !isDeepStrictEqual(binding.feishuDocx, run.rows[0].frozen_context?.feishuDocx)
  )
    throw forbidden('Feishu scope differs from frozen Run grant');
  const workspaceAuthorized = await validateFrozenWorkspace(
    client,
    binding.ownerId,
    run.rows[0]!.frozen_context,
    binding,
    acceptRevokedFact,
  );
  canExecute = canExecute && workspaceAuthorized;
  if (canExecute && binding.authorizationRevision === 'delegation/1')
    canExecute = !(await hasRejectedDocumentApproval(client, binding));
  return { canExecute };
}

export function lockToolRunBinding(
  client: PoolClient,
  binding: ToolRunBinding & ToolScope,
): Promise<{ canExecute: boolean }> {
  return lockToolBinding(client, binding, false);
}

// Only final acceptance of already dispatched, invocation-bound external
// evidence uses this boundary. A false execution qualification must not erase
// a late real effect; it still prevents disclosure or any subsequent dispatch.
export function lockToolEffectAcceptanceBinding(
  client: PoolClient,
  binding: ToolRunBinding & ToolScope,
): Promise<{ canExecute: boolean }> {
  return lockToolBinding(client, binding, true);
}

// Read-only projection for standalone document approval views: allows active
// compact-memory/1 delegation/1 Runs (including early approvals while still
// running) and excludes retired historical profiles or read-only history.
export async function canConfirmDocumentApprovalRun(
  client: PoolClient,
  binding: Pick<ToolRunBinding, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<boolean> {
  const row = (
    await client.query<{
      execution: string;
      frozen_context: { authorization_revision?: unknown; execution_profile?: unknown } | null;
      read_only: boolean;
    }>(
      `SELECT r.execution, r.frozen_context, h.bot_id IS NOT NULL AS read_only
         FROM agent_runs r
         JOIN conversations c ON c.id = r.conversation_id AND c.owner_id = r.owner_id
         LEFT JOIN legacy_history_bots h ON h.owner_id = c.owner_id AND h.bot_id = c.bot_id
        WHERE r.id = $1 AND r.owner_id = $2 AND r.conversation_id = $3`,
      [binding.runId, binding.ownerId, binding.conversationId],
    )
  ).rows[0];
  return Boolean(
    row &&
    !row.read_only &&
    row.execution === 'harness' &&
    row.frozen_context?.authorization_revision === 'delegation/1' &&
    isActiveExecutionProfile(row.frozen_context?.execution_profile),
  );
}

// Public authorization boundary for approval buttons: all locks are acquired
// before approvals takes its own proposal/approval locks.
export async function lockDocumentApprovalRun(
  client: PoolClient,
  binding: Pick<ToolRunBinding, 'ownerId' | 'conversationId' | 'runId'> & {
    workspaceGrant?: WorkspaceGrant;
  },
): Promise<{ canAuthorize: boolean; canConfirm: boolean; readOnly: boolean }> {
  const attemptId = await latestAttemptId(client, binding.ownerId, binding.runId);
  const { run, readOnly } = await lockRun(
    client,
    { ...binding, attemptId },
    false,
    false,
    'read-or-replay',
  );
  const canAuthorize =
    !readOnly &&
    run.execution === 'harness' &&
    (run.status === 'running' || run.status === 'suspended_approval') &&
    (await isActiveOwner(client, binding.ownerId));
  // Retired historical profiles cannot be resumed after confirmation, so forbid
  // newly confirming their pending approvals while preserving explicit rejection
  // and idempotent replay of prior decisions.
  const canConfirm =
    canAuthorize &&
    run.frozen_context?.authorization_revision === 'delegation/1' &&
    isActiveExecutionProfile(run.frozen_context?.execution_profile);
  if (canAuthorize)
    await validateFrozenWorkspace(client, binding.ownerId, run.frozen_context, binding);
  return { canAuthorize, canConfirm, readOnly };
}
