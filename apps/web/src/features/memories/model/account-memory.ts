import type { ModelSelection } from '@along/contracts';
import { z } from 'zod';
import { readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';

export async function memoryWriteOptions(signal: AbortSignal) {
  const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
  if (!me.csrf_token) throw new Error('当前会话没有 CSRF 凭据，请重新登录。');
  return writeOptions(me.csrf_token, signal);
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
const disclosureScopeSchema = z.enum(['private_readonly', 'work_preference']);
export type AccountMemoryDisclosureScope = z.infer<typeof disclosureScopeSchema>;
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

const accountRefSchema = z
  .object({
    id: z.string().uuid(),
    revision: z.number().int().positive().safe(),
  })
  .strict();
const storeSchema = z.enum(['note', 'account']);
const refSchema = accountRefSchema.extend({ store: storeSchema });
const candidateSchema = z
  .object({
    ref: refSchema,
    refs: z.array(refSchema),
    matchKind: z.enum(['exact_id', 'literal', 'semantic', 'recent_context']),
    rankTier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    score: z.number(),
    title: z.string().nullable(),
    scope: z.string().nullable(),
    content: z.string(),
    updatedAt: z.string(),
    disclosureScope: disclosureScopeSchema,
    sourceSummary: z
      .object({
        kind: z.enum([
          'manual',
          'explicit_chat',
          'compact',
          'learned_chat',
          'learned_office',
          'webpage',
        ]),
        readable: z.boolean(),
      })
      .strict(),
  })
  .strict();
const omittedStoreSchema = z
  .object({
    store: storeSchema,
    reason: z.enum(['policy_blocked', 'binding_mismatch', 'unavailable']),
  })
  .strict();
const searchResponseSchema = z
  .object({
    items: z.array(candidateSchema),
    recentBackground: z.array(candidateSchema),
    completeness: z.enum(['complete', 'degraded', 'incomplete']),
    omittedStores: z.array(omittedStoreSchema),
  })
  .strict();

export type UnifiedMemoryRef = z.infer<typeof refSchema>;
export type UnifiedMemoryCandidate = z.infer<typeof candidateSchema>;
export type UnifiedMemorySearchResult = z.infer<typeof searchResponseSchema>;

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
  const response = await fetch(`/api/v1/memories/search?${query}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  });
  return searchResponseSchema.parse(await readEnvelope(response));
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
  for (const entry of detail.revisions) disclosureScopeSchema.parse(entry.disclosureScope);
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
  return accountRefSchema.parse(
    await readEnvelope(
      await api.api.v1.memories.account.post(input, await memoryWriteOptions(signal)),
    ),
  );
}

export async function changeAccountMemory(
  id: string,
  expectedRevision: number,
  fields: AccountMemoryDraft | null,
  signal: AbortSignal,
) {
  if (fields) {
    return accountRefSchema.parse(
      await readEnvelope(
        await api.api.v1.memories.account
          .items({ id })
          .correct.post({ ...fields, expectedRevision }, await memoryWriteOptions(signal)),
      ),
    );
  }
  return readEnvelope(
    await api.api.v1.memories.account
      .items({ id })
      .forget.post({ expectedRevision }, await memoryWriteOptions(signal)),
  );
}
