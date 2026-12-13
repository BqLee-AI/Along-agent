import type {
  ContextPolicy,
  HarnessContextMeasurement,
  HarnessModelStep,
  HarnessRequest,
  HarnessTool,
} from '@along/contracts';
import type { AuthorizeDispatch } from '../outbound/outbound.js';

type ModelInput = Pick<
  Extract<HarnessRequest, { type: 'model' }>,
  'messages' | 'remaining_tokens' | 'max_output_tokens'
>;

export type ModelStepTransport = (
  request: ModelInput & { type: 'model'; reasoning_effort?: 'none' },
  tools: readonly HarnessTool[],
  signal: AbortSignal,
  authorizeDispatch?: AuthorizeDispatch,
) => AsyncGenerator<HarnessModelStep, void, unknown>;

export type ModelContextMeasurement = (
  request: ModelInput & { type: 'measure_context' },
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
