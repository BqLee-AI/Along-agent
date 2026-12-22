import { httpStatusForError } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { lockToolRunBinding as lockConversationToolBinding } from '../../../features/conversations/public.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';
import { permitsNewInvocation } from '../run-policy.js';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';
import { withRunTransaction } from '../../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolOutcome, ToolResult } from '../contracts.js';
import { parseResult } from '../result-schema.js';
import { accept, denyInvocation, gate } from './accept.js';
import { readAcceptedInvocationResult } from './accepted-result.js';
import {
  audit,
  canonicalJson,
  denied,
  executionContext,
  failed,
  liveBotAllows,
  loadInvocation,
  permissionDenied,
  ToolExecutionError,
  unknown,
  workspaceAuthorized,
} from './binding.js';

export async function executeLocalInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  execute: (client: PoolClient, frozenContext: ToolContext) => Promise<ToolResult>,
  validateBeforeReplay?: (client: PoolClient, accepted: ToolResult) => Promise<boolean>,
): Promise<ToolOutcome> {
  return withRunTransaction(pool, ctx.ownership, async (client) => {
    const locked = await loadInvocation(client, ctx, input);
    const { row } = locked;
    const gated = await gate(client, ctx, locked, input, validateBeforeReplay);
    if (gated) return gated;
    if (row.execution_kind === 'non_transactional' || row.state !== 'reserved')
      throw stateConflict('invocation requires non-transactional coordinator');
    const frozenContext = await executionContext(client, ctx, row);
    await client.query('SAVEPOINT tool_business');
    let result: ToolResult;
    try {
      result = await execute(client, frozenContext);
    } catch (error) {
      if (!(error instanceof ToolExecutionError)) throw error;
      result = failed;
    }
    if (result.status === 'failed') {
      await client.query('ROLLBACK TO SAVEPOINT tool_business');
      result = failed;
    }
    await client.query('RELEASE SAVEPOINT tool_business');
    const accepted = await accept(
      client,
      ctx,
      row,
      result,
      result.status === 'failed' ? 'failed' : 'accepted',
    );
    return { ...accepted, invocationId: row.invocation_id, replayed: false };
  });
}

// External reads hold no attempt, Run or invocation locks while waiting for IO.
// Concurrent reads may observe different versions; only the first acceptance is
// authoritative, and later readers return that immutable snapshot.
export async function executeReadOnlyInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  execute: (frozenContext: ToolContext) => Promise<ToolResult>,
  validateBeforeAccept?: (client: PoolClient, observed: ToolResult) => Promise<void | ToolResult>,
  validateBeforeReplay?: (client: PoolClient, accepted: ToolResult) => Promise<boolean>,
  prepareRead?: (client: PoolClient) => Promise<'unknown' | void>,
): Promise<ToolOutcome> {
  const qualified = await withRunTransaction(pool, ctx.ownership, async (client) => {
    const locked = await loadInvocation(client, ctx, input);
    const { row } = locked;
    const gated = await gate(
      client,
      ctx,
      locked,
      input,
      validateBeforeReplay,
      prepareRead ? 'audit' : 'complete-reservation',
    );
    if (gated) return { outcome: gated, frozen: null };
    if (row.execution_kind !== 'read_only' || row.state !== 'reserved')
      throw stateConflict('invocation is not a reserved read');
    const frozen = await executionContext(client, ctx, row);
    // Reads with a durable dispatch permit must acquire it in the same
    // transaction that checks for a completed receipt.
    if ((await prepareRead?.(client)) === 'unknown') {
      await audit(client, ctx, row, 'unknown', unknown);
      return {
        outcome: { ...unknown, invocationId: row.invocation_id, replayed: true },
        frozen: null,
      };
    }
    return { outcome: null, frozen };
  });
  if (qualified.outcome) return qualified.outcome;
  let observed: ToolResult;
  try {
    ctx.signal?.throwIfAborted();
    observed = await execute(qualified.frozen!);
  } catch (error) {
    if (!(error instanceof ToolExecutionError) && !ctx.signal?.aborted) throw error;
    observed = failed;
  }
  return withRunTransaction(pool, ctx.ownership, async (client) => {
    const locked = await loadInvocation(client, ctx, input);
    const { row } = locked;
    // A late replay must not disclose a peer's result. Only reserved batch
    // denials need the gate to distinguish a permission stop from cancellation.
    if (
      !locked.canExecute &&
      !(locked.permissionStopped && row.state === 'reserved' && row.frozen_context.parallelBatch)
    )
      return denyInvocation(client, ctx, row);
    const gated = await gate(client, ctx, locked, input, validateBeforeReplay);
    if (gated) return gated;
    await executionContext(client, ctx, row);
    const replacement = await validateBeforeAccept?.(client, observed);
    const accepted = await accept(client, ctx, row, replacement ?? observed, 'accepted');
    return { ...accepted, invocationId: row.invocation_id, replayed: false };
  }).catch((error: unknown) => {
    if (error instanceof ApplicationError && httpStatusForError(error.code) === 403)
      return { ...denied, invocationId: input.invocationId, replayed: false };
    throw error;
  });
}

export interface EffectBinding {
  invocationId: string;
  argsHash: string;
}

export interface EffectEvidence extends EffectBinding {
  evidenceRef: string;
  result: ToolResult;
  fileIdentity?: string;
}

export interface NotAppliedEvidence extends EffectBinding {
  evidenceRef: string;
  notApplied: true;
}

export interface NonTransactionalCapabilities {
  validateDispatch?: (
    client: PoolClient,
    context: ToolContext,
    binding: EffectBinding,
  ) => Promise<void>;
  execute: (binding: EffectBinding) => Promise<EffectEvidence | NotAppliedEvidence>;
  reconcile?: (binding: EffectBinding) => Promise<EffectEvidence | NotAppliedEvidence | null>;
}

const effectEvidenceBase = z.object({
  invocationId: z.string().uuid(),
  argsHash: z.string().regex(/^[a-f0-9]{64}$/),
  evidenceRef: z.string().min(1).max(512),
});
const evidenceSchema = z.union([
  effectEvidenceBase
    .extend({ result: z.unknown(), fileIdentity: z.string().min(1).optional() })
    .strict(),
  effectEvidenceBase.extend({ notApplied: z.literal(true) }).strict(),
]);

// Only the stack receiving a successful reserved->unknown COMMIT may execute.
// Never retry a COMMIT, dispatch, or external action after an uncertain answer.
export async function executeNonTransactionalInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  capabilities: NonTransactionalCapabilities,
): Promise<ToolOutcome> {
  let permitPrepared = false;
  const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
    const locked = await loadInvocation(client, ctx, input);
    const { row } = locked;
    const gated = await gate(client, ctx, locked, input);
    if (gated) return { outcome: gated };
    if (row.execution_kind !== 'non_transactional')
      throw stateConflict('invocation is not non-transactional');
    const binding = { invocationId: row.invocation_id, argsHash: row.args_hash };
    if (row.state === 'unknown') {
      await audit(client, ctx, row, 'unknown', unknown);
      return { outcome: null, permission: false as const, binding };
    }
    const frozen = await executionContext(client, ctx, row);
    await capabilities.validateDispatch?.(client, frozen, binding);
    await client.query("UPDATE tool_invocations SET state = 'unknown' WHERE invocation_id = $1", [
      row.invocation_id,
    ]);
    await audit(client, ctx, row, 'dispatch', unknown);
    permitPrepared = true;
    return { outcome: null, permission: true as const, binding, row };
  }).catch((error: unknown) => {
    if (!permitPrepared) throw error;
    return { outcome: { ...unknown, invocationId: input.invocationId, replayed: false } };
  });
  if (dispatch.outcome) return dispatch.outcome;
  let observed: EffectEvidence | NotAppliedEvidence | null;
  if (dispatch.permission) {
    if (ctx.ownership) {
      await withRunTransaction(pool, ctx.ownership, async (client) => {
        const binding = await lockConversationToolBinding(client, ctx);
        // The once-only dispatch marker is already committed. Recheck the current
        // source restrictions before the actual effect, never retry on revocation.
        if (
          !binding.canExecute ||
          !(await permitsNewInvocation(client, ctx, input.toolId, input.invocationId)) ||
          !(await liveBotAllows(client, ctx, dispatch.row))
        )
          throw stateConflict('Run cannot dispatch tool execution');
      });
      ctx.signal?.throwIfAborted();
      ctx.ownership.signal.throwIfAborted();
    }
    try {
      observed = await capabilities.execute(dispatch.binding);
    } catch {
      observed = null;
    }
  } else if (capabilities.reconcile) {
    // Reconciliation capability is read-only, and cannot grant execution.
    observed = await capabilities.reconcile(dispatch.binding);
  } else observed = null;
  if (!observed)
    return { ...unknown, invocationId: input.invocationId, replayed: !dispatch.permission };
  const evidence = evidenceSchema.parse(observed);
  if (
    evidence.invocationId !== dispatch.binding.invocationId ||
    evidence.argsHash !== dispatch.binding.argsHash
  )
    throw stateConflict('effect evidence does not bind invocation/content');
  const result = 'notApplied' in evidence ? failed : parseResult(evidence.result);
  if (
    result.status === 'unknown' ||
    (result.status === 'ok' &&
      (result.result.kind === 'approval' ||
        result.result.kind === 'document_approval' ||
        result.result.kind === 'browser_approval'))
  )
    throw stateConflict('invalid external effect evidence');
  if (
    result.status === 'ok' &&
    (result.result.kind === 'applied' ||
      result.result.kind === 'conflict' ||
      result.result.kind === 'edit_applied' ||
      result.result.kind === 'edit_conflict' ||
      result.result.kind === 'create_applied' ||
      result.result.kind === 'create_conflict' ||
      result.result.kind === 'create_failed')
  ) {
    if (
      result.result.invocation_id !== dispatch.binding.invocationId ||
      result.result.args_hash !== dispatch.binding.argsHash
    )
      throw stateConflict('workspace effect payload does not bind invocation/content');
  }
  async function mayDiscloseEffect(client: PoolClient) {
    // A revoked projection must hide the reply without undoing an external fact.
    // Revalidate it before liveBotAllows takes the Bot lock.
    try {
      await assertAccountMemoryScopeForRun(client, ctx);
      return true;
    } catch (error) {
      if (
        error instanceof ApplicationError &&
        (error.errorCode === 'STATE_CONFLICT' || error.errorCode === 'FORBIDDEN')
      )
        return false;
      throw error;
    }
  }
  const accounted = await withOwnerTransaction(pool, ctx.ownerId, async (client) => {
    const { row, canExecute } = await loadInvocation(client, ctx, input, true);
    const disclose =
      !ctx.ownership &&
      (await isActiveOwner(client, ctx.ownerId)) &&
      ctx.allowlist.includes(row.tool_id) &&
      (await workspaceAuthorized(client, ctx, row)) &&
      (await mayDiscloseEffect(client)) &&
      (await liveBotAllows(client, ctx, row)) &&
      (!row.tool_id.startsWith('workspace_') || (canExecute && !ctx.signal?.aborted));
    // Record external facts even after cancellation, but never disclose them
    // through a currently revoked allowlist.
    if (row.state === 'completed') {
      if (!disclose) return denyInvocation(client, ctx, row, permissionDenied);
      const accepted = await readAcceptedInvocationResult(client, ctx, row);
      if (canonicalJson(accepted) !== canonicalJson(result))
        throw stateConflict('conflicting external effect evidence');
      await audit(client, ctx, row, 'replayed', accepted);
      return { ...accepted, invocationId: row.invocation_id, replayed: true };
    }
    if (row.state !== 'unknown') throw stateConflict('external effect was not dispatched');
    const accepted = await accept(
      client,
      ctx,
      row,
      result,
      dispatch.permission ? 'accepted' : 'reconciled',
      evidence.evidenceRef,
      'result' in evidence ? evidence.fileIdentity : undefined,
    );
    if (!disclose) return denyInvocation(client, ctx, row, permissionDenied);
    return { ...accepted, invocationId: row.invocation_id, replayed: false };
  }).catch((error: unknown) => {
    if (
      error instanceof ApplicationError &&
      input.toolId !== 'workspace_replace' &&
      input.toolId !== 'workspace_create'
    )
      throw error;
    // A durable once-permit already committed. Acceptance/COMMIT failure does
    // not permit redispatch, nor can it turn external evidence into success.
    return { ...unknown, invocationId: input.invocationId, replayed: false };
  });
  if (!ctx.ownership || accounted.status === 'unknown') return accounted;
  try {
    return await withRunTransaction(pool, ctx.ownership, async (client) => {
      ctx.signal?.throwIfAborted();
      const { row, canExecute } = await loadInvocation(client, ctx, input);
      if (
        !canExecute ||
        row.state !== 'completed' ||
        !ctx.allowlist.includes(row.tool_id) ||
        !(await workspaceAuthorized(client, ctx, row)) ||
        !(await mayDiscloseEffect(client)) ||
        !(await liveBotAllows(client, ctx, row))
      )
        return { ...permissionDenied, invocationId: row.invocation_id, replayed: false };
      const accepted = await readAcceptedInvocationResult(client, ctx, row);
      if (canonicalJson(accepted) !== canonicalJson(result))
        throw stateConflict('conflicting external effect evidence');
      return { ...accepted, invocationId: row.invocation_id, replayed: !dispatch.permission };
    });
  } catch {
    return { ...permissionDenied, invocationId: input.invocationId, replayed: false };
  }
}
