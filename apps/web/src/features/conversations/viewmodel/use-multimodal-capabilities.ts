'use client';

import { useEffect, useState } from 'react';
import { ProviderListSchema, type ModelSelection } from '@along/contracts';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';
import { resolveModelImageInput } from '@/features/model-settings/model/model-readiness';

export interface MultimodalCapabilities {
  storageEnabled: boolean;
  /** null = unknown/not declared, false = explicitly disabled, true = supports image input. */
  modelImageInput: boolean | null;
}

/**
 * Probe object storage availability and active model `image_input` capability for the composer.
 * Server admission remains the sole authoritative gate (503 NOT_READY / 422 UNSUPPORTED_MODALITY).
 */
export function useMultimodalCapabilities(
  botModelSelection: ModelSelection | null | undefined,
  enabled = true,
): MultimodalCapabilities {
  const [storageEnabled, setStorageEnabled] = useState(false);
  const [modelImageInput, setModelImageInput] = useState<boolean | null>(null);
  const selectionKey = botModelSelection
    ? `${botModelSelection.provider_id}:${botModelSelection.model_id}`
    : '';

  useEffect(() => {
    if (!enabled) {
      setStorageEnabled(false);
      setModelImageInput(null);
      return;
    }
    const controller = new AbortController();
    async function read() {
      const [meResult, providersResult] = await Promise.allSettled([
        api.api.v1.me
          .get({ fetch: { signal: controller.signal } })
          .then(async (res) => MeSchema.parse(await readEnvelope(res))),
        api.api.v1['model-providers']
          .get({ fetch: { signal: controller.signal } })
          .then(async (res) => ProviderListSchema.parse(await readEnvelope(res))),
      ]);
      if (controller.signal.aborted) return;
      if (meResult.status === 'fulfilled') {
        setStorageEnabled(meResult.value.storage_enabled === true);
      } else {
        setStorageEnabled(false);
      }
      if (providersResult.status === 'fulfilled') {
        setModelImageInput(
          resolveModelImageInput(providersResult.value, botModelSelection ?? null),
        );
      } else {
        setModelImageInput(null);
      }
    }
    void read();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, selectionKey]);

  return { storageEnabled: enabled && storageEnabled, modelImageInput };
}
