import {
  ProviderListSchema,
  ProviderModelContextWindowSchema,
  ProviderRealtimeTestResultSchema,
  ProviderTestResultSchema,
  ProviderViewSchema,
  type ModelSelection,
  type ProviderRealtimeProtocol,
  type ProviderRealtimeTest,
  type ProviderUpdate as SharedProviderUpdate,
  type ProviderView,
} from '@along/contracts';
import { z } from 'zod';
import { readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';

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
const ConnectionResultSchema = z.object({ status: z.literal('passed'), latency_ms: z.number() });
export type ConnectionResult = z.infer<typeof ConnectionResultSchema>;
export type ModelSettings = Required<
  Omit<z.infer<typeof ProviderModelContextWindowSchema>, 'model_id'>
>;

async function csrfOptions() {
  const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get()));
  if (!me.csrf_token) throw new Error('当前会话没有 CSRF 凭据，请重新登录。');
  return writeOptions(me.csrf_token);
}
export async function listModelProviders() {
  return ProviderListSchema.parse(await readEnvelope(await api.api.v1['model-providers'].get()));
}
export async function updateProvider(id: string, body: ProviderUpdate) {
  return ProviderViewSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).actions.update.post(
        body,
        await csrfOptions(),
      ),
    ),
  );
}
export async function createProvider(name: string) {
  return ProviderViewSchema.parse(
    await readEnvelope(await api.api.v1['model-providers'].post({ name }, await csrfOptions())),
  );
}
export async function deleteProvider(id: string) {
  return z
    .object({ deleted: z.literal(true) })
    .parse(
      await readEnvelope(
        await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).actions.delete.post(
          {},
          await csrfOptions(),
        ),
      ),
    );
}
export async function syncModels(id: string) {
  return z.object({ provider: ProviderViewSchema, added_model_ids: z.array(z.string()) }).parse(
    await readEnvelope(
      await api.api.v1['model-providers']({
        id: encodeURIComponent(id),
      }).models.actions.sync.post({}, await csrfOptions()),
    ),
  );
}
export async function addModel(id: string, model_id: string, settings: ModelSettings) {
  return ProviderViewSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).models.post(
        { model_id, ...settings },
        await csrfOptions(),
      ),
    ),
  );
}
export async function updateModelSettings(id: string, model_id: string, settings: ModelSettings) {
  return ProviderViewSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).models.actions[
        'context-window'
      ].post({ model_id, ...settings }, await csrfOptions()),
    ),
  );
}
export async function removeModel(id: string, model_id: string) {
  return ProviderViewSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({
        id: encodeURIComponent(id),
      }).models.actions.remove.post({ model_id }, await csrfOptions()),
    ),
  );
}
export async function testConnection(id: string, draft: Draft) {
  return ConnectionResultSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).actions[
        'test-connection'
      ].post(draft, await csrfOptions()),
    ),
  );
}
export async function testRealtime(id: string, draft: RealtimeTestDraft) {
  return ProviderRealtimeTestResultSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).actions[
        'test-realtime'
      ].post(draft, await csrfOptions()),
    ),
  );
}
export async function testModel(id: string, draft: Draft & { model_id: string }) {
  return ProviderTestResultSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).actions.test.post(
        draft,
        await csrfOptions(),
      ),
    ),
  );
}
export async function setDefault(id: string, model_id: string | null) {
  return ProviderViewSchema.parse(
    await readEnvelope(
      await api.api.v1['model-providers']({ id: encodeURIComponent(id) }).actions[
        'default-model'
      ].post({ model_id }, await csrfOptions()),
    ),
  );
}
