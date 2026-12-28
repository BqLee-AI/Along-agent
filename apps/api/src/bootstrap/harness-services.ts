import { createContextPolicy } from '../features/conversations/public.js';
import type { ConversationDeps } from '../agent/execution/contracts.js';
import { ESTIMATED_METER_REVISION } from '../features/model-providers/public.js';

/** Called once by server startup. Missing configuration never enables a fixture. */
export function loadHarnessServices(
  environment: NodeJS.ProcessEnv = process.env,
): NonNullable<ConversationDeps['harness']> | null {
  // Deployment service budgets are frozen at acceptance and cumulative across
  // approval attempts. The document loop needs more than eight model rounds.
  const maxIterations = Number(environment.HARNESS_MAX_ITERATIONS ?? 24);
  const maxTokens = Number(environment.HARNESS_MAX_TOKENS ?? 512000);
  if (
    !Number.isSafeInteger(maxIterations) ||
    maxIterations < 1 ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 1
  )
    return null;
  let contextPolicy;
  try {
    contextPolicy = createContextPolicy({
      // The accepted user selection replaces this template before persistence.
      model: 'unbound',
      completionCap: Number(environment.HARNESS_COMPLETION_CAP),
      inputMeter: 'estimated',
      meterRevision: ESTIMATED_METER_REVISION,
      ...(!environment.HARNESS_MODEL_WINDOW_TOKENS
        ? {}
        : { modelWindowTokens: Number(environment.HARNESS_MODEL_WINDOW_TOKENS) }),
      ...(environment.HARNESS_CONTEXT_RESERVE_TOKENS === undefined
        ? {}
        : { reserveTokens: Number(environment.HARNESS_CONTEXT_RESERVE_TOKENS) }),
    });
  } catch {
    return null;
  }
  return {
    maxIterations,
    maxTokens,
    contextPolicy,
  };
}
