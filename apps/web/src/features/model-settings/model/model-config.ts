import type {
  Provider as ApiProvider,
  RealtimeProtocol,
  Selection,
  TestResult,
} from './http-gateway';
import { providerPresets } from './provider-presets';

export interface Provider {
  id: string;
  name: string;
  enabled: boolean;
  apiHost: string;
  hasApiKey: boolean;
  models: string[];
  defaultModelId: string | null;
  modelContextWindows: Record<string, number | null>;
  modelParameters: NonNullable<ApiProvider['model_parameters']>;
  realtimeProtocol: RealtimeProtocol;
  realtimeWsUrl: string | null;
  realtimeModel: string | null;
}

export interface ProviderDraft {
  apiHost: string;
  apiKey: string;
  credentialAction: 'keep' | 'replace' | 'clear';
  realtimeProtocol: RealtimeProtocol;
  realtimeWsUrl: string;
  realtimeModel: string;
}
export type DraftField = keyof ProviderDraft;
export type DraftErrors = Partial<Record<DraftField, string>>;
export type DefaultSelection = Selection | null;

export function draftFrom(provider: Provider | null): ProviderDraft {
  const preset = providerPresets.find((item) => item.name === provider?.name);
  return {
    apiHost: provider?.apiHost || (!provider?.hasApiKey ? (preset?.apiHost ?? '') : ''),
    apiKey: '',
    credentialAction: 'keep',
    realtimeProtocol: provider?.realtimeProtocol ?? 'none',
    realtimeWsUrl: provider?.realtimeWsUrl ?? '',
    realtimeModel: provider?.realtimeModel ?? '',
  };
}
type ProviderAddress = Pick<Provider, 'apiHost'> | Pick<ApiProvider, 'base_url'>;

export function isConfigured<T extends ProviderAddress>(provider: T): boolean {
  return Boolean(('apiHost' in provider ? provider.apiHost : provider.base_url)?.trim());
}

// Local endpoints may be keyless. A null model checks the provider as a whole.
export function canSetDefault(
  provider: ProviderAddress & Pick<Provider, 'enabled' | 'models'>,
  modelId: string | null,
): boolean {
  return (
    provider.enabled &&
    isConfigured(provider) &&
    provider.models.length > 0 &&
    (modelId === null || provider.models.includes(modelId))
  );
}
export function selectionAfterDefaultChange(
  current: DefaultSelection,
  providerId: string,
  modelId: string | null,
): DefaultSelection {
  return modelId !== null
    ? { provider_id: providerId, model_id: modelId }
    : current?.provider_id === providerId
      ? null
      : current;
}
export function validateDraft(draft: ProviderDraft, saved: Provider | null): DraftErrors {
  const errors: DraftErrors = {};
  const apiHostChanged = draft.apiHost.trim() !== (saved?.apiHost ?? '');
  const realtimeWsUrlTrimmed = draft.realtimeWsUrl.trim();
  const realtimeWsUrlChanged = realtimeWsUrlTrimmed !== (saved?.realtimeWsUrl ?? '');
  if (
    (apiHostChanged || realtimeWsUrlChanged) &&
    saved?.hasApiKey &&
    draft.credentialAction === 'keep'
  )
    errors.apiKey = '地址已更改，请替换或清除密钥，不能沿用旧地址的密钥。';
  else if (draft.credentialAction === 'replace' && !draft.apiKey)
    errors.apiKey = '请输入用于替换的密钥。';
  if (realtimeWsUrlTrimmed && !/^wss?:\/\//i.test(realtimeWsUrlTrimmed))
    errors.realtimeWsUrl = '实时 WebSocket 地址须以 wss:// 或 ws:// 开头。';
  return errors;
}
export function isDirty(draft: ProviderDraft, saved: Provider | null): boolean {
  return (
    draft.apiHost.trim() !== (saved?.apiHost ?? '') ||
    draft.credentialAction !== 'keep' ||
    draft.realtimeProtocol !== (saved?.realtimeProtocol ?? 'none') ||
    draft.realtimeWsUrl.trim() !== (saved?.realtimeWsUrl ?? '') ||
    draft.realtimeModel.trim() !== (saved?.realtimeModel ?? '')
  );
}
export function validateModelId(modelId: string, provider: Provider): string | null {
  const id = modelId.trim();
  if (!id) return '请填写模型 ID。';
  if (provider.models.includes(id)) return '这个模型已经在列表里了。';
  return null;
}
export function groupModels(provider: Provider): { group: string; models: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const id of provider.models) {
    const slash = id.indexOf('/');
    const group = slash > 0 ? id.slice(0, slash) : provider.name;
    const models = groups.get(group) ?? [];
    models.push(id);
    groups.set(group, models);
  }
  return [...groups].map(([group, models]) => ({ group, models }));
}
export function modelLabel(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash > 0 ? modelId.slice(slash + 1) : modelId;
}

export function describeModelTest(result?: TestResult) {
  const entries = [
    ['文本流', result?.text_stream],
    ['工具往返', result?.tool_round_trip],
    ['用量（usage）', result?.usage],
  ] as const;
  return entries.map(([label, check]) => {
    const verdict =
      check?.status === 'passed' ? '通过' : check?.status === 'failed' ? '失败' : '未测';
    return `${label}：${verdict}${check?.latency_ms == null ? '' : ` ${check.latency_ms} ms`}`;
  });
}
