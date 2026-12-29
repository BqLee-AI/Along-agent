import type { LanguageModelV2Usage } from '@ai-sdk/provider';
import {
  HARNESS_MAX_FRAME_BYTES,
  HARNESS_MAX_MULTIMODAL_HTTP_BYTES,
  HarnessModelReplySchema,
} from '../../../platform/harness-contracts';
import { ApplicationError } from '../../../platform/errors.js';
import { OutboundError, type AuthorizeDispatch } from '../outbound/outbound.js';
import {
  reportedModelUsage,
  upstreamModelStatuses,
  type ModelStepTransport,
  type ReportedModelUsage,
} from './model-contract.js';
import { createSdkModel, sdkCallOptionsWithMeta, type SdkFetch } from './sdk-context.js';

export const DEFAULT_STEP_IDLE_TIMEOUT_MS = 60_000;

export interface SdkStepConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  browserImages?: boolean;
  idleTimeoutMs?: number;
  diagnostic?: { runId: string; attemptId: string; operation: 'compact' | 'model' };
}

/** Network executor that enqueues the serialized request within its dispatch guard, if provided. */
export type SdkStepNetwork = (
  ...args: [...Parameters<SdkFetch>, authorizeDispatch?: AuthorizeDispatch]
) => Promise<Response>;

class ModelUnavailableError extends ApplicationError {
  constructor(
    readonly reason: string,
    readonly status?: number,
  ) {
    super(503, 'HARNESS_UNAVAILABLE', 'harness model transport unavailable');
  }
}

class ModelProtocolError extends ApplicationError {
  constructor(readonly reason: string) {
    super(502, 'HARNESS_PROTOCOL_ERROR', 'invalid model response');
  }
}

const contextLimit = () =>
  new ApplicationError(400009, 'HARNESS_CONTEXT_LIMIT', 'harness model context capacity exceeded');

function extractUsage(u: LanguageModelV2Usage | undefined): ReportedModelUsage | null {
  if (!u) return null;
  const out: ReportedModelUsage = {};
  if (Number.isSafeInteger(u.inputTokens) && u.inputTokens! >= 0) out.prompt_tokens = u.inputTokens;
  if (Number.isSafeInteger(u.outputTokens) && u.outputTokens! >= 0)
    out.completion_tokens = u.outputTokens;
  if (Number.isSafeInteger(u.totalTokens) && u.totalTokens! >= 0) out.total_tokens = u.totalTokens;
  return Object.keys(out).length ? out : null;
}

const harnessUsage = (usage: ReportedModelUsage | null) =>
  usage?.total_tokens != null ? { total_tokens: usage.total_tokens } : null;

function outboundFailure(error: unknown): ModelUnavailableError | undefined {
  if (
    error instanceof OutboundError &&
    [
      'invalid_endpoint',
      'blocked_address',
      'timeout',
      'connection',
      'authentication',
      'unsupported',
      'incompatible',
    ].includes(error.category)
  ) {
    return new ModelUnavailableError(`outbound_${error.category}`);
  }
  return undefined;
}

// Only structured provider codes count as a capacity rejection.
async function isWindowRejection(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 413 && response.status !== 422) return false;
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 8192) return false;
      chunks.push(next.value);
    }
    const json = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    );
    return ['context_length_exceeded', 'context_window_exceeded'].includes(json?.error?.code);
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Requires the caller's guarded streaming network executor; never falls back to fetch. */
export function createConfiguredSdkStep(
  config: SdkStepConfig,
  network: SdkStepNetwork,
): ModelStepTransport {
  if (typeof network !== 'function') throw new TypeError('model network executor is required');
  const { baseUrl, model, apiKey, browserImages } = config;
  const diagnostic = config.diagnostic && { ...config.diagnostic };

  return async function* (request, tools, signal, authorizeDispatch) {
    if (request.remaining_tokens === 0)
      throw new ApplicationError(400008, 'BUDGET_EXCEEDED', 'harness token budget exhausted');

    const { options, imageMeta } = sdkCallOptionsWithMeta(request, tools, browserImages);
    const httpLimit =
      imageMeta.imageCount > 0 ? HARNESS_MAX_MULTIMODAL_HTTP_BYTES : HARNESS_MAX_FRAME_BYTES;

    let usage: ReportedModelUsage | null = null;
    let failure: ApplicationError | undefined;
    let finishReason: string | undefined;

    const idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_STEP_IDLE_TIMEOUT_MS;
    const transportAbort = new AbortController();
    const transportSignal = AbortSignal.any([signal, transportAbort.signal]);
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armIdleTimer = () => {
      clearIdleTimer();
      if (idleTimeoutMs <= 0 || !Number.isFinite(idleTimeoutMs)) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (!signal.aborted && !transportAbort.signal.aborted) {
          failure = new ModelUnavailableError('outbound_timeout');
          transportAbort.abort();
        }
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const fetcher: SdkFetch = async (url, init) => {
      try {
        if (typeof init?.body === 'string' && Buffer.byteLength(init.body, 'utf8') > httpLimit)
          throw contextLimit();
        transportSignal.throwIfAborted();
        const response = await network(
          url,
          { ...init, signal: transportSignal },
          authorizeDispatch,
        );
        if (!response.ok) {
          const capacity = await isWindowRejection(response);
          await response.body?.cancel().catch(() => undefined);
          throw capacity
            ? contextLimit()
            : new ModelUnavailableError('provider_http_error', response.status);
        }
        if (response.headers.get('content-type')?.split(';')[0]?.trim() !== 'text/event-stream') {
          await response.body?.cancel();
          throw new ModelProtocolError('response_not_event_stream');
        }
        return response;
      } catch (error) {
        if (!failure) {
          failure =
            error instanceof ApplicationError
              ? error
              : (outboundFailure(error) ?? new ModelUnavailableError('network_error'));
        }
        throw error;
      }
    };

    try {
      armIdleTimer();
      const sdk = createSdkModel(baseUrl, model, apiKey, fetcher, request.parallel_tool_calls);
      const result = await sdk.doStream({ ...options, abortSignal: transportSignal });
      const content: string[] = [];
      const calls: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }> = [];
      let hasContent = false;
      let finished = false;
      const reader = result.stream.getReader();
      try {
        while (true) {
          armIdleTimer();
          const next = await reader.read();
          clearIdleTimer();
          if (next.done) break;
          const part = next.value;
          if (signal.aborted) throw signal.reason;
          if (part.type === 'error') throw new ModelProtocolError('sdk_stream_error');
          if (part.type === 'text-delta') {
            hasContent = true;
            content.push(part.delta);
            for (let offset = 0; offset < part.delta.length;) {
              let end = Math.min(offset + 4000, part.delta.length);
              if (end < part.delta.length && /[\uD800-\uDBFF]/.test(part.delta[end - 1]!)) end--;
              const delta = part.delta.slice(offset, end);
              if (!delta.isWellFormed()) throw new ModelProtocolError('sdk_invalid_unicode');
              yield { type: 'delta', delta };
              offset = end;
            }
          }
          if (part.type === 'tool-call') {
            calls.push({
              id: part.toolCallId,
              type: 'function',
              function: { name: part.toolName, arguments: part.input },
            });
          }
          if (part.type === 'finish') {
            finished = true;
            finishReason = part.finishReason;
            usage = extractUsage(part.usage);
          }
        }
      } finally {
        clearIdleTimer();
        transportAbort.abort();
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }

      if (!finished) throw new ModelProtocolError('sdk_finish_missing');
      if (finishReason === 'length') throw contextLimit();
      if (finishReason === 'content-filter' || finishReason === 'error')
        throw new ModelProtocolError(`finish_${finishReason}`);
      if (finishReason === 'tool-calls' && calls.length === 0)
        throw new ModelProtocolError('tool_calls_missing');

      const parsed = HarnessModelReplySchema.safeParse({
        message: { content: hasContent ? content.join('') : null, tool_calls: calls },
        usage: harnessUsage(usage),
      });
      if (!parsed.success) throw new ModelProtocolError('sdk_reply_invalid');
      if (
        Buffer.byteLength(JSON.stringify({ type: 'complete', reply: parsed.data }), 'utf8') >
        HARNESS_MAX_FRAME_BYTES - 256
      )
        throw new ModelProtocolError('sdk_reply_too_large');

      const complete = { type: 'complete' as const, reply: parsed.data };
      if (usage) reportedModelUsage.set(complete, usage);
      yield complete;
    } catch (error) {
      clearIdleTimer();
      if (signal.aborted) throw error;
      const typed =
        failure ??
        (error instanceof ApplicationError
          ? error
          : (outboundFailure(error) ??
            outboundFailure((error as { cause?: unknown })?.cause) ??
            new ModelUnavailableError('sdk_error')));
      if (typed.errorCode === 'HARNESS_CONTEXT_LIMIT' && finishReason === 'length') {
        console.warn(
          JSON.stringify({
            event: 'MODEL_OUTPUT_LIMIT',
            max_output_tokens: request.max_output_tokens,
            ...(usage?.total_tokens == null ? {} : { usage_tokens: usage.total_tokens }),
            ...(diagnostic
              ? {
                  run_id: diagnostic.runId,
                  attempt_id: diagnostic.attemptId,
                  operation: diagnostic.operation,
                }
              : {}),
          }),
        );
      } else if (typed instanceof ModelProtocolError || typed instanceof ModelUnavailableError) {
        console.warn(
          JSON.stringify({
            event:
              typed instanceof ModelProtocolError
                ? 'MODEL_PROTOCOL_REJECTED'
                : 'MODEL_TRANSPORT_UNAVAILABLE',
            reason: typed.reason,
            ...(typed instanceof ModelUnavailableError && typed.status !== undefined
              ? { status: typed.status }
              : {}),
            ...(finishReason ? { finish_reason: finishReason } : {}),
            ...(diagnostic
              ? {
                  run_id: diagnostic.runId,
                  attempt_id: diagnostic.attemptId,
                  operation: diagnostic.operation,
                }
              : {}),
          }),
        );
      }
      const failed = {
        type: 'failed' as const,
        error: { code: typed.errorCode, message: typed.message },
        usage: harnessUsage(usage),
      };
      if (usage) reportedModelUsage.set(failed, usage);
      if (typed instanceof ModelUnavailableError && typed.status !== undefined)
        upstreamModelStatuses.set(failed, typed.status);
      yield failed;
    }
  };
}
