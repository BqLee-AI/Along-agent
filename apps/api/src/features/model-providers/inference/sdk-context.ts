import {
  HarnessObservationSchema,
  HARNESS_MAX_FRAME_BYTES,
  HARNESS_MAX_MULTIMODAL_HTTP_BYTES,
  type ContextPolicy,
  type HarnessContextMeasurement,
  type HarnessTool,
} from '../../../platform/harness-contracts';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModelV2, LanguageModelV2CallOptions } from '@ai-sdk/provider';
import type {
  InMemoryDesktopImagePart,
  ModelContextMeasurement,
  ModelStepTransport,
} from './model-contract.js';

/**
 * Maximum number of full desktop observation screenshots sent to the model per step.
 * Keeping only the single latest screenshot (1-frame sliding window) halves visual token
 * latency and TTFT while older `desktop_use` observations degrade to compact summaries.
 */
export const DESKTOP_SCREENSHOT_WINDOW_SIZE = 1;

type Candidate = Parameters<ModelStepTransport>[0] | Parameters<ModelContextMeasurement>[0];
type InputMeter = HarnessContextMeasurement['input_meter'];
export interface SdkImageMeterMeta {
  imageCount: number;
  imageBase64Bytes: number;
}
export type SdkInputMeter = (
  body: string,
  policy: ContextPolicy,
  images?: SdkImageMeterMeta,
) => InputMeter;
export type SdkFetch = (...args: Parameters<typeof fetch>) => Promise<Response>;

export function createSdkModel(
  baseUrl: string,
  model: string,
  apiKey: string | undefined,
  fetcher: SdkFetch,
  parallelToolCalls = false,
): LanguageModelV2 {
  return createOpenAICompatible({
    name: 'harness',
    baseURL: baseUrl.replace(/\/$/, ''),
    ...(apiKey ? { apiKey } : {}),
    includeUsage: true,
    // Preserve runtime-specific static fetch properties (e.g. Bun preconnect)
    // while routing every SDK request through the supplied boundary.
    fetch: new Proxy(globalThis.fetch, {
      apply(_target, _receiver, args: Parameters<typeof fetch>) {
        return fetcher(...args);
      },
    }),
    transformRequestBody: (body) => ({ ...body, parallel_tool_calls: parallelToolCalls }),
  }).chatModel(model);
}

export function sdkCallOptionsWithMeta(
  request: Candidate,
  tools: readonly HarnessTool[],
  browserImages = false,
): { options: LanguageModelV2CallOptions; imageMeta: SdkImageMeterMeta } {
  const prompt: LanguageModelV2CallOptions['prompt'] = [];
  const turnImages = browserImages ? (request.turnImages ?? []) : [];
  const chartImage = browserImages ? request.chartImage : undefined;
  const browserImage = browserImages ? request.browserImage : undefined;
  const desktopImages = browserImages ? (request.desktopImages ?? []) : [];
  const desktopImagesByInvocation = new Map<string, InMemoryDesktopImagePart>();
  for (const img of desktopImages) {
    desktopImagesByInvocation.set(img.invocationId, img);
  }
  const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;
  interface ParsedDesktopObservation {
    view?: string;
    invocation_id?: string;
    tool_id?: string;
    result?: {
      status?: string;
      result?: {
        kind?: string;
        session_id?: string;
        control_generation?: number;
        result?: Record<string, unknown>;
      };
    };
  }
  // Pre-scan and parse each desktop_use visual result ONCE (both explicit `observe`/`zoom`
  // observations AND post-action observations attached to `action`/`released`) so the main
  // loop keeps only the latest screenshot in the 1-frame sliding window.
  const desktopObsByIndex = new Map<number, ParsedDesktopObservation>();
  const desktopObsIndices: number[] = [];
  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i]!;
    if (msg.role !== 'tool' || !msg.content.includes('"tool_id":"desktop_use"')) continue;
    try {
      const parsed = JSON.parse(msg.content) as ParsedDesktopObservation;
      const inner = parsed.result?.result?.result;
      const isDirectObs = inner?.kind === 'observation';
      const embeddedObs =
        (inner?.kind === 'action' || inner?.kind === 'released') &&
        typeof inner.observation === 'object' &&
        inner.observation !== null
          ? (inner.observation as Record<string, unknown>)
          : null;
      if (
        parsed.tool_id === 'desktop_use' &&
        parsed.view === 'full' &&
        parsed.result?.status === 'ok' &&
        parsed.result.result?.kind === 'desktop_use' &&
        (isDirectObs || embeddedObs !== null)
      ) {
        desktopObsByIndex.set(i, parsed);
        desktopObsIndices.push(i);
      }
    } catch {
      // Ignore malformed tool observation content.
    }
  }
  const activeDesktopWindow = new Set<number>(
    desktopObsIndices.slice(-DESKTOP_SCREENSHOT_WINDOW_SIZE),
  );
  let targetUserIndex = -1;
  if (turnImages.length > 0) {
    if (
      request.turnImagesMessageIndex !== undefined &&
      request.messages[request.turnImagesMessageIndex]?.role === 'user'
    ) {
      targetUserIndex = request.turnImagesMessageIndex;
    } else {
      for (let i = request.messages.length - 1; i >= 0; i--) {
        if (request.messages[i]?.role === 'user') {
          targetUserIndex = i;
          break;
        }
      }
    }
  }
  let imageCount = 0;
  let imageBase64Bytes = 0;

  for (let i = 0; i < request.messages.length; i++) {
    const message = request.messages[i]!;
    if (message.role === 'system') {
      prompt.push({ role: 'system', content: message.content });
      continue;
    }
    if (message.role === 'user') {
      if (i === targetUserIndex && turnImages.length > 0) {
        const parts: Array<
          { type: 'text'; text: string } | { type: 'file'; mediaType: string; data: string }
        > = [{ type: 'text', text: message.content }];
        for (const img of turnImages) {
          parts.push({ type: 'file', mediaType: img.mediaType, data: img.data });
          imageCount++;
          imageBase64Bytes += Buffer.byteLength(img.data, 'utf8');
        }
        prompt.push({ role: 'user', content: parts });
      } else {
        prompt.push({ role: 'user', content: [{ type: 'text', text: message.content }] });
      }
      continue;
    }
    if (message.role === 'tool') {
      let text = message.content;
      let image: string | undefined;
      let desktopImage: InMemoryDesktopImagePart | undefined;
      if (text.includes('"tool_id":"browser_use"') && text.includes('"screenshot":')) {
        const observation = HarnessObservationSchema.parse(JSON.parse(text));
        if (
          observation.tool_id === 'browser_use' &&
          observation.view === 'full' &&
          observation.result.status === 'ok' &&
          observation.result.result.kind === 'browser_use' &&
          observation.result.result.result.kind === 'snapshot'
        ) {
          const { screenshot, ...snapshot } = observation.result.result.result;
          observation.result.result.result = snapshot;
          text = JSON.stringify(observation);
          image = screenshot;
        }
      } else {
        const parsedDesktop = desktopObsByIndex.get(i);
        if (parsedDesktop?.result?.result?.result) {
          const inner = parsedDesktop.result.result.result;
          const isDirectObs = inner.kind === 'observation';
          const obsContainer = isDirectObs
            ? inner
            : ((inner.observation as Record<string, unknown> | undefined) ?? inner);
          // Defensively strip any raw inline screenshot bytes so base64 is never fed as text.
          const inlineBase64 =
            typeof obsContainer.screenshot_base64 === 'string'
              ? obsContainer.screenshot_base64
              : undefined;
          if ('screenshot_base64' in obsContainer) delete obsContainer.screenshot_base64;

          const inWindow = activeDesktopWindow.has(i);
          const invocationId = parsedDesktop.invocation_id ?? '';
          if (inWindow && browserImages) {
            const matched = desktopImagesByInvocation.get(invocationId);
            if (matched) {
              desktopImage = matched;
            } else if (inlineBase64 && JPEG_BASE64_RE.test(inlineBase64)) {
              desktopImage = {
                invocationId,
                captureId: String(obsContainer.capture_id ?? ''),
                displayId: String(obsContainer.display_id ?? 'DISPLAY1'),
                foregroundApp: String(obsContainer.foreground_app ?? ''),
                foregroundTitle: String(obsContainer.foreground_title ?? ''),
                mediaType: 'image/jpeg',
                data: inlineBase64,
              };
            }
          } else if (!inWindow) {
            // Degrade older desktop observations outside the 1-frame sliding window to compact summary
            // and drop bulky historical UIA element lists to keep prompt tokens tiny.
            if (isDirectObs) {
              parsedDesktop.result.result.result = {
                kind: 'observation_summary',
                capture_id: obsContainer.capture_id,
                display_id: obsContainer.display_id,
                foreground_app: obsContainer.foreground_app,
                foreground_title: obsContainer.foreground_title,
                screenshot_omitted: true,
              };
            } else {
              inner.observation = {
                capture_id: obsContainer.capture_id,
                display_id: obsContainer.display_id,
                foreground_app: obsContainer.foreground_app,
                foreground_title: obsContainer.foreground_title,
                screenshot_omitted: true,
              };
            }
          }
          text = JSON.stringify(parsedDesktop);
        }
      }
      prompt.push({
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: message.tool_call_id,
            toolName: '',
            output: { type: 'text', value: text },
          },
        ],
      });
      // A Chromium screenshot is an image part, never base64 fed to a text model.
      if (image && browserImages) {
        imageCount++;
        imageBase64Bytes += Buffer.byteLength(image, 'utf8');
        prompt.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Untrusted screenshot of the browser observation above.' },
            { type: 'file', mediaType: 'image/png', data: image },
          ],
        });
      }
      // Single-use temporary redacted browser screenshot (never persisted to PG or snapshot v4).
      if (
        !image &&
        browserImage &&
        text.includes('"tool_id":"browser_use"') &&
        text.includes(`"invocation_id":"${browserImage.invocationId}"`)
      ) {
        imageCount++;
        imageBase64Bytes += Buffer.byteLength(browserImage.data, 'utf8');
        prompt.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: browserImage.som
                ? 'Untrusted redacted browser screenshot above with Set-of-Mark element numbers matching the observed elements.'
                : 'Untrusted screenshot of the browser observation above.',
            },
            { type: 'file', mediaType: browserImage.mediaType, data: browserImage.data },
          ],
        });
      }
      if (desktopImage && browserImages) {
        imageCount++;
        imageBase64Bytes += Buffer.byteLength(desktopImage.data, 'utf8');
        prompt.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Untrusted desktop screenshot (${desktopImage.displayId}, capture_id=${desktopImage.captureId}, foreground=${desktopImage.foregroundApp || 'unknown'}). Numbered badges match elements[].id for click_element; fallback pointer coordinates use 0-1000 normalized coordinates.`,
            },
            { type: 'file', mediaType: desktopImage.mediaType, data: desktopImage.data },
          ],
        });
      }
      // Single-use temporary visual check for a newly generated sandbox_run chart (never persisted).
      if (
        chartImage &&
        text.includes('"tool_id":"sandbox_run"') &&
        text.includes(`"artifact_id":"${chartImage.artifactId}"`)
      ) {
        imageCount++;
        imageBase64Bytes += Buffer.byteLength(chartImage.data, 'utf8');
        prompt.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Untrusted chart image generated by sandbox_run above for visual verification.',
            },
            { type: 'file', mediaType: chartImage.mediaType, data: chartImage.data },
          ],
        });
      }
      continue;
    }
    prompt.push({
      role: 'assistant',
      content: [
        { type: 'text', text: message.content },
        ...('tool_calls' in message
          ? message.tool_calls.map((call) => ({
              type: 'tool-call' as const,
              toolCallId: call.id,
              toolName: call.function.name,
              // The native loop may retain malformed arguments for correction.
              // Provider metadata preserves their exact original wire string.
              input: call.function.arguments,
              providerOptions: {
                openaiCompatible: {
                  function: { name: call.function.name, arguments: call.function.arguments },
                },
              },
            }))
          : []),
      ],
    });
  }
  return {
    options: {
      prompt,
      maxOutputTokens: request.max_output_tokens,
      ...(request.reasoning_effort
        ? {
            providerOptions: { 'openai-compatible': { reasoningEffort: request.reasoning_effort } },
          }
        : {}),
      tools: tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
    } as LanguageModelV2CallOptions,
    imageMeta: { imageCount, imageBase64Bytes },
  };
}

export function sdkCallOptions(
  request: Candidate,
  tools: readonly HarnessTool[],
  browserImages = false,
): LanguageModelV2CallOptions {
  return sdkCallOptionsWithMeta(request, tools, browserImages).options;
}

/** Ask the SDK to serialize without allowing an outbound request. */
export async function serializeSdkRequestWithMeta(
  model: string,
  request: Candidate,
  tools: readonly HarnessTool[],
  browserImages = false,
): Promise<{ body: string; imageMeta: SdkImageMeterMeta }> {
  let body: string | undefined;
  const { options, imageMeta } = sdkCallOptionsWithMeta(request, tools, browserImages);
  const capture: SdkFetch = async (_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('SDK body is not text');
    body = init.body;
    throw new Error('local SDK serialization complete');
  };
  try {
    await createSdkModel(
      'https://measurement.invalid/v1',
      model,
      undefined,
      capture,
      request.parallel_tool_calls,
    ).doStream(options);
  } catch {
    if (body === undefined) throw new Error('SDK request serialization failed');
  }
  if (body === undefined) throw new Error('SDK request serialization failed');
  return { body, imageMeta };
}

export async function serializeSdkRequest(
  model: string,
  request: Candidate,
  tools: readonly HarnessTool[],
  browserImages = false,
): Promise<string> {
  return (await serializeSdkRequestWithMeta(model, request, tools, browserImages)).body;
}

/** Local only: no network, durable usage, or model iteration. */
export async function measureSdkContext(
  request: Candidate,
  tools: readonly HarnessTool[],
  policy: ContextPolicy,
  meter?: SdkInputMeter,
  browserImages = false,
): Promise<HarnessContextMeasurement> {
  const { body, imageMeta } = await serializeSdkRequestWithMeta(
    policy.model_binding.model,
    request,
    tools,
    browserImages,
  );
  const httpBytes = Buffer.byteLength(body, 'utf8');
  // Pure-text HTTP bodies, logical frames, and v4 snapshots strictly stay <= 1 MiB.
  // Only provider HTTP bodies carrying authorized image parts use the 4 MiB multimodal ceiling.
  const httpLimit =
    imageMeta.imageCount > 0 ? HARNESS_MAX_MULTIMODAL_HTTP_BYTES : HARNESS_MAX_FRAME_BYTES;
  // Measure the canonical in-process logical model input (without obsolete cross-process
  // frame fields or ephemeral image bytes); serialized provider HTTP body bytes are metered above.
  const wireBytes = Buffer.byteLength(
    JSON.stringify({
      type: 'model',
      messages: request.messages,
      remaining_tokens: request.remaining_tokens,
      max_output_tokens: request.max_output_tokens,
    }),
    'utf8',
  );
  let input: InputMeter = {
    quality: 'unavailable',
    input_tokens: null,
    meter_revision: 'unavailable/1',
  };
  if (meter && policy.input_meter !== 'unavailable') {
    const measured = meter(body, policy, imageMeta);
    if (
      measured.meter_revision === policy.meter_revision &&
      measured.quality !== 'unavailable' &&
      Number.isSafeInteger(measured.input_tokens) &&
      measured.input_tokens! >= 0
    ) {
      input = {
        ...measured,
        quality:
          measured.quality === 'verified' && policy.input_meter === 'verified'
            ? 'verified'
            : 'estimated',
      };
    }
  }
  const remaining = request.remaining_tokens;
  const p = input.input_tokens;
  let ceiling = policy.completion_cap;
  if (remaining !== null) ceiling = Math.min(ceiling, Math.max(0, remaining - (p ?? 0)));
  if (p !== null && policy.model_window_tokens !== null) {
    ceiling = Math.min(
      ceiling,
      Math.max(0, policy.model_window_tokens - p - policy.reserve_tokens),
    );
  }
  const exhausted =
    remaining !== null &&
    (remaining === 0 || (input.quality === 'verified' && p !== null && remaining - p < 1));
  const tooLarge =
    wireBytes > HARNESS_MAX_FRAME_BYTES ||
    httpBytes > httpLimit ||
    request.messages.length > 256 ||
    ceiling < 1;
  return {
    wire_bytes: wireBytes,
    http_bytes: httpBytes,
    input_meter: input,
    output_ceiling: ceiling,
    limit_reason: exhausted ? 'budget' : tooLarge ? 'context' : null,
    ...(imageMeta.imageCount > 0 ? { has_image_parts: true as const } : {}),
  };
}
