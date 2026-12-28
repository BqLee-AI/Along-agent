import {
  HARNESS_MAX_FRAME_BYTES,
  HarnessContextMeasurementSchema,
  type ContextPolicy,
} from '../../platform/harness-contracts';
import type {
  ModelStepTransport,
  ModelContextMeasurement,
} from '../../features/model-providers/public.js';
import { ApplicationError } from '../../platform/errors.js';
import {
  assembleCompact,
  compactModelInputSchema,
  interpretCompact,
  type CompactCandidates,
  type CompactCoverage,
  type CompactModelInput,
} from './compact-transform.js';

export interface CompactModelTransport {
  model: ModelStepTransport;
  measure: ModelContextMeasurement;
}
export type CompactModelResult =
  | {
      ok: true;
      text: string;
      coverage: CompactCoverage;
      candidates: CompactCandidates;
      usage: { total_tokens: number } | null;
      started: true;
    }
  | { ok: false; code: string; usage: { total_tokens: number } | null; started: boolean };

/**
 * Builds a separate, tool-free model call. The caller supplies the transport produced
 * from the Run's resolved frozen selection, never the current default. Eligibility
 * checks are short guarded operations, not transactions held across model I/O.
 * onStart must durably reserve the iteration in a short guarded transaction before
 * model I/O. The caller must account for every successful reservation (including
 * cancellation and null usage), and CAS/recheck eligibility, source ownership,
 * coverage, budget and cancellation at publication. Abort alone is not a fence.
 */
export async function requestCompactModel(
  input: CompactModelInput,
  transport: CompactModelTransport,
  signal: AbortSignal,
  assertEligible: () => Promise<void>,
  onStart: () => Promise<void>,
): Promise<CompactModelResult> {
  let started = false;
  let qualifying = false;
  let usage: { total_tokens: number } | null = null;
  const fail = (code: string): CompactModelResult => ({ ok: false, code, started, usage });
  const parsed = compactModelInputSchema.safeParse(input);
  if (!parsed.success) return fail('COMPACT_INVALID_INPUT');
  const frozen = parsed.data;
  if (frozen.policy.model_binding.model !== frozen.selectedModelId)
    return fail('COMPACT_MODEL_BINDING_MISMATCH');
  const b = frozen.budget;
  const remaining = b.tokensRemaining === null ? null : b.tokensRemaining - b.continuationTokens;
  try {
    if (signal.aborted) return fail('COMPACT_CANCELLED');
    const assembled = assembleCompact(frozen);
    if (assembled.status !== 'assembled') {
      return fail(
        assembled.status === 'context_limit'
          ? 'HARNESS_CONTEXT_LIMIT'
          : assembled.status === 'invalid_coverage'
            ? 'COMPACT_INVALID_COVERAGE'
            : 'BUDGET_EXCEEDED',
      );
    }
    const { coverage: all, request } = assembled;
    qualifying = true;
    await assertEligible();
    qualifying = false;
    if (signal.aborted) return fail('COMPACT_CANCELLED');
    const measurement = HarnessContextMeasurementSchema.parse(
      await transport.measure(
        { ...request, type: 'measure_context' },
        [],
        frozen.policy as ContextPolicy,
      ),
    );
    if (
      measurement.limit_reason === 'budget' ||
      (remaining !== null &&
        measurement.input_meter.input_tokens !== null &&
        measurement.input_meter.input_tokens + b.maxOutputTokens > remaining)
    )
      return fail('BUDGET_EXCEEDED');
    if (
      measurement.limit_reason ||
      measurement.output_ceiling < b.maxOutputTokens ||
      measurement.wire_bytes > HARNESS_MAX_FRAME_BYTES ||
      measurement.http_bytes > HARNESS_MAX_FRAME_BYTES
    )
      return fail('HARNESS_CONTEXT_LIMIT');
    qualifying = true;
    await assertEligible();
    qualifying = false;
    if (signal.aborted) return fail('COMPACT_CANCELLED');
    try {
      await onStart();
    } catch (error) {
      return fail(
        signal.aborted
          ? 'COMPACT_CANCELLED'
          : error instanceof ApplicationError
            ? error.errorCode
            : 'COMPACT_START_FAILED',
      );
    }
    started = true;
    if (signal.aborted) return fail('COMPACT_CANCELLED');
    let response: { value: unknown; bytes: number } | undefined;
    for await (const step of transport.model(request, [], signal)) {
      if (step.type === 'failed') {
        usage = step.usage;
        return fail(signal.aborted ? 'COMPACT_CANCELLED' : step.error.code);
      }
      if (step.type === 'complete') {
        usage = step.reply.usage;
        if (
          response !== undefined ||
          step.reply.message.tool_calls.length ||
          step.reply.message.content === null
        )
          return fail('COMPACT_INVALID_RESPONSE');
        // Decode before advancing the provider stream.
        try {
          response = {
            value: JSON.parse(step.reply.message.content) as unknown,
            bytes: Buffer.byteLength(step.reply.message.content, 'utf8'),
          };
        } catch {
          return fail('COMPACT_INVALID_RESPONSE');
        }
      }
    }
    if (signal.aborted) return fail('COMPACT_CANCELLED');
    if (!response) return fail('COMPACT_INVALID_RESPONSE');
    if (remaining !== null && usage !== null && usage.total_tokens > remaining)
      return fail('BUDGET_EXCEEDED');
    const result = interpretCompact({
      response: response.value,
      responseBytes: response.bytes,
      coverage: all,
      messages: frozen.messages,
    });
    if (result.status === 'candidate_encoding_failed') return fail('HARNESS_UNAVAILABLE');
    if (result.status !== 'interpreted') return fail('COMPACT_INVALID_RESPONSE');
    const candidates = result.candidates;
    qualifying = true;
    await assertEligible();
    qualifying = false;
    if (signal.aborted) return fail('COMPACT_CANCELLED');
    return { ok: true, text: result.text, coverage: all, candidates, usage, started: true };
  } catch (error) {
    return fail(
      signal.aborted
        ? 'COMPACT_CANCELLED'
        : qualifying
          ? 'COMPACT_NOT_ELIGIBLE'
          : error instanceof ApplicationError
            ? error.errorCode
            : 'HARNESS_UNAVAILABLE',
    );
  }
}
