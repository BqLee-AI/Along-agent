import type { PoolClient } from 'pg';
import { RunViewSchema, type RunView } from '@along/contracts';
import { readAcceptedInvocationResult } from '../invocations/accepted-result.js';

type RunBinding = { ownerId: string; conversationId: string; runId: string };

// Callers establish the owner/run binding; this read cannot admit or execute effects.
export async function readReminderTimeErrors(
  client: PoolClient,
  binding: RunBinding,
  includeRecurring = false,
): Promise<NonNullable<RunView['reminder_time_errors']>> {
  const { rows } = await client.query<{
    invocation_id: string;
    tool_id: string;
    result_version: number | null;
    outcome_kind: string | null;
    approval_id: string | null;
    accepted_result: unknown;
    frozen_context: { authorizationRevision?: unknown };
  }>(
    `SELECT invocation_id,tool_id,result_version,outcome_kind,approval_id,accepted_result,frozen_context
     FROM tool_invocations WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
       AND (tool_id='create_reminder' OR ($4 AND tool_id IN
         ('create_recurring_reminder','update_recurring_reminder'))) AND state='completed'
       ORDER BY accepted_at,invocation_id`,
    [binding.ownerId, binding.conversationId, binding.runId, includeRecurring],
  );
  const errors: NonNullable<RunView['reminder_time_errors']> = [];
  for (const row of rows) {
    const result = await readAcceptedInvocationResult(client, binding, row);
    if (result.status === 'ok' && result.result.kind === 'time_error')
      errors.push(
        RunViewSchema.shape.reminder_time_errors.unwrap().element.parse({
          invocation_id: row.invocation_id,
          error: result.result.error,
        }),
      );
  }
  return errors;
}
