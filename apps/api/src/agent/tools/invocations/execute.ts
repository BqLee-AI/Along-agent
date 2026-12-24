import { httpStatusForError } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  withOwnerRead,
  withOwnerTransaction,
  type TransactionOutcome,
} from '../../../db/transaction.js';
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
import { canonicalJson } from './args.js';
import {
  audit,
  denied,
  executionContext,
  failed,
  invocationSchema,
  liveBotAllows,
  loadInvocation,
  permissionDenied,
  ToolExecutionError,
  unknown,
  workspaceAuthorized,
  type Invocation,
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

export interface PreparedAcceptance {
  finalize: (client: PoolClient, row: Invocation) => Promise<ToolResult | void>;
  cleanup: () => Promise<void>;
}

export interface NonTransactionalCapabilities {
  /**
   * `'post_fact'` (default): preserves existing workspace external-effect accounting and reconciliation.
   * `'require_live_authority'`: used by `sandbox_run` so acceptance requires live Run/attempt/Bot/source
   * authority inside the original ownership transaction, excluding only this invocation's own `unknown`.
   */
  acceptanceMode?: 'post_fact' | 'require_live_authority';
  /** Acquire a bounded concurrency slot BEFORE entering the dispatch short transaction. */
  acquireSlot?: (signal: AbortSignal) => Promise<{
    signal?: AbortSignal;
    isLost?: () => boolean;
    release: () => Promise<void>;
  }>;
  validateDispatch?: (
    client: PoolClient,
    context: ToolContext,
    binding: EffectBinding,
    row: Invocation,
  ) => Promise<void>;
  /**
   * Optional out-of-transaction preparation strictly BEFORE consuming the reserved->unknown
   * dispatch permit (e.g., loading and validating sandbox input mounts). Deterministic
   * failures here leave the invocation `reserved` instead of `TOOL_EFFECT_UNKNOWN`.
   */
  prepareDispatch?: (row: Invocation) => Promise<void>;
  execute: (
    binding: EffectBinding,
    options?: { slotSignal?: AbortSignal; isSlotLost?: () => boolean; row?: Invocation },
  ) => Promise<EffectEvidence | NotAppliedEvidence | null>;
  prepareAccept?: (
    evidence: EffectEvidence | NotAppliedEvidence,
    binding: EffectBinding,
  ) => Promise<PreparedAcceptance>;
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
  const requireLive = capabilities.acceptanceMode === 'require_live_authority';
  let slot:
    | Awaited<ReturnType<NonNullable<NonTransactionalCapabilities['acquireSlot']>>>
    | undefined;
  if (capabilities.acquireSlot) {
    const waitSignal = ctx.ownership
      ? AbortSignal.any([...(ctx.signal ? [ctx.signal] : []), ctx.ownership.signal])
      : (ctx.signal ?? new AbortController().signal);
    slot = await capabilities.acquireSlot(waitSignal);
  }
  const releaseSlot = async () => {
    if (!slot) return;
    const active = slot;
    slot = undefined;
    await active.release();
  };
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
  /**
   * Shared disclosure re-verification after a lost COMMIT response (dispatch or acceptance).
   * Runs on a fresh owner transaction (attempt -> Run -> invocation -> memory -> Bot -> inputs)
   * without reusing the invalidated RunOwnership or letting server-owned `canExecute=false`
   * erase a genuinely committed fact as permissionDenied.
   */
  async function recoverCompletedDisclosure(): Promise<ToolOutcome> {
    return withOwnerTransaction(pool, ctx.ownerId, async (client) => {
      const { row } = await loadInvocation(client, ctx, input, true);
      if (row.state !== 'completed') {
        return { ...unknown, invocationId: input.invocationId, replayed: false };
      }
      const liveness = (
        await client.query<{ live: boolean }>(
          `SELECT (r.status = 'running' AND a.status = 'running'
                   AND a.attempt_no = (SELECT max(attempt_no) FROM run_attempts WHERE run_id = r.id)
                   AND r.tools_allowlist ? $4) AS live
             FROM agent_runs r
             JOIN run_attempts a ON a.id = $3 AND a.owner_id = r.owner_id AND a.run_id = r.id
            WHERE r.id = $1 AND r.owner_id = $2 AND r.conversation_id = $5`,
          [ctx.runId, ctx.ownerId, ctx.attemptId, row.tool_id, ctx.conversationId],
        )
      ).rows[0]?.live;
      const disclose =
        Boolean(liveness) &&
        (await isActiveOwner(client, ctx.ownerId)) &&
        ctx.allowlist.includes(row.tool_id) &&
        (await mayDiscloseEffect(client)) &&
        (await liveBotAllows(client, ctx, row)) &&
        (await workspaceAuthorized(client, ctx, row));
      if (!disclose) {
        return { ...permissionDenied, invocationId: row.invocation_id, replayed: true };
      }
      const accepted = await readAcceptedInvocationResult(client, ctx, row);
      return { ...accepted, invocationId: row.invocation_id, replayed: true };
    });
  }
  let dispatchRow: Invocation | undefined;
  let dispatchTxOutcome: TransactionOutcome | undefined;
  let permitPrepared = false;
  let dispatch: {
    outcome: ToolOutcome | null;
    permission?: boolean;
    binding?: EffectBinding;
    row?: Invocation;
    needsPrepare?: boolean;
  };
  try {
    let skipDispatchTx = false;
    dispatch = { outcome: null };
    if (capabilities.prepareDispatch) {
      const preflight = await withRunTransaction(pool, ctx.ownership, async (client) => {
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
        await capabilities.validateDispatch?.(client, frozen, binding, row);
        return { outcome: null, needsPrepare: true, binding, row };
      });
      if (preflight.outcome) {
        await releaseSlot();
        return preflight.outcome;
      }
      if (preflight.needsPrepare && preflight.row) {
        // External file/storage validation runs while holding the owner slot and BEFORE
        // transitioning reserved -> unknown so bad inputs never burn the once-only permit.
        await capabilities.prepareDispatch(preflight.row);
      } else {
        dispatch = preflight;
        skipDispatchTx = true;
      }
    }
    if (!skipDispatchTx) {
      dispatch = await withRunTransaction(
        pool,
        ctx.ownership,
        async (client) => {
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
          await capabilities.validateDispatch?.(client, frozen, binding, row);
          await client.query(
            "UPDATE tool_invocations SET state = 'unknown' WHERE invocation_id = $1",
            [row.invocation_id],
          );
          await audit(client, ctx, row, 'dispatch', unknown);
          permitPrepared = true;
          dispatchRow = row;
          return { outcome: null, permission: true as const, binding, row };
        },
        {
          onOutcome: (outcome) => {
            dispatchTxOutcome = outcome;
          },
        },
      ).catch(async (error: unknown) => {
        if (!permitPrepared || dispatchTxOutcome === 'rolled_back') throw error;
        if (!requireLive) {
          return { outcome: { ...unknown, invocationId: input.invocationId, replayed: false } };
        }
        // Four-state resolution after an uncertain dispatch COMMIT: re-read durable ledger on a fresh connection.
        try {
          const persisted = await withOwnerRead(pool, ctx.ownerId, async (client) => {
            const { rows } = await client.query(
              'SELECT * FROM tool_invocations WHERE invocation_id=$1 AND owner_id=$2 AND conversation_id=$3 AND run_id=$4',
              [input.invocationId, ctx.ownerId, ctx.conversationId, ctx.runId],
            );
            return rows[0] ? invocationSchema.parse(rows[0]) : null;
          });
          if (persisted?.state === 'reserved') {
            throw stateConflict('dispatch permit did not commit; invocation remains reserved');
          }
          if (persisted?.state === 'completed') {
            return { outcome: await recoverCompletedDisclosure() };
          }
        } catch (rereadError) {
          if (
            rereadError instanceof ApplicationError &&
            rereadError.errorCode === 'STATE_CONFLICT'
          ) {
            throw rereadError;
          }
        }
        return { outcome: { ...unknown, invocationId: input.invocationId, replayed: false } };
      });
    }
  } catch (error) {
    await releaseSlot();
    throw error;
  }
  if (dispatch.outcome) {
    await releaseSlot();
    return dispatch.outcome;
  }
  let observed: EffectEvidence | NotAppliedEvidence | null;
  try {
    if (dispatch.permission) {
      if (ctx.ownership) {
        await withRunTransaction(pool, ctx.ownership, async (client) => {
          const binding = await lockConversationToolBinding(client, ctx);
          // The once-only dispatch marker is already committed. Recheck the current
          // source restrictions before the actual effect, never retry on revocation.
          if (
            !binding.canExecute ||
            slot?.isLost?.() ||
            !(await permitsNewInvocation(client, ctx, input.toolId, input.invocationId)) ||
            !(await liveBotAllows(client, ctx, dispatch.row!)) ||
            (requireLive && !(await workspaceAuthorized(client, ctx, dispatch.row!)))
          )
            throw stateConflict('Run cannot dispatch tool execution');
        });
        ctx.signal?.throwIfAborted();
        ctx.ownership.signal.throwIfAborted();
        slot?.signal?.throwIfAborted();
      }
      try {
        observed = await capabilities.execute(dispatch.binding!, {
          ...(slot?.signal ? { slotSignal: slot.signal } : {}),
          ...(slot?.isLost ? { isSlotLost: slot.isLost } : {}),
          ...(dispatchRow ? { row: dispatchRow } : {}),
        });
        // Permanently reject late output if the owner advisory-lock session dropped mid-flight.
        if (slot?.isLost?.()) observed = null;
      } catch {
        observed = null;
      }
    } else if (capabilities.reconcile) {
      // Reconciliation capability is read-only, and cannot grant execution.
      observed = await capabilities.reconcile(dispatch.binding!);
    } else observed = null;
  } finally {
    // Always release the owner concurrency slot before S3 uploads and acceptance DB transactions.
    await releaseSlot();
  }
  if (!observed)
    return { ...unknown, invocationId: input.invocationId, replayed: !dispatch.permission };
  const evidence = evidenceSchema.parse(observed);
  if (
    evidence.invocationId !== dispatch.binding!.invocationId ||
    evidence.argsHash !== dispatch.binding!.argsHash
  )
    throw stateConflict('effect evidence does not bind invocation/content');
  const result = 'notApplied' in evidence ? failed : parseResult(evidence.result);
  if (
    result.status === 'unknown' ||
    (result.status === 'ok' &&
      (result.result.kind === 'approval' ||
        result.result.kind === 'document_approval' ||
        result.result.kind === 'browser_approval' ||
        result.result.kind === 'desktop_approval'))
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
      result.result.invocation_id !== dispatch.binding!.invocationId ||
      result.result.args_hash !== dispatch.binding!.argsHash
    )
      throw stateConflict('workspace effect payload does not bind invocation/content');
  }
  if (requireLive) {
    const validatedEvidence: EffectEvidence | NotAppliedEvidence =
      'notApplied' in evidence ? evidence : { ...evidence, result };
    const prepared = capabilities.prepareAccept
      ? await capabilities.prepareAccept(validatedEvidence, dispatch.binding!)
      : undefined;
    let txOutcome: TransactionOutcome | undefined;
    let alreadyCompleted = false;
    try {
      const outcome = await withRunTransaction(
        pool,
        ctx.ownership,
        async (client) => {
          const { row, canExecute } = await loadInvocation(client, ctx, input, false, {
            allowSelfUnknown: true,
          });
          if (row.state === 'completed') {
            alreadyCompleted = true;
            const accepted = await readAcceptedInvocationResult(client, ctx, row);
            if (
              !canExecute ||
              ctx.signal?.aborted ||
              !(await workspaceAuthorized(client, ctx, row)) ||
              !(await mayDiscloseEffect(client)) ||
              !(await liveBotAllows(client, ctx, row))
            ) {
              return { ...permissionDenied, invocationId: row.invocation_id, replayed: true };
            }
            return { ...accepted, invocationId: row.invocation_id, replayed: true };
          }
          if (row.state !== 'unknown') {
            throw stateConflict('sandbox invocation was not dispatched');
          }
          const liveOk =
            canExecute &&
            !ctx.signal?.aborted &&
            !ctx.ownership?.signal.aborted &&
            (await isActiveOwner(client, ctx.ownerId)) &&
            ctx.allowlist.includes(row.tool_id) &&
            (await permitsNewInvocation(client, ctx, row.tool_id, row.invocation_id)) &&
            (await liveBotAllows(client, ctx, row)) &&
            (await workspaceAuthorized(client, ctx, row));
          if (!liveOk) {
            // Roll back without calling commitStoredBytes or inserting run_artifacts.
            throw new ApplicationError(403, 'FORBIDDEN', 'sandbox acceptance authority revoked');
          }
          const finalized = await prepared?.finalize(client, row);
          const accepted = await accept(
            client,
            ctx,
            row,
            finalized ?? result,
            (finalized ?? result).status === 'failed' ? 'failed' : 'accepted',
            evidence.evidenceRef,
          );
          return { ...accepted, invocationId: row.invocation_id, replayed: false };
        },
        {
          onOutcome: (state) => {
            txOutcome = state;
          },
        },
      );
      if (alreadyCompleted) {
        // Our newly staged pending objects were never committed; release them immediately.
        await prepared?.cleanup().catch(() => undefined);
      }
      return outcome;
    } catch (error: unknown) {
      // Only treat as definite non-commit when transaction wrapper proves ROLLBACK succeeded.
      if (txOutcome === 'rolled_back') {
        await prepared?.cleanup().catch(() => undefined);
        if (error instanceof ApplicationError && httpStatusForError(error.code) === 403) {
          return { ...permissionDenied, invocationId: input.invocationId, replayed: false };
        }
        throw error;
      }
      // Four-state resolution after an uncertain acceptance COMMIT or failed ROLLBACK:
      // NEVER call cleanup() unless DB definitively confirms our pending objects did not commit.
      try {
        const persisted = await withOwnerRead(pool, ctx.ownerId, async (client) => {
          const { rows } = await client.query(
            'SELECT * FROM tool_invocations WHERE invocation_id=$1 AND owner_id=$2 AND conversation_id=$3 AND run_id=$4',
            [input.invocationId, ctx.ownerId, ctx.conversationId, ctx.runId],
          );
          return rows[0] ? invocationSchema.parse(rows[0]) : null;
        });
        if (persisted?.state === 'reserved') {
          await prepared?.cleanup().catch(() => undefined);
          throw stateConflict('sandbox invocation was not dispatched');
        }
        if (persisted?.state === 'completed') {
          return await recoverCompletedDisclosure();
        }
      } catch (rereadError) {
        if (rereadError instanceof ApplicationError && rereadError.errorCode === 'STATE_CONFLICT') {
          throw rereadError;
        }
        // Re-read failed: fail closed and let GC handle any staged pending objects.
      }
      return { ...unknown, invocationId: input.invocationId, replayed: false };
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
