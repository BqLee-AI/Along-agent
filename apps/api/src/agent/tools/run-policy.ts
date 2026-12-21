import { decodeChatMessage } from '@along/contracts';
import type { PoolClient } from 'pg';
import {
  assertAccountMemoryScopeForRun,
  loadMemorySemanticConfig,
} from '../../features/memory/public.js';
import { forbidden } from '../../platform/errors.js';
import type { ToolContext } from './contracts.js';
import { isToolId, toolDefinition, type RunTaint } from './definitions.js';
import { readRunInvocationStates, type RunInvocationState } from './invocations/run-state.js';

// Lock order for both derivation and dispatch: attempt → Run → invocation (if any)
// → memory's owner lock → model/Bot row locks. Configuration writers take owner first.
// Rebuild from admission and the whole ledger, never from an attempt's visible messages.
// A paged observation can only reference a same-Run source already included in this union.
export async function deriveRunTaint(
  client: PoolClient,
  context: ToolContext,
  states: readonly RunInvocationState[],
  requiredMemoryScope?: 'work_preference' | 'private_readonly',
): Promise<ReadonlySet<RunTaint>> {
  const taint = new Set<RunTaint>();
  const input = context.r3Context?.input;
  if (input?.type === 'user') {
    if (input.page_context) taint.add('external_untrusted');
    // The file envelope carries no public provenance. Treat user-supplied bytes as private too.
    if (decodeChatMessage(input.content)?.files_to_analyze_as_data.length) {
      taint.add('external_untrusted');
      taint.add('private_local');
    }
  }
  const memory = await assertAccountMemoryScopeForRun(client, context);
  // A work preference may leave no taint at all. Comparing labels alone would
  // miss loss of the frozen binding while a request containing it is being built.
  if (requiredMemoryScope && memory?.disclosureScope !== requiredMemoryScope)
    throw forbidden('shared memory no longer available');
  if (memory?.hasOfficeEvidence) taint.add('revocable_private');
  else if (memory?.disclosureScope === 'private_readonly') taint.add('private_local');
  for (const row of states) {
    if (row.state !== 'completed' || row.outcome_kind === 'denied') continue;
    if (!isToolId(row.tool_id)) throw forbidden('unknown tool observation source');
    const source = toolDefinition(row.tool_id).producesTaint;
    if (source !== 'inherit') taint.add(source);
  }
  return taint;
}

/** Only narrows permission. Bot grants and argument/target checks remain mandatory. */
export function permitsRunTool(
  name: string,
  taint: ReadonlySet<RunTaint>,
  states: readonly RunInvocationState[],
  invocationId?: string,
): boolean {
  if (!isToolId(name)) return false;
  const { policyClass } = toolDefinition(name);
  const revocable = taint.has('revocable_private');
  if (revocable || taint.has('private_local')) {
    if (name === 'browser_search_public_web' || name === 'browser_research_public_web')
      return false;
    if (name === 'recall_memories' && loadMemorySemanticConfig(process.env)) return false;
  }
  // Even a proposal would persist a second copy of revocable data before the button.
  if (
    revocable &&
    (policyClass === 'L2' ||
      name === 'workspace_propose_replace' ||
      name === 'workspace_apply_replace')
  )
    return false;
  if (
    taint.has('external_untrusted') &&
    policyClass === 'L2' &&
    name !== 'workspace_create' &&
    name !== 'create_reminder'
  )
    return false;
  // The legacy backend has one slot, including a reserved or failed search. Checking
  // the current slot for dispatch must not consume a second permit or block itself.
  return (
    name !== 'browser_search_public_web' ||
    !states.some((row) => row.tool_id === name && row.invocation_id !== invocationId)
  );
}

/** The caller holds the attempt and Run locks. Replays disclose an old result, not a new action. */
export async function permitsNewInvocation(
  client: PoolClient,
  context: ToolContext,
  name: string,
  invocationId?: string,
): Promise<boolean> {
  const states = await readRunInvocationStates(client, context);
  return permitsRunTool(name, await deriveRunTaint(client, context, states), states, invocationId);
}
