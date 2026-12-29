'use client';

import type { ModelSelection } from '@along/contracts';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import { readMeFlags, readModelProviders } from '@/shared/http/read-queries';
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
  const meQuery = useAppQuery({
    queryKey: queryKeys.meFlags,
    queryFn: ({ signal }) => readMeFlags(signal),
    enabled,
    staleTime: 60_000,
  });
  const providersQuery = useAppQuery({
    queryKey: queryKeys.modelProviders,
    queryFn: ({ signal }) => readModelProviders(signal),
    enabled,
    staleTime: 60_000,
  });

  return {
    storageEnabled: enabled && meQuery.data?.storage_enabled === true,
    modelImageInput:
      enabled && providersQuery.isSuccess
        ? resolveModelImageInput(providersQuery.data, botModelSelection ?? null)
        : null,
  };
}
