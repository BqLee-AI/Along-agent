import {
  ExtensionTokenCreatedSchema,
  ExtensionTokenListSchema,
  ExtensionTokenRevokedSchema,
  type ExtensionTokenCreated,
  type ExtensionTokenRevoked,
  type ExtensionTokenView,
} from '@along/contracts';
import { ApiReadError, postWithCsrf, readEnvelope } from '@/shared/http/client';

const BASE_PATH = '/api/v1/auth/extension-tokens';

export async function listExtensionTokens(signal?: AbortSignal): Promise<ExtensionTokenView[]> {
  const response = await fetch(BASE_PATH, { cache: 'no-store', signal });
  return ExtensionTokenListSchema.parse(await readEnvelope(response)).items;
}

export async function createExtensionToken(
  name: string,
  signal?: AbortSignal,
): Promise<ExtensionTokenCreated> {
  const data = await postWithCsrf(BASE_PATH, { name }, signal);
  return ExtensionTokenCreatedSchema.parse(data);
}

export async function revokeExtensionToken(
  id: string,
  signal?: AbortSignal,
): Promise<ExtensionTokenRevoked> {
  const data = await postWithCsrf(`${BASE_PATH}/${encodeURIComponent(id)}/revoke`, {}, signal);
  return ExtensionTokenRevokedSchema.parse(data);
}

export function extensionTokenError(error: unknown): string {
  if (error instanceof ApiReadError) return error.publicMessage;
  if (error instanceof Error && error.message) return error.message;
  return '未能确认浏览器扩展配对状态，请重新读取列表。';
}

/** Formats a server-frozen ISO UTC timestamp without client timezone conversion. */
export function formatFrozenUtc(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}
