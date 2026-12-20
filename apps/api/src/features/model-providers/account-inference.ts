import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AccountInferenceFeatureSource } from '@along/contracts';
import { withOwnerTransaction } from '../../db/transaction.js';
import { isActiveOwner } from '../identity/public.js';
import {
  BackgroundPausedError,
  isBackgroundOpportunitySkipped,
  requireBackgroundRunning,
} from '../oversight/public.js';
import {
  forbidden,
  stateConflict,
  UpstreamHttpError,
  validationError,
} from '../../platform/errors.js';
import { credentialKey, decryptCredential } from './configuration/crypto.js';
import {
  reportedModelUsage,
  upstreamModelStatuses,
  type ModelTransportFactory,
} from './inference/model-contract.js';
import type { ReportedModelUsage } from './inference/model-stream.js';
import { createUserModelTransport } from './inference/model-transport.js';
import { lockOwner, resolveSelection, type ResolvedSelection } from './run-binding.js';
import { dispatchAccountModel } from './account-dispatch.js';

/** A destination approved for this use, not a reference to the account's mutable default. */
export type AccountInferenceBinding = Pick<
  ResolvedSelection,
  'provider_id' | 'model_id' | 'version_id'
>;
export interface AccountInferenceInput {
  ownerId: string;
  binding: AccountInferenceBinding;
  purpose: 'memory' | 'service' | 'opening';
  featureSource?: AccountInferenceFeatureSource;
  system: string;
  material: string;
  shortOutput?: boolean;
  authorize: (client: PoolClient) => Promise<void>;
  signal?: AbortSignal;
}
type DeferredAccountInferenceInput = Omit<AccountInferenceInput, 'material'> & {
  maxMaterialBytes: number;
  prepare: () => Promise<string>;
};

// Users configure their own model providers, so background inference records usage in
// account_inference_calls without enforcing a hardcoded daily call or token cap.
const OUTPUT_LIMIT = 2048;
// A service assessment may return a cited draft as well as the decisions about it.
const SERVICE_OUTPUT_LIMIT = 4096;

function backgroundReasoningEffort(
  input: Pick<AccountInferenceInput, 'binding' | 'purpose'>,
  baseUrl: string,
): 'none' | undefined {
  const origins = process.env.MODEL_PROVIDER_BACKGROUND_NO_REASONING_ORIGINS;
  if (
    !origins ||
    input.binding.model_id !== 'deepseek-v4.1-flash' ||
    (input.purpose !== 'service' && input.purpose !== 'memory')
  )
    return undefined;
  const endpoint = new URL(baseUrl);
  if (
    endpoint.protocol === 'https:' &&
    origins.split(',').some((origin) => origin.trim() === endpoint.origin)
  )
    return 'none';
}

export function requestAccountInference(
  pool: Pool,
  input: AccountInferenceInput,
  factory?: ModelTransportFactory,
): Promise<string> {
  return runAccountInference(pool, input, factory);
}

export function requestDeferredAccountInference(
  pool: Pool,
  input: DeferredAccountInferenceInput,
  factory?: ModelTransportFactory,
): Promise<string> {
  return runAccountInference(pool, input, factory);
}

async function runAccountInference(
  pool: Pool,
  input: AccountInferenceInput | DeferredAccountInferenceInput,
  factory: ModelTransportFactory = createUserModelTransport,
): Promise<string> {
  const { ownerId, binding, system } = input;
  const timeoutMs = input.purpose === 'service' ? 65_000 : 45_000;
  const signal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  const materialLimit =
    'prepare' in input ? input.maxMaterialBytes : Buffer.byteLength(input.material);
  const bytes = Buffer.byteLength(system) + materialLimit;
  if (
    !Number.isSafeInteger(materialLimit) ||
    materialLimit < 1 ||
    bytes > 80 * 1024 ||
    ('material' in input && !input.material.trim())
  )
    throw validationError('background input size exceeds limit');
  const id = randomUUID();
  async function authorize(client: PoolClient, since?: Date) {
    signal.throwIfAborted();
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    await lockOwner(client, ownerId);
    // A foreground request to open a Bot is not a scheduled background opportunity.
    if (input.purpose !== 'opening') {
      if (since) {
        if (await isBackgroundOpportunitySkipped(client, ownerId, since))
          throw new BackgroundPausedError();
      } else {
        await requireBackgroundRunning(client, ownerId);
      }
    }
    // Let the feature classify withdrawal of its concrete grant before model
    // selection can report an unrelated configuration conflict for that grant.
    await input.authorize(client);
    const selected = await resolveSelection(client, ownerId, binding);
    if (selected.version_id !== binding.version_id)
      throw stateConflict('model destination changed');
    return selected;
  }
  const { cap, config, startedAt } = await withOwnerTransaction(pool, ownerId, async (client) => {
    const selected = await authorize(client);
    const availableOutput =
      selected.context_window_tokens === null
        ? SERVICE_OUTPUT_LIMIT
        : selected.context_window_tokens - Math.ceil(bytes / 3) - 128;
    const outputLimit =
      input.purpose === 'service' && !input.shortOutput
        ? Math.max(OUTPUT_LIMIT, Math.min(SERVICE_OUTPUT_LIMIT, availableOutput))
        : OUTPUT_LIMIT;
    const cap = Math.min(outputLimit, selected.max_output_tokens ?? outputLimit);
    // Conservative UTF-8 reserve rather than a claimed provider tokenizer. Actual
    // reported total usage replaces it after completion when available.
    const reserve = bytes + cap + 128;
    if (
      selected.context_window_tokens !== null &&
      Math.ceil(bytes / 3) + cap + 128 > selected.context_window_tokens
    )
      throw stateConflict('background model context limit');
    const { rows } = await client.query<{ base_url: string; credential_ciphertext: string | null }>(
      `SELECT base_url,credential_ciphertext FROM model_provider_versions
       WHERE owner_id=$1 AND id=$2 AND provider_id=$3 AND revoked_at IS NULL FOR SHARE`,
      [ownerId, binding.version_id, binding.provider_id],
    );
    const version = rows[0];
    if (!version) throw stateConflict('model destination unavailable');
    const {
      rows: [reservation],
    } = await client.query<{ started_at: Date }>(
      `INSERT INTO account_inference_calls(id,owner_id,provider_version_id,purpose,charged_tokens,started_at,model_id,feature_source)
       VALUES ($1,$2,$3,$4,$5,clock_timestamp(),$6,$7) RETURNING started_at`,
      [
        id,
        ownerId,
        binding.version_id,
        input.purpose,
        reserve,
        binding.model_id,
        input.featureSource ?? null,
      ],
    );
    return {
      cap,
      startedAt: reservation!.started_at,
      config: {
        base_url: version.base_url,
        model_id: binding.model_id,
        api_key: version.credential_ciphertext
          ? decryptCredential(
              credentialKey(),
              ownerId,
              binding.provider_id,
              version.credential_ciphertext,
            )
          : null,
      },
    };
  });
  let dispatched = false;
  let admissionDenied: { error: unknown } | undefined;
  let actual: ReportedModelUsage | null = null;
  try {
    // A standing check must not touch private sources before it has won the
    // shared account budget. Its bounded material reservation precedes all I/O.
    const material = 'prepare' in input ? await input.prepare() : input.material;
    signal.throwIfAborted();
    if (!material.trim() || Buffer.byteLength(material) > materialLimit)
      throw validationError('background input size exceeds limit');
    const { model } = await factory(config);
    const reasoningEffort = backgroundReasoningEffort(input, config.base_url);
    const stream = model(
      {
        type: 'model',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: material },
        ],
        remaining_tokens: null,
        max_output_tokens: cap,
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      },
      [],
      signal,
      async (enqueue) => {
        // The reservation is already durable. Recheck the live grant while enqueueing,
        // not just before DNS or while processing the eventual result.
        await dispatchAccountModel(
          pool,
          ownerId,
          async (client) => {
            try {
              await authorize(client, startedAt);
            } catch (error) {
              // The SDK serializes errors into failure steps; preserve the
              // local gate's decision without conflating it with provider failure.
              admissionDenied = { error };
              throw error;
            }
            signal.throwIfAborted();
            if (dispatched) throw stateConflict('duplicate background dispatch');
            // A crash between the committed permit and recording the enqueue
            // leaves dispatch unknown, not a counted call or a known zero.
            await client.query(
              `UPDATE account_inference_calls SET dispatched=NULL,dispatched_at=clock_timestamp() WHERE id=$1`,
              [id],
            );
          },
          () => {
            signal.throwIfAborted();
            enqueue();
            dispatched = true;
          },
        );
        await withOwnerTransaction(pool, ownerId, (client) =>
          client.query('UPDATE account_inference_calls SET dispatched=true WHERE id=$1', [id]),
        );
      },
    );
    let result: string | null = null;
    for await (const step of stream) {
      if (step.type === 'complete' || step.type === 'failed')
        actual =
          reportedModelUsage.get(step) ??
          (step.type === 'complete' ? step.reply.usage : step.usage);
      signal.throwIfAborted();
      if (step.type === 'failed') {
        if (admissionDenied) throw admissionDenied.error;
        const error = stateConflict('background model request failed');
        const status = upstreamModelStatuses.get(step);
        if (status !== undefined)
          Object.defineProperty(error, 'cause', { value: new UpstreamHttpError(status) });
        throw error;
      }
      if (step.type !== 'complete') continue;
      const { content, tool_calls } = step.reply.message;
      if (
        result !== null ||
        !content?.trim() ||
        tool_calls.length ||
        Buffer.byteLength(content) > 64 * 1024
      )
        throw stateConflict('invalid background model response');
      result = content;
    }
    if (!dispatched || result === null) throw stateConflict('incomplete background model response');
    await withOwnerTransaction(pool, ownerId, (client) => authorize(client, startedAt));
    return result;
  } finally {
    // Telemetry only: never persist prompts, generated text or credentials.
    const total = dispatched ? (actual?.total_tokens ?? null) : null;
    const prompt = dispatched ? (actual?.prompt_tokens ?? null) : null;
    const completion = dispatched ? (actual?.completion_tokens ?? null) : null;
    if (!dispatched || total !== null || prompt !== null || completion !== null)
      await withOwnerTransaction(pool, ownerId, (client) =>
        client.query(
          `UPDATE account_inference_calls
           SET charged_tokens=CASE WHEN $5 THEN COALESCE($2,charged_tokens) ELSE 0 END,
               actual_tokens=$2,prompt_tokens=$3,completion_tokens=$4,dispatched=$5 WHERE id=$1`,
          [id, total, prompt, completion, dispatched],
        ),
      );
  }
}
