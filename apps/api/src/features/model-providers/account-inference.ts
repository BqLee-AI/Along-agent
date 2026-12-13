import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { isActiveOwner } from '../identity/public.js';
import {
  BackgroundPausedError,
  isBackgroundOpportunitySkipped,
  requireBackgroundRunning,
} from '../oversight/public.js';
import {
  ApplicationError,
  forbidden,
  stateConflict,
  validationError,
} from '../../platform/errors.js';
import { credentialKey, decryptCredential } from './configuration/crypto.js';
import type { ModelTransportFactory } from './inference/model-contract.js';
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

// Shared by all background features, independent of any chat Run. Unknown usage retains
// the full reservation so a crash or a stream that loses its last frame cannot buy free retries.
export const DAILY_TOKENS = 120_000;
export const DAILY_CALLS = 64;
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
  const { cap, config, startedAt } = await withTransaction(pool, async (client) => {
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
    // Conservative UTF-8 charge rather than a claimed provider tokenizer. Actual reported
    // usage replaces it after completion; the per-call quota also bounds tiny requests.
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
    const usage = await client.query<{ tokens: number; calls: number }>(
      `SELECT coalesce(sum(charged_tokens),0)::float8 AS tokens,count(*)::int AS calls
       FROM account_inference_calls WHERE owner_id=$1 AND started_at>=date_trunc('day',now(),'UTC')`,
      [ownerId],
    );
    if (usage.rows[0]!.tokens + reserve > DAILY_TOKENS || usage.rows[0]!.calls >= DAILY_CALLS)
      throw new ApplicationError(
        429,
        'BUDGET_EXCEEDED',
        'account background inference budget exhausted',
      );
    const {
      rows: [reservation],
    } = await client.query<{ started_at: Date }>(
      `INSERT INTO account_inference_calls(id,owner_id,provider_version_id,purpose,charged_tokens,started_at)
       VALUES ($1,$2,$3,$4,$5,clock_timestamp()) RETURNING started_at`,
      [id, ownerId, binding.version_id, input.purpose, reserve],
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
  let actual: number | null = null;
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
        await pool.query('UPDATE account_inference_calls SET dispatched=true WHERE id=$1', [id]);
      },
    );
    let result: string | null = null;
    for await (const step of stream) {
      signal.throwIfAborted();
      if (step.type === 'failed') {
        actual = step.usage?.total_tokens ?? null;
        if (admissionDenied) throw admissionDenied.error;
        throw stateConflict('background model request failed');
      }
      if (step.type !== 'complete') continue;
      actual = step.reply.usage?.total_tokens ?? null;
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
    await withTransaction(pool, (client) => authorize(client, startedAt));
    return result;
  } finally {
    // Never persist prompts, generated text or credentials in the usage ledger.
    if (!dispatched || actual !== null)
      await pool.query(
        `UPDATE account_inference_calls SET charged_tokens=$2,actual_tokens=$3,dispatched=$4 WHERE id=$1`,
        [id, dispatched ? actual : 0, dispatched ? actual : null, dispatched],
      );
  }
}
