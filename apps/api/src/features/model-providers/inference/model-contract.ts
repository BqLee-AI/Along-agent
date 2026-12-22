import type {
  ContextPolicy,
  HarnessContextMeasurement,
  HarnessModelInput,
  HarnessModelStep,
  HarnessTool,
} from '@along/contracts';
import type { AuthorizeDispatch } from '../outbound/outbound.js';
import type { ReportedModelUsage } from './model-stream.js';

// Additional provider metadata is in-process telemetry, not a native wire field.
export const reportedModelUsage = new WeakMap<
  Extract<HarnessModelStep, { type: 'complete' | 'failed' }>,
  ReportedModelUsage
>();

/** Keep provider HTTP status on in-process failed steps, never on native wire frames. */
export const upstreamModelStatuses = new WeakMap<
  Extract<HarnessModelStep, { type: 'failed' }>,
  number
>();

// The trusted runtime computes this option from the final offered catalog.
// Non-agent consumers (e.g. compact and probe) keep the single-call default.
type ProviderOptions = { reasoning_effort?: 'none'; parallel_tool_calls?: boolean };

export type ModelStepTransport = (
  request: HarnessModelInput & ProviderOptions & { type: 'model' },
  tools: readonly HarnessTool[],
  signal: AbortSignal,
  authorizeDispatch?: AuthorizeDispatch,
) => AsyncGenerator<HarnessModelStep, void, unknown>;

export type ModelContextMeasurement = (
  request: HarnessModelInput & ProviderOptions & { type: 'measure_context' },
  tools: readonly HarnessTool[],
  policy: ContextPolicy,
) => HarnessContextMeasurement | Promise<HarnessContextMeasurement>;

/** An adapter must enforce outbound policy and measure its actual serialized request. */
export type ModelTransportFactory = (
  config: {
    base_url: string;
    api_key: string | null;
    model_id: string;
    image_input?: boolean | null;
  },
  diagnostic?: { runId: string; attemptId: string; operation: 'compact' | 'model' },
) => Promise<{ model: ModelStepTransport; measure: ModelContextMeasurement }>;
