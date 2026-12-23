import { decodeChatMessage } from '@along/contracts';
import type { PoolClient } from 'pg';
import { hasRunExternalToolExposure } from '../../features/conversations/public.js';
import {
  assertAccountMemoryScopeForRun,
  loadMemorySemanticConfig,
  type AccountMemoryRunScope,
} from '../../features/memory/public.js';
import { forbidden } from '../../platform/errors.js';
import { isAccountMemoryAdvice } from '../runtime/memory-tool-scope.js';
import { hasExplicitPositiveReminderDirective } from '../run/admission/allowlist.js';
import type { RunTaint, RunToolPolicyContext, ToolContext } from './contracts.js';
import { isToolId, resolveRunToolPolicy } from './definitions.js';
import { readRunInvocationStates, type RunInvocationState } from './invocations/run-state.js';

export interface RunPolicy {
  readonly context: RunToolPolicyContext;
  readonly states: readonly RunInvocationState[];
  readonly taint: ReadonlySet<RunTaint>;
  readonly memoryDisclosureScope: AccountMemoryRunScope['disclosureScope'] | null;
  readonly hasOfficeEvidence: boolean;
  readonly adviceOnly: boolean;
  readonly reminderRequested: boolean;
  readonly externalToolDefinitionExposed: boolean;
  readonly hasRestrictedEgressSource: boolean;
}

/** Pure union of frozen inputs, verified memory, durable definition exposure and the complete Run ledger. */
export function deriveRunTaint(
  context: RunToolPolicyContext &
    Pick<ToolContext, 'r3Context' | 'authorizationRevision' | 'feishuDocx'>,
  states: readonly RunInvocationState[],
  memory: AccountMemoryRunScope | null,
  options?: { externalToolDefinitionExposed?: boolean },
): RunPolicy {
  const taint = new Set<RunTaint>();
  const input = context.r3Context?.input;
  const memoryDisclosureScope = memory?.disclosureScope ?? null;
  const hasOfficeEvidence = memory?.hasOfficeEvidence ?? false;
  const externalToolDefinitionExposed = options?.externalToolDefinitionExposed === true;
  if (externalToolDefinitionExposed) taint.add('external_untrusted');
  let adviceOnly = true;
  let reminderRequested = false;
  let hasRestrictedEgressSource = Boolean(context.feishuDocx);
  if (input?.type === 'user') {
    if (input.page_context) {
      taint.add('external_untrusted');
      hasRestrictedEgressSource = true;
    }
    const message = decodeChatMessage(input.content);
    if (message?.files_to_analyze_as_data.length) {
      taint.add('external_untrusted');
      taint.add('private_local');
      hasRestrictedEgressSource = true;
    }
    // User-uploaded binary attachments carry both prompt-injection risk (E) and private material (P).
    if (input.attachments?.length) {
      taint.add('external_untrusted');
      taint.add('private_local');
      hasRestrictedEgressSource = true;
    }
    // Reuse the admission boundary to narrow advice Runs. A non-advice request
    // is not a grant; actual goal, destination and approval checks still apply.
    if (context.authorizationRevision === 'delegation/1') {
      const instruction = message?.instruction ?? input.content;
      adviceOnly = !instruction.trim() || isAccountMemoryAdvice(instruction);
      reminderRequested = !adviceOnly && hasExplicitPositiveReminderDirective(instruction);
    }
  }
  if (hasOfficeEvidence) taint.add('revocable_private');
  else if (memoryDisclosureScope === 'private_readonly') taint.add('private_local');
  for (const row of states) {
    const policy = resolveRunToolPolicy(context, row.tool_id);
    if (!policy) throw forbidden('unknown tool observation source');
    if (row.state !== 'completed' || row.outcome_kind === 'denied') continue;
    for (const source of policy.producesTaint) taint.add(source);
    // Preserve host-frozen sandbox input sources (e.g. directly mounted workspace files -> P)
    // across pause/compact/attempt recovery even when the Run never called workspace_read.
    if (row.sandbox_input_sources) {
      for (const source of row.sandbox_input_sources) taint.add(source);
    }
  }
  return {
    context,
    states,
    taint,
    memoryDisclosureScope,
    hasOfficeEvidence,
    adviceOnly,
    reminderRequested,
    externalToolDefinitionExposed,
    hasRestrictedEgressSource,
  };
}

// Attempt → Run → invocation (if any) → memory owner → model/Bot. Load the projection
// once for this locked decision; a new transaction must take its own fresh snapshot.
export async function readRunPolicy(client: PoolClient, context: ToolContext): Promise<RunPolicy> {
  const states = await readRunInvocationStates(client, context);
  const memory = await assertAccountMemoryScopeForRun(client, context);
  const externalToolDefinitionExposed = await hasRunExternalToolExposure(client, context);
  return deriveRunTaint(context, states, memory, { externalToolDefinitionExposed });
}

/** Only narrows permission. Bot grants and argument/target checks remain mandatory. */
export function permitsRunTool(name: string, run: RunPolicy, invocationId?: string): boolean {
  const policy = resolveRunToolPolicy(
    run.context,
    name,
    name !== 'recall_memories' || !!loadMemorySemanticConfig(process.env),
  );
  if (!policy) return false;
  const { taint, memoryDisclosureScope, hasOfficeEvidence, states, hasRestrictedEgressSource } =
    run;
  const revocable = hasOfficeEvidence || taint.has('revocable_private');
  const privateMemory = memoryDisclosureScope === 'private_readonly';
  if (
    (revocable ||
      privateMemory ||
      taint.has('private_local') ||
      (hasRestrictedEgressSource && !isToolId(name))) &&
    policy.freeFormEgress
  )
    return false;
  const writes = policy.policyClass === 'L2' || policy.createsPersistentCopy;
  // R forbids even a frozen preview. P alone may be a file read, not a memory restriction.
  if (writes && revocable) return false;
  if (writes && privateMemory) {
    if (run.adviceOnly || !policy.localDelivery) return false;
    if (policy.localDelivery === 'personal-reminder' && !run.reminderRequested) return false;
  }
  if (
    name === 'create_recurring_reminder' &&
    taint.has('external_untrusted') &&
    !run.reminderRequested
  )
    return false;
  if (
    taint.has('external_untrusted') &&
    policy.policyClass === 'L2' &&
    policy.localDelivery !== 'workspace-create' &&
    policy.localDelivery !== 'personal-reminder'
  )
    return false;
  // Checking an existing slot for dispatch must not consume a second permit.
  return (
    !policy.oncePerRun ||
    !states.some((row) => row.tool_id === name && row.invocation_id !== invocationId)
  );
}

export async function permitsNewInvocation(
  client: PoolClient,
  context: ToolContext,
  name: string,
  invocationId?: string,
): Promise<boolean> {
  return permitsRunTool(name, await readRunPolicy(client, context), invocationId);
}
