import type {
  ModelSelection,
  ProviderListSchema,
  ProviderModelContextWindowSchema,
  ProviderRealtimeProtocol,
  ProviderRealtimeTest,
  ProviderRealtimeTestResultSchema,
  ProviderTestResultSchema,
  ProviderUpdate as SharedProviderUpdate,
  ProviderView,
} from '@along/contracts';
import type { z } from 'zod';
import { csrfWriteOptions, readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';

export type Provider = ProviderView;
export type Selection = ModelSelection;
export type RealtimeProtocol = ProviderRealtimeProtocol;
export type RealtimeTestDraft = ProviderRealtimeTest;
export type RealtimeTestResult = z.infer<typeof ProviderRealtimeTestResultSchema>;
export type ProviderList = z.infer<typeof ProviderListSchema>;
export type TestResult = z.infer<typeof ProviderTestResultSchema>;
export type ProviderUpdate = SharedProviderUpdate;
export type Credential = NonNullable<ProviderUpdate['credential']>;
export type Draft = { base_url: string; credential: Credential };
export type ConnectionResult = { status: 'passed'; latency_ms: number };
export type ModelSettings = Required<
  Omit<z.infer<typeof ProviderModelContextWindowSchema>, 'model_id'>
>;

const provider = (id: string) => api.api.v1['model-providers']({ id: encodeURIComponent(id) });

export async function listModelProviders(): Promise<ProviderList> {
  return readEnvelope(await api.api.v1['model-providers'].get());
}
export async function updateProvider(id: string, body: ProviderUpdate): Promise<Provider> {
  return readEnvelope(await provider(id).actions.update.post(body, await csrfWriteOptions()));
}
export async function createProvider(name: string): Promise<Provider> {
  return readEnvelope(await api.api.v1['model-providers'].post({ name }, await csrfWriteOptions()));
}
export async function deleteProvider(id: string): Promise<{ deleted: true }> {
  return readEnvelope(await provider(id).actions.delete.post({}, await csrfWriteOptions()));
}
export async function syncModels(
  id: string,
): Promise<{ provider: Provider; added_model_ids: string[] }> {
  return readEnvelope(await provider(id).models.actions.sync.post({}, await csrfWriteOptions()));
}
export async function addModel(
  id: string,
  model_id: string,
  settings: ModelSettings,
): Promise<Provider> {
  return readEnvelope(
    await provider(id).models.post({ model_id, ...settings }, await csrfWriteOptions()),
  );
}
export async function updateModelSettings(
  id: string,
  model_id: string,
  settings: ModelSettings,
): Promise<Provider> {
  return readEnvelope(
    await provider(id).models.actions['context-window'].post(
      { model_id, ...settings },
      await csrfWriteOptions(),
    ),
  );
}
export async function removeModel(id: string, model_id: string): Promise<Provider> {
  return readEnvelope(
    await provider(id).models.actions.remove.post({ model_id }, await csrfWriteOptions()),
  );
}
export async function testConnection(id: string, draft: Draft): Promise<ConnectionResult> {
  return readEnvelope(
    await provider(id).actions['test-connection'].post(draft, await csrfWriteOptions()),
  );
}
export async function testRealtime(
  id: string,
  draft: RealtimeTestDraft,
): Promise<RealtimeTestResult> {
  return readEnvelope(
    await provider(id).actions['test-realtime'].post(draft, await csrfWriteOptions()),
  );
}
export async function testModel(
  id: string,
  draft: Draft & { model_id: string },
): Promise<TestResult> {
  return readEnvelope(await provider(id).actions.test.post(draft, await csrfWriteOptions()));
}
export async function setDefault(id: string, model_id: string | null): Promise<Provider> {
  return readEnvelope(
    await provider(id).actions['default-model'].post({ model_id }, await csrfWriteOptions()),
  );
}
