import type { PoolClient } from 'pg';
import { z } from 'zod';
import { stateConflict } from '../../../platform/errors.js';
import { assertToolRunBinding } from '../../../features/conversations/public.js';
import type { ToolContext } from '../contracts.js';
import { classifyLedgerOutcome } from '../outcome-policy.js';

const runInvocationStateSchema = z
  .object({
    invocation_id: z.string().uuid(),
    call_key: z.string(),
    tool_id: z.string(),
    approval_ref: z
      .object({
        kind: z.enum(['task', 'document', 'browser', 'desktop']),
        approval_id: z.string().uuid(),
      })
      .strict()
      .nullable(),
    state: z.enum(['reserved', 'unknown', 'completed']),
    outcome_kind: z
      .enum(['success', 'approval_pending', 'clarification', 'time_error', 'denied', 'failed'])
      .nullable(),
    approval_id: z.string().uuid().nullable(),
    sandbox_input_sources: z.array(z.enum(['private_local', 'external_untrusted'])).optional(),
    error_code: z.string().nullable().optional(),
  })
  .strict();
export type RunInvocationState = z.infer<typeof runInvocationStateSchema>;

export function hasBlockingInvocationFailure(row: RunInvocationState): boolean {
  const outcome = classifyLedgerOutcome(row);
  // Reservation replay and approval suspension have their own lifecycle gates.
  // Completed recoverable reads are failure observations, not unknown effects.
  return outcome === 'unknown' || outcome === 'failed';
}

export async function readRunInvocationStates(
  client: PoolClient,
  ctx: Pick<ToolContext, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<RunInvocationState[]> {
  await assertToolRunBinding(client, ctx);
  const { rows } = await client.query(
    `SELECT invocation_id, call_key, tool_id, state, outcome_kind, approval_id,
            frozen_context->'sandboxInputSources' AS sandbox_input_sources,
        CASE WHEN tool_id='load_skill' AND outcome_kind='denied'
          THEN accepted_result->'error'->>'code' END AS error_code FROM tool_invocations
     WHERE owner_id = $1 AND conversation_id = $2 AND run_id = $3
     ORDER BY created_at, invocation_id`,
    [ctx.ownerId, ctx.conversationId, ctx.runId],
  );
  return rows.map((row) => {
    const approvalRef =
      row.approval_id && row.outcome_kind === 'approval_pending'
        ? {
            kind:
              row.tool_id === 'workspace_propose_replace'
                ? 'document'
                : row.tool_id === 'browser_use'
                  ? 'browser'
                  : row.tool_id === 'desktop_use'
                    ? 'desktop'
                    : 'task',
            approval_id: row.approval_id,
          }
        : null;
    if (approvalRef?.kind === 'task') throw stateConflict('retired task approval tool reference');
    // Only the loader's denied input subtype refines ledger outcomes; keep
    // historic invocation state projections unchanged for all other tools.
    return runInvocationStateSchema.parse({
      invocation_id: row.invocation_id,
      call_key: row.call_key,
      tool_id: row.tool_id,
      state: row.state,
      outcome_kind: row.outcome_kind,
      approval_id: row.approval_id,
      approval_ref: approvalRef,
      ...(Array.isArray(row.sandbox_input_sources)
        ? { sandbox_input_sources: row.sandbox_input_sources }
        : {}),
      ...(row.error_code === null ? {} : { error_code: row.error_code }),
    });
  });
}

export interface RunInvocationIdentity {
  invocation_id: string;
  tool_id: string;
  args_hash: string;
  first_attempt_id: string;
  call_key: string;
  execution_kind: string;
}

/** Caller already holds execution qualification; this only reads invocation facts. */
export async function readRunInvocationIdentities(
  client: PoolClient,
  binding: Pick<ToolContext, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<RunInvocationIdentity[]> {
  return (
    await client.query<RunInvocationIdentity>(
      `SELECT invocation_id,tool_id,args_hash,first_attempt_id,call_key,execution_kind
        FROM tool_invocations WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3`,
      [binding.ownerId, binding.conversationId, binding.runId],
    )
  ).rows;
}
