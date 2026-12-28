import {
  SKILL_FILE_MAX_BYTES,
  type SkillDeleteResult,
  type SkillInput,
  type SkillToolsDetail,
  type SkillToolsImportPreview,
} from '@along/contracts';
import { ApiReadError, apiErrorReason, readEnvelope, readWriteOptions } from '@/shared/http/client';
import { api, type ApiClient } from '@/shared/http/eden';

export const skillCatalogChanged = 'along:personal-skills-changed';

const toolQuery = { format: 'tools-v1' } as const;
const SKILL_CONFLICT_REASONS = new Set([
  'SKILL_NOT_ASSIGNED',
  'SKILL_DISABLED',
  'SKILL_REVISION_CHANGED',
]);

export function skillAdmissionConflict(error: unknown): boolean {
  if (!(error instanceof ApiReadError) || error.status !== 409) return false;
  const reason = apiErrorReason(error);
  return reason !== null && SKILL_CONFLICT_REASONS.has(reason);
}

export function skillFieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiReadError) || error.status !== 422) return {};
  const details = error.details;
  if (!details || typeof details !== 'object' || !('fields' in details)) return {};
  const fields = (details as { fields?: unknown }).fields;
  if (!fields || typeof fields !== 'object') return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

export async function readSkills(
  cursor: string | null,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const result = await client.api.v1.skills.get({
    query: cursor === null ? toolQuery : { ...toolQuery, cursor },
    fetch: { signal },
  });
  const page = await readEnvelope(result);
  return { items: page.items, nextCursor: page.next_cursor };
}

export async function readBotSkills(botId: string, signal: AbortSignal, client: ApiClient = api) {
  const result = await client.api.v1
    .bots({ botId })
    .skills.get({ query: toolQuery, fetch: { signal } });
  return (await readEnvelope(result)).items;
}

function checkSkillId(skill: SkillToolsDetail, id?: string): SkillToolsDetail {
  if (id && skill.id !== id) throw new Error('技能回执与原技能不匹配。');
  return skill;
}

export async function readSkill(id: string, signal: AbortSignal, client: ApiClient = api) {
  const skill = (await readEnvelope(
    await client.api.v1.skills({ id }).get({ query: toolQuery, fetch: { signal } }),
  )) as SkillToolsDetail;
  return checkSkillId(skill, id);
}

export async function previewSkillImport(
  file: Blob,
  signal: AbortSignal,
  client: ApiClient = api,
  request: typeof fetch = fetch,
): Promise<SkillToolsImportPreview> {
  if (!file.size || file.size > SKILL_FILE_MAX_BYTES)
    throw new Error('请选择非空且不超过 64 KiB 的 SKILL.md 文件。');
  const { headers } = await readWriteOptions(signal, { client });
  // Send original bytes so server-side UTF-8 validation can reject malformed files.
  const response = await request('/api/v1/skills/actions/preview-import?format=tools-v1', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'text/markdown' },
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    body: file,
  });
  return (await readEnvelope(response)) as SkillToolsImportPreview;
}

export async function createSkill(
  input: SkillInput,
  key: string,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await readWriteOptions(signal, { client, key });
  return (await readEnvelope(
    await client.api.v1.skills.post(input, { ...options, query: toolQuery }),
  )) as SkillToolsDetail;
}

export async function updateSkill(
  id: string,
  revision: number,
  input: SkillInput,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await readWriteOptions(signal, { client });
  const skill = (await readEnvelope(
    await client.api.v1
      .skills({ id })
      .patch({ ...input, expected_revision: revision }, { ...options, query: toolQuery }),
  )) as SkillToolsDetail;
  return checkSkillId(skill, id);
}

export async function disableSkill(
  id: string,
  revision: number,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await readWriteOptions(signal, { client });
  const skill = (await readEnvelope(
    await client.api.v1
      .skills({ id })
      .actions.disable.post({ expected_revision: revision }, { ...options, query: toolQuery }),
  )) as SkillToolsDetail;
  return checkSkillId(skill, id);
}

export async function enableSkill(
  id: string,
  revision: number,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await readWriteOptions(signal, { client });
  const skill = (await readEnvelope(
    await client.api.v1
      .skills({ id })
      .actions.enable.post({ expected_revision: revision }, { ...options, query: toolQuery }),
  )) as SkillToolsDetail;
  return checkSkillId(skill, id);
}

export async function deleteSkill(
  id: string,
  revision: number,
  signal: AbortSignal,
  client: ApiClient = api,
): Promise<SkillDeleteResult> {
  const options = await readWriteOptions(signal, { client });
  const deleted = await readEnvelope(
    await client.api.v1
      .skills({ id })
      .actions.delete.post({ expected_revision: revision }, options),
  );
  if (deleted.id !== id) throw new Error('技能删除回执与原技能不匹配。');
  return deleted;
}
