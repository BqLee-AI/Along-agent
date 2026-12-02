import { z } from 'zod';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';
import { OFFICE_NOTES_BYTES } from '@/features/conversations/model/office-materials';

const base = '/api/v1/office/tencent-docs';
const space = z.object({ id: z.string().min(1), title: z.string().min(1) });
const nextPage = z.number().int().nonnegative().safe().nullable();
const spaces = z.object({ spaces: space.array(), nextPage });
const status = z.discriminatedUnion('connected', [
  z.object({ connected: z.literal(false), revision: z.string().min(1).nullable() }),
  z.object({ connected: z.literal(true), revision: z.string().min(1), space }),
]);
const ownerStatus = z.object({ ownerId: z.string().uuid() }).and(status);
const document = z.object({ id: z.string().min(1), title: z.string() });
const results = z.object({
  documents: document.array(),
  nextPage,
});
const source = z.object({ text: z.string() });
const summary = z.object({ summary: z.string().trim().min(1) });
const receipt = z.object({
  url: z.string().transform((value, context) => {
    const url = URL.parse(value);
    if (
      url?.protocol === 'https:' &&
      url.origin === 'https://docs.qq.com' &&
      !url.username &&
      !url.password
    ) {
      return url.href;
    }
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid Tencent Docs link' });
    return z.NEVER;
  }),
});

export type TencentDocsSpace = z.infer<typeof space>;
export type TencentDocsSearchPage = z.infer<typeof results>;
export type TencentDocsConnection = z.infer<typeof status>;
export type TencentDocsOwnerStatus = { ownerId: string; connection: TencentDocsConnection };
export type TencentDocument = z.infer<typeof document>;

function reason(error: ApiReadError): unknown {
  const details = error.details;
  return details && typeof details === 'object' && 'reason' in details ? details.reason : null;
}

export function tencentConnectionChanged(error: unknown): boolean {
  return (
    error instanceof ApiReadError &&
    error.status === 409 &&
    error.code === 'STATE_CONFLICT' &&
    reason(error) === 'TENCENT_DOCS_CONNECTION_CHANGED'
  );
}

class TencentDocsSessionChanged extends Error {}

export function tencentSessionChanged(error: unknown): boolean {
  return (
    error instanceof TencentDocsSessionChanged ||
    (error instanceof ApiReadError && error.status === 403 && reason(error) === 'CSRF_MISMATCH')
  );
}

function requireSignedResponse(response: Response) {
  // Let this workflow clear local credentials and drafts before showing current status.
  if (response.status === 401) throw new TencentDocsSessionChanged('请先登录 Along。');
}

export class TencentDocsCreateIndeterminate extends Error {
  constructor() {
    super('无法确认是否已创建。请先按纪要标题在腾讯文档空间中查找，避免重复创建。');
  }
}

class TencentDocsInputError extends Error {}

function validateToken(token: string) {
  if (!/^\S+$/.test(token)) throw new TencentDocsInputError('请填写完整的腾讯文档个人令牌。');
}

export function tencentDocsError(error: unknown, fallback: string): string {
  if (
    error instanceof TencentDocsInputError ||
    error instanceof TencentDocsCreateIndeterminate ||
    error instanceof TencentDocsSessionChanged
  )
    return error.message;
  if (error instanceof ApiReadError) {
    if (error.status === 413) return '提交内容过大。请缩短纪要正文后重新提交。';
    if (reason(error) === 'TENCENT_DOCS_AUTH')
      return '腾讯文档拒绝了访问。请检查个人令牌及权限，必要时断开后重新连接。';
    if (reason(error) === 'TENCENT_DOCS_SPACE_MISMATCH')
      return '无法访问所选腾讯文档空间。请重新列出并选择空间，或检查空间权限。';
    if (reason(error) === 'TENCENT_DOCS_UNAVAILABLE')
      return '腾讯文档暂时无法完成操作，请稍后重试。';
  }
  return fallback;
}

async function csrfForOwner(ownerId: string, signal: AbortSignal): Promise<string> {
  const result = await api.api.v1.me.get({ fetch: { signal } });
  requireSignedResponse(result.response);
  const { user, csrf_token } = MeSchema.parse(await readEnvelope(result));
  if (!csrf_token) throw new TencentDocsSessionChanged('请先登录 Along。');
  if (user.id !== ownerId)
    throw new TencentDocsSessionChanged('Along 登录帐号已更改。请在当前帐号重新开始。');
  return csrf_token;
}

async function post(action: string, body: object, csrf: string, signal?: AbortSignal) {
  const response = await fetch(`${base}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
    body: JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  requireSignedResponse(response);
  return readEnvelope(response);
}

export const tencentDocs = {
  csrfForOwner,
  async status(signal: AbortSignal): Promise<TencentDocsOwnerStatus> {
    const response = await fetch(base, { cache: 'no-store', signal });
    requireSignedResponse(response);
    const { ownerId, ...connection } = ownerStatus.parse(await readEnvelope(response));
    return { ownerId, connection };
  },
  async spaces(token: string, page: number, csrf: string, signal: AbortSignal) {
    validateToken(token);
    return spaces.parse(await post('spaces', { token, page }, csrf, signal));
  },
  async connect(
    token: string,
    revision: string | null,
    spaceId: string,
    spacePage: number,
    csrf: string,
    signal: AbortSignal,
  ) {
    validateToken(token);
    return status.parse(
      await post('connect', { token, revision, spaceId, spacePage }, csrf, signal),
    );
  },
  async disconnect(revision: string, csrf: string, signal: AbortSignal) {
    return status.parse(await post('disconnect', { revision }, csrf, signal));
  },
  async search(revision: string, query: string, page: number, csrf: string, signal: AbortSignal) {
    return results.parse(await post('search', { revision, query, page }, csrf, signal));
  },
  async read(revision: string, id: string, csrf: string, signal: AbortSignal) {
    return source.parse(await post('read', { revision, id }, csrf, signal)).text;
  },
  async summarize(notes: string, csrf: string, signal: AbortSignal) {
    if (!notes.trim()) throw new TencentDocsInputError('这份文档没有可用于生成纪要的正文。');
    if (new TextEncoder().encode(notes).length > OFFICE_NOTES_BYTES)
      throw new TencentDocsInputError('原文超过纪要工具的 48 KiB 上限。请选用一份较短的文档。');
    const result = await api.api.v1['model-providers'].actions['summarize-notes'].post(
      { notes },
      writeOptions(csrf, signal),
    );
    requireSignedResponse(result.response);
    return summary.parse(await readEnvelope(result)).summary;
  },
  async create(
    revision: string,
    title: string,
    markdown: string,
    csrf: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    try {
      // Once dispatched, let the create finish even if the user leaves this screen.
      return receipt.parse(await post('create', { revision, title, markdown }, csrf)).url;
    } catch (error) {
      if (error instanceof TencentDocsSessionChanged) throw error;
      if (
        error instanceof ApiReadError &&
        (reason(error) === 'TENCENT_DOCS_UNAVAILABLE' ||
          error.status === 413 ||
          (error.code && [400, 401, 403, 409, 422].includes(error.status)))
      ) {
        throw error;
      }
      // A missing or untrusted receipt cannot tell us whether Tencent created the file.
      throw new TencentDocsCreateIndeterminate();
    }
  },
};
