import {
  ProviderRealtimeTestResultSchema,
  type ModelSelection,
  type ProviderModelContextWindowSchema,
  type ProviderRealtimeProtocol,
  type ProviderRealtimeTest,
  type ProviderUpdate as SharedProviderUpdate,
  type ProviderView,
} from '@along/contracts';
import { z } from 'zod';
import { readEnvelope, readWriteOptions } from '@/shared/http/client';
import { api, type ApiClient, type EdenData } from '@/shared/http/eden';

type ProviderRoutes = ApiClient['api']['v1']['model-providers'];
type ProviderById = ReturnType<ProviderRoutes>;

export type Provider = ProviderView;
export type Selection = ModelSelection;
export type RealtimeProtocol = ProviderRealtimeProtocol;
export type RealtimeTestDraft = ProviderRealtimeTest;
export type RealtimeTestResult = z.infer<typeof ProviderRealtimeTestResultSchema>;
export type ProviderList = EdenData<ProviderRoutes['get']>;
export type TestResult = EdenData<ProviderById['actions']['test']['post']>;
export type ProviderUpdate = SharedProviderUpdate;
export type Credential = NonNullable<ProviderUpdate['credential']>;
export type Draft = { base_url: string; credential: Credential };
const ConnectionResultSchema = z.object({ status: z.literal('passed'), latency_ms: z.number() });
export type ConnectionResult = z.infer<typeof ConnectionResultSchema>;
export type ModelSettings = Required<
  Omit<z.infer<typeof ProviderModelContextWindowSchema>, 'model_id'>
>;

const csrfOptions = () => readWriteOptions(undefined, { requireToken: true });
const byId = (id: string) => api.api.v1['model-providers']({ id: encodeURIComponent(id) });

export const listModelProviders = async (): Promise<ProviderList> =>
  readEnvelope(await api.api.v1['model-providers'].get());

export const updateProvider = async (id: string, body: ProviderUpdate): Promise<Provider> =>
  readEnvelope(await byId(id).actions.update.post(body, await csrfOptions()));

export const createProvider = async (name: string): Promise<Provider> =>
  readEnvelope(await api.api.v1['model-providers'].post({ name }, await csrfOptions()));

export const deleteProvider = async (id: string) =>
  readEnvelope(await byId(id).actions.delete.post({}, await csrfOptions()));

export const syncModels = async (id: string) =>
  readEnvelope(await byId(id).models.actions.sync.post({}, await csrfOptions()));

export const addModel = async (id: string, model_id: string, settings: ModelSettings) =>
  readEnvelope(await byId(id).models.post({ model_id, ...settings }, await csrfOptions()));

export const updateModelSettings = async (id: string, model_id: string, settings: ModelSettings) =>
  readEnvelope(
    await byId(id).models.actions['context-window'].post(
      { model_id, ...settings },
      await csrfOptions(),
    ),
  );

export const removeModel = async (id: string, model_id: string) =>
  readEnvelope(await byId(id).models.actions.remove.post({ model_id }, await csrfOptions()));

export const testConnection = async (id: string, draft: Draft): Promise<ConnectionResult> =>
  ConnectionResultSchema.parse(
    await readEnvelope(await byId(id).actions['test-connection'].post(draft, await csrfOptions())),
  );

export const testRealtime = async (
  id: string,
  draft: RealtimeTestDraft,
): Promise<RealtimeTestResult> =>
  ProviderRealtimeTestResultSchema.parse(
    await readEnvelope(await byId(id).actions['test-realtime'].post(draft, await csrfOptions())),
  );

export const testModel = async (
  id: string,
  draft: Draft & { model_id: string },
): Promise<TestResult> =>
  readEnvelope(await byId(id).actions.test.post(draft, await csrfOptions()));

export const setDefault = async (id: string, model_id: string | null): Promise<Provider> =>
  readEnvelope(await byId(id).actions['default-model'].post({ model_id }, await csrfOptions()));
