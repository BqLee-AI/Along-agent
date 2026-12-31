import type { ContextPolicy } from '../../platform/harness-contracts';
import type { PoolClient } from 'pg';
import {
  ensureRunContextPolicy,
  freezeImR3Context,
  freezeR3Context,
  insertAttempt,
  insertRun,
} from '../../features/conversations/public.js';
import { bindRunSelection, type ResolvedSelection } from '../../features/model-providers/public.js';
import { AGENT_REVISION } from '../runtime/context.js';

export function policyForSelectedModel(
  defaults: ContextPolicy,
  selected: ResolvedSelection,
): ContextPolicy {
  return {
    ...defaults,
    model_window_tokens: selected.context_window_tokens ?? defaults.model_window_tokens,
    completion_cap: selected.max_output_tokens ?? defaults.completion_cap,
    model_binding: { ...defaults.model_binding, model: selected.model_id },
  };
}

type NewRun = Omit<Parameters<typeof insertRun>[1], 'agentRevision'>;

/** Stage a new Run and its first attempt in the caller's admission transaction. */
export async function initializeRun(
  client: PoolClient,
  run: NewRun,
  options: {
    attemptId: string;
    leaseToken?: string;
    selected: ResolvedSelection;
    modelContextPolicy: ContextPolicy;
    onRestrictedCount?: (count: number) => void;
    freezeHistory?: 'chat' | { channelKind: string; bindingId: string; authEnabledAt: string };
  },
) {
  const { ownerId, runId, conversationId, inputMessageId } = run;
  const { attemptId, leaseToken, selected, modelContextPolicy, freezeHistory } = options;
  await insertRun(client, { ...run, agentRevision: AGENT_REVISION });
  const binding = { ownerId, runId, conversationId, userMessageId: inputMessageId };
  const r3Context =
    freezeHistory === 'chat'
      ? await freezeR3Context(client, binding, options.onRestrictedCount)
      : freezeHistory
        ? await freezeImR3Context(client, { ...binding, ...freezeHistory })
        : undefined;
  await bindRunSelection(client, ownerId, runId, selected);
  const contextPolicy = await ensureRunContextPolicy(client, ownerId, runId, modelContextPolicy);
  await insertAttempt(client, { attemptId, ownerId, runId, attemptNo: 1, leaseToken });
  return { r3Context, contextPolicy };
}
