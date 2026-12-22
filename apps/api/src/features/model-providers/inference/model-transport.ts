import { ATTACHMENT_IMAGE_ESTIMATED_TOKENS } from '@along/contracts';
import type { ModelTransportFactory } from './model-contract.js';
import { createConfiguredSdkStep } from './sdk-step.js';
import { measureSdkContext } from './sdk-context.js';
import { outboundFetch } from '../outbound/outbound.js';

// A heuristic over the serialized request, not a provider tokenizer or usage.
export const ESTIMATED_METER_REVISION = 'openai-json-utf8-estimate/1';

/** The selected version is the only model source for Run and probe calls. */
export const createUserModelTransport: ModelTransportFactory = async (config, diagnostic) => ({
  model: createConfiguredSdkStep(
    {
      baseUrl: config.base_url,
      model: config.model_id,
      browserImages: config.image_input === true,
      ...(config.api_key === null ? {} : { apiKey: config.api_key }),
      ...(diagnostic ? { diagnostic } : {}),
    },
    outboundFetch,
  ),
  measure: async (request, tools, policy) => {
    if (policy.model_binding.model !== config.model_id) {
      throw new Error('model measurement binding mismatch');
    }
    return measureSdkContext(
      request,
      tools,
      policy,
      (body, _policy, images) => {
        if (policy.meter_revision !== ESTIMATED_METER_REVISION) {
          return { quality: 'unavailable', input_tokens: null, meter_revision: 'unavailable/1' };
        }
        const imageCount = images?.imageCount ?? 0;
        const textBytes = Math.max(
          0,
          Buffer.byteLength(body, 'utf8') - (images?.imageBase64Bytes ?? 0),
        );
        return {
          quality: 'estimated',
          input_tokens: Math.ceil(textBytes / 3) + imageCount * ATTACHMENT_IMAGE_ESTIMATED_TOKENS,
          meter_revision: ESTIMATED_METER_REVISION,
        };
      },
      config.image_input === true,
    );
  },
});
