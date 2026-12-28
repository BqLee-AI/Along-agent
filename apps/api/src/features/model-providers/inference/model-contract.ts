import type {
  ContextPolicy,
  HarnessContextMeasurement,
  HarnessModelInput,
  HarnessModelStep,
  HarnessTool,
} from '../../../platform/harness-contracts';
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

/** Ephemeral in-memory image attachment part resolved by reference for the current turn only. */
export interface InMemoryImagePart {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  /** Base64-encoded normalized image bytes (<= 512 KiB raw); never persisted to DB or snapshot. */
  data: string;
  filename?: string;
}

/** Single-use ephemeral chart part linked to a sandbox_run artifact (never saved to DB/snapshot). */
export interface InMemoryChartImagePart extends InMemoryImagePart {
  artifactId: string;
  invocationId: string;
}

/** Single-use ephemeral redacted browser screenshot for the current model step only (never saved to DB/snapshot). */
export interface InMemoryBrowserImagePart extends InMemoryImagePart {
  invocationId: string;
  redacted?: boolean;
  som?: boolean;
}

/**
 * Ephemeral in-memory desktop observation screenshot kept only in the 2-frame
 * sliding window (never persisted to PG, desktop_action_events, or snapshot v4).
 */
export interface InMemoryDesktopImagePart extends InMemoryImagePart {
  invocationId: string;
  captureId: string;
  displayId: string;
  foregroundApp: string;
  foregroundTitle: string;
}

// The trusted runtime computes parallel_tool_calls from the final offered catalog.
// Non-agent consumers (e.g. compact and probe) keep the single-call default.
type ProviderOptions = {
  reasoning_effort?: 'none';
  parallel_tool_calls?: boolean;
  turnImages?: readonly InMemoryImagePart[];
  turnImagesMessageIndex?: number;
  chartImage?: InMemoryChartImagePart;
  browserImage?: InMemoryBrowserImagePart;
  desktopImages?: readonly InMemoryDesktopImagePart[];
};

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
