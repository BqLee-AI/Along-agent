import type { ModelSelection } from '@along/contracts';
import { csrfWriteOptions, getEnvelope, readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';

export function memoryWriteOptions(signal: AbortSignal) {
  return csrfWriteOptions(api, signal);
}

export const accountCategories = {
  project: '项目',
  person: '人物',
  goal: '目标',
  preference: '偏好',
  responsibility: '职责',
};
export type AccountMemoryFields = {
  category: keyof typeof accountCategories;
  title: string;
  summary: string;
  scope: string;
};
export type AccountMemoryDisclosureScope = 'private_readonly' | 'work_preference';
export type AccountMemoryDraft = AccountMemoryFields & {
  disclosureScope?: AccountMemoryDisclosureScope;
};

export const disclosureLabels = {
  private_readonly: '仅聊天参考（默认）',
  work_preference: '可用于工具与写作',
};
export const disclosureDescriptions = {
  private_readonly: '只在和你聊天时参考，不会带进搜索、写文件或外部工具。',
  work_preference: '适合回复风格、排版习惯等通用偏好，搜资料或整理文档时也能自动生效。',
};

export type UnifiedMemoryRef = { id: string; revision: number; store: 'note' | 'account' };
export type UnifiedMemoryCandidate = {
  ref: UnifiedMemoryRef;
  refs: UnifiedMemoryRef[];
  matchKind: 'exact_id' | 'literal' | 'semantic' | 'recent_context';
  rankTier: 0 | 1 | 2;
  score: number;
  title: string | null;
  scope: string | null;
  content: string;
  updatedAt: string;
  disclosureScope: AccountMemoryDisclosureScope;
  sourceSummary: {
    kind: 'manual' | 'explicit_chat' | 'compact' | 'learned_chat' | 'learned_office' | 'webpage';
    readable: boolean;
  };
};
export type UnifiedMemorySearchResult = {
  items: UnifiedMemoryCandidate[];
  recentBackground: UnifiedMemoryCandidate[];
  completeness: 'complete' | 'degraded' | 'incomplete';
  omittedStores: {
    store: 'note' | 'account';
    reason: 'policy_blocked' | 'binding_mismatch' | 'unavailable';
  }[];
};

export async function searchUnifiedMemories(
  params: {
    query: string;
    limit?: number;
    stores?: UnifiedMemoryRef['store'][];
    disclosureScope?: AccountMemoryDisclosureScope;
  },
  signal: AbortSignal,
): Promise<UnifiedMemorySearchResult> {
  const query = new URLSearchParams({ q: params.query.trim() });
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.stores?.length) query.set('stores', params.stores.join(','));
  if (params.disclosureScope) query.set('disclosureScope', params.disclosureScope);
  return getEnvelope<UnifiedMemorySearchResult>(`/api/v1/memories/search?${query}`, signal);
}

export type AccountMemorySettings = {
  revision: number;
  chat: boolean;
  office: boolean;
  binding: (ModelSelection & { version_id: string }) | null;
};
export type AccountMemoryTopic = {
  id: string;
  revision: number;
  status: 'available' | 'withdrawn' | 'unavailable';
  topic: Pick<AccountMemoryFields, 'category' | 'title'> | null;
};
export type AccountMemoryDetail = {
  id: string;
  revision: number;
  revisions: {
    revision: number;
    createdAt: string;
    status: AccountMemoryTopic['status'];
    disclosureScope: AccountMemoryDisclosureScope;
    fields: AccountMemoryFields | null;
    evidence: (
      | { kind: 'chat'; conversationId: string; messageId: string; observedAt: string }
      | { kind: 'webpage'; title: string; url: string; observedAt: string }
      | {
          kind: 'office';
          sourceId: string;
          version: string;
          paragraphIds: string[];
          observedAt: string;
          document: { title: string; url: string | null } | null;
        }
    )[];
  }[];
};

export async function readAccountTopics(
  cursor: string | null,
  signal: AbortSignal,
): Promise<{ items: AccountMemoryTopic[]; nextCursor: string | null }> {
  return readEnvelope(
    await api.api.v1.memories.account.get({ query: cursor ? { cursor } : {}, fetch: { signal } }),
  );
}

export async function readAccountMemory(
  id: string,
  signal: AbortSignal,
): Promise<AccountMemoryDetail> {
  const detail: AccountMemoryDetail = await readEnvelope(
    await api.api.v1.memories.account.items({ id }).get({ fetch: { signal } }),
  );
  if (detail.id !== id) throw new Error('记忆身份不匹配，未接纳读取结果。');
  return detail;
}

export async function readAccountMemorySettings(
  signal: AbortSignal,
): Promise<AccountMemorySettings> {
  return readEnvelope(await api.api.v1.memories.account.settings.get({ fetch: { signal } }));
}

export async function createAccountMemory(
  input: AccountMemoryDraft & { requestId: string },
  signal: AbortSignal,
) {
  return readEnvelope(
    await api.api.v1.memories.account.post(input, await memoryWriteOptions(signal)),
  );
}

export async function changeAccountMemory(
  id: string,
  expectedRevision: number,
  fields: AccountMemoryDraft | null,
  signal: AbortSignal,
) {
  const options = await memoryWriteOptions(signal);
  if (fields) {
    return readEnvelope(
      await api.api.v1.memories.account
        .items({ id })
        .correct.post({ ...fields, expectedRevision }, options),
    );
  }
  return readEnvelope(
    await api.api.v1.memories.account.items({ id }).forget.post({ expectedRevision }, options),
  );
}
