import type { ModelSelection } from '@along/contracts';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { memoryWriteOptions } from './memory';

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
  return readEnvelope(await api.api.v1.memories.account.items({ id }).get({ fetch: { signal } }));
}

export async function readAccountMemorySettings(
  signal: AbortSignal,
): Promise<AccountMemorySettings> {
  return readEnvelope(await api.api.v1.memories.account.settings.get({ fetch: { signal } }));
}

export async function saveAccountMemorySettings(
  input: { expectedRevision: number; chat: boolean; office: boolean; model: ModelSelection | null },
  signal: AbortSignal,
): Promise<AccountMemorySettings> {
  return readEnvelope(
    await api.api.v1.memories.account.settings.post(input, await memoryWriteOptions(signal)),
  );
}

export async function createAccountMemory(
  input: AccountMemoryFields & { requestId: string },
  signal: AbortSignal,
) {
  return readEnvelope(
    await api.api.v1.memories.account.post(input, await memoryWriteOptions(signal)),
  );
}

export async function changeAccountMemory(
  id: string,
  expectedRevision: number,
  fields: AccountMemoryFields | null,
  signal: AbortSignal,
) {
  const path = api.api.v1.memories.account.items({ id });
  const options = await memoryWriteOptions(signal);
  return readEnvelope(
    fields
      ? await path.correct.post({ ...fields, expectedRevision }, options)
      : await path.forget.post({ expectedRevision }, options),
  );
}
