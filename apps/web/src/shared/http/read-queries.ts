import { ProviderListSchema } from '@along/contracts';
import type { z } from 'zod';
import { MeSchema } from '@/shared/session/identity';
import { readEnvelope } from './client';
import { api } from './eden';

export type ProviderList = z.infer<typeof ProviderListSchema>;

/**
 * Read-only capability flags from `/api/v1/me` (e.g. `interactive_browser_enabled`,
 * `storage_enabled`). Never use this cached query for CSRF tokens or owner-bound writes.
 */
export async function readMeFlags(signal?: AbortSignal) {
  const { storage_enabled, interactive_browser_enabled } = MeSchema.parse(
    await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })),
  );
  return { storage_enabled, interactive_browser_enabled };
}

export async function readModelProviders(signal?: AbortSignal): Promise<ProviderList> {
  return ProviderListSchema.parse(
    await readEnvelope(await api.api.v1['model-providers'].get({ fetch: { signal } })),
  );
}
