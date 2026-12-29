import type { ProviderView } from '@along/contracts';
import type { Credential, RealtimeProtocol, Selection, TestResult } from './http-gateway';
import { providerPresets } from './provider-presets';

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

export function draftFrom(provider: ProviderView): ProviderDraft {
  return {
    apiHost:
      provider.base_url ||
      (!provider.has_api_key
        ? (providerPresets.find((item) => item.name === provider.name)?.apiHost ?? '')
        : ''),
    apiKey: '',
    credentialAction: 'keep',
    realtimeProtocol: provider.realtime_protocol ?? 'none',
    realtimeWsUrl: provider.realtime_ws_url ?? '',
    realtimeModel: provider.realtime_model ?? '',
  };
}

export function isConfigured(provider: ProviderView): boolean {
  return Boolean(provider.base_url.trim());
}

// Local endpoints may be keyless. A null model checks the provider as a whole.
export function canSetDefault(provider: ProviderView, modelId: string | null): boolean {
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
export function compareDraft(draft: ProviderDraft, saved: ProviderView) {
  const base_url = draft.apiHost.trim();
  const realtime_ws_url = draft.realtimeWsUrl.trim();
  const realtime_model = draft.realtimeModel.trim();
  const realtime_protocol = draft.realtimeProtocol;
  const endpointChanged =
    base_url !== saved.base_url || realtime_ws_url !== (saved.realtime_ws_url ?? '');
  const { credentialAction, apiKey } = draft;
  const errors: DraftErrors = {};
  if (endpointChanged && saved.has_api_key && credentialAction === 'keep')
    errors.apiKey = '地址已更改，请替换或清除密钥，不能沿用旧地址的密钥。';
  else if (credentialAction === 'replace' && !apiKey) errors.apiKey = '请输入用于替换的密钥。';
  if (realtime_ws_url && !/^wss?:\/\//i.test(realtime_ws_url))
    errors.realtimeWsUrl = '实时 WebSocket 地址须以 wss:// 或 ws:// 开头。';

  // An endpoint change in a keyless snapshot still sends an explicit no-key action.
  const credential: Credential =
    credentialAction === 'replace'
      ? { action: 'replace', api_key: apiKey }
      : { action: endpointChanged && !saved.has_api_key ? 'clear' : credentialAction };

  return {
    errors,
    dirty:
      endpointChanged ||
      credentialAction !== 'keep' ||
      realtime_protocol !== (saved.realtime_protocol ?? 'none') ||
      realtime_model !== (saved.realtime_model ?? ''),
    request: {
      base_url,
      credential,
      realtime_protocol,
      realtime_ws_url: realtime_ws_url || null,
      realtime_model: realtime_model || null,
    },
  };
}
export function validateModelId(modelId: string, provider: ProviderView): string | null {
  const id = modelId.trim();
  if (!id) return '请填写模型 ID。';
  if (provider.models.includes(id)) return '这个模型已经在列表里了。';
  return null;
}
export function groupModels(provider: ProviderView): { group: string; models: string[] }[] {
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
