import { z } from 'zod';
import {
  ApiReadError,
  getEnvelope,
  readEnvelope,
  requireOwnerCsrf,
  sendEnvelope,
} from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { OFFICE_NOTES_BYTES } from '@along/office-materials';

const base = '/api/v1/office/tencent-docs';

export type TencentDocsSpace = { id: string; title: string };
export type TencentDocument = { id: string; title: string };
export type TencentDocsSearchPage = { documents: TencentDocument[]; nextPage: number | null };
export type TencentDocsConnection =
  | { connected: false; revision: string | null }
  | { connected: true; revision: string; space: TencentDocsSpace };
export type TencentDocsOwnerStatus = { ownerId: string; connection: TencentDocsConnection };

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

const onUnauthorized = (): never => {
  throw new TencentDocsSessionChanged('请先登录 Along。');
};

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

function csrfForOwner(ownerId: string, signal: AbortSignal): Promise<string> {
  return requireOwnerCsrf(
    ownerId,
    signal,
    (msg) => new TencentDocsSessionChanged(msg),
    'Along 登录帐号已更改。请在当前帐号重新开始。',
  );
}

function post<T>(action: string, body: object, csrf: string, signal?: AbortSignal) {
  return sendEnvelope<T>(`${base}/${action}`, {
    method: 'POST',
    csrf,
    body,
    signal,
    redirect: 'error',
    onUnauthorized,
  });
}

export const tencentDocs = {
  csrfForOwner,
  async status(signal: AbortSignal): Promise<TencentDocsOwnerStatus> {
    const { ownerId, ...connection } = await getEnvelope<
      { ownerId: string } & TencentDocsConnection
    >(base, signal, { onUnauthorized });
    return { ownerId, connection };
  },
  spaces(token: string, page: number, csrf: string, signal: AbortSignal) {
    validateToken(token);
    return post<{ spaces: TencentDocsSpace[]; nextPage: number | null }>(
      'spaces',
      { token, page },
      csrf,
      signal,
    );
  },
  connect(
    token: string,
    revision: string | null,
    spaceId: string,
    spacePage: number,
    csrf: string,
    signal: AbortSignal,
  ) {
    validateToken(token);
    return post<TencentDocsConnection>(
      'connect',
      { token, revision, spaceId, spacePage },
      csrf,
      signal,
    );
  },
  disconnect(revision: string, csrf: string, signal: AbortSignal) {
    return post<TencentDocsConnection>('disconnect', { revision }, csrf, signal);
  },
  search(revision: string, query: string, page: number, csrf: string, signal: AbortSignal) {
    return post<TencentDocsSearchPage>('search', { revision, query, page }, csrf, signal);
  },
  async read(revision: string, id: string, csrf: string, signal: AbortSignal) {
    return (await post<{ text: string }>('read', { revision, id }, csrf, signal)).text;
  },
  async summarize(notes: string, csrf: string, signal: AbortSignal) {
    if (!notes.trim()) throw new TencentDocsInputError('这份文档没有可用于生成纪要的正文。');
    if (new TextEncoder().encode(notes).length > OFFICE_NOTES_BYTES)
      throw new TencentDocsInputError('原文超过纪要工具的 48 KiB 上限。请选用一份较短的文档。');
    const result = await api.api.v1['model-providers'].actions['summarize-notes'].post(
      { notes },
      writeOptions(csrf, signal),
    );
    if (result.response.status === 401) onUnauthorized();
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
