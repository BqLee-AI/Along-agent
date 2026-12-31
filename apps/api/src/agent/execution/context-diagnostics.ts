import type { HarnessContextMeasurement } from '../../platform/harness-contracts';

// Only scalar counters cross this boundary. Never expose a request, a source or an error object.
type RequestStats = {
  messages: number;
  tools: number;
  memory: boolean;
  observations: number;
  wireBytes: number;
  httpBytes: number;
  inputTokens: number | null;
  quality: HarnessContextMeasurement['input_meter']['quality'];
  outputTokens: number;
  limit: HarnessContextMeasurement['limit_reason'];
};

export type ContextStep =
  | ({ phase: 'measured' } & RequestStats)
  | ({ phase: 'dispatched' } & RequestStats)
  | { phase: 'projected'; observations: number; projected: number }
  | { phase: 'usage'; tokens: number | null }
  | { phase: 'rejected'; reason: 'budget' | 'context' | 'forbidden' | 'conflict' | 'other' };

export type ContextDiagnostic = { runId: string; attemptId: string; step: number } & (
  | {
      phase: 'frozen';
      included: number;
      summarized: number;
      restricted: number;
      inputBytes: number;
      attachments: number;
    }
  | ContextStep
);

export type ContextObserver = (event: ContextDiagnostic) => void | Promise<void>;

export function rejection(code: string): ContextStep {
  switch (code) {
    case 'HARNESS_CONTEXT_LIMIT':
      return { phase: 'rejected', reason: 'context' };
    case 'BUDGET_EXCEEDED':
      return { phase: 'rejected', reason: 'budget' };
    case 'FORBIDDEN':
      return { phase: 'rejected', reason: 'forbidden' };
    case 'STATE_CONFLICT':
      return { phase: 'rejected', reason: 'conflict' };
    default:
      return { phase: 'rejected', reason: 'other' };
  }
}

// A broken local collector must not turn an already queued model call into a failed Run.
export function reportContext(observer: ContextObserver, event: ContextDiagnostic) {
  try {
    // Never await instrumentation inside the dispatch transaction.
    void observer(event)?.catch(() => undefined);
  } catch {
    // A synchronous collector can also fail.
  }
}
