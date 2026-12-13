import { EnvelopeSchema } from '@along/contracts';
import { MeSchema } from '../session/identity';
import { requireClientSession } from '../session/navigation';
import type { JsonResult } from './eden';

export class ApiReadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly requestId: string | null,
    readonly publicMessage: string,
    readonly details?: unknown,
  ) {
    super(
      `HTTP ${status}${code ? ` · ${code}` : ''}: ${publicMessage}${requestId ? `（request_id: ${requestId}）` : ''}`,
    );
    this.name = 'ApiReadError';
  }
}

export function readEnvelope<T>(result: JsonResult<T>): Promise<T>;
/** SSE admission failures still arrive as a raw Response, not a JSON route call. */
export function readEnvelope(result: Response): Promise<unknown>;
export async function readEnvelope<T>(result: JsonResult<T> | Response): Promise<unknown> {
  const response = result instanceof Response ? result : result.response;
  requireClientSession(response);
  let payload;
  try {
    payload = EnvelopeSchema.parse(
      result instanceof Response
        ? await result.json()
        : result.error
          ? result.error.value
          : result.data,
    );
  } catch {
    throw new ApiReadError(
      response.status,
      null,
      response.headers.get('x-request-id'),
      '响应不符合公开读取合同。',
    );
  }
  if (!response.ok || payload.code !== 0) {
    const detail = payload.error;
    throw new ApiReadError(
      response.status,
      detail?.code ?? null,
      payload.request_id,
      detail?.message ??
        (payload.code !== 0 && payload.msg ? payload.msg : `请求失败（${response.status}）`),
      detail?.details,
    );
  }
  if (result instanceof Response) return payload.data;
  if (!result.data)
    throw new ApiReadError(response.status, null, payload.request_id, '响应不符合公开读取合同。');
  return result.data.data;
}

/** Feature inputs share an envelope; each gateway still validates its own data. */
export async function parseApiData<T>(
  result: Promise<unknown>,
  schema: { parse(input: unknown): T },
): Promise<T> {
  try {
    return schema.parse(await result);
  } catch (problem) {
    if (problem instanceof ApiReadError) {
      // Keep diagnostics in the cause, not in the user's error message.
      throw new Error(problem.publicMessage, { cause: problem });
    }
    throw problem;
  }
}

export async function postWithCsrf(
  path: string,
  body: object,
  signal?: AbortSignal,
): Promise<unknown> {
  const me = MeSchema.parse(
    await readEnvelope(await fetch('/api/v1/me', { signal, cache: 'no-store' })),
  );
  signal?.throwIfAborted();
  if (!me.csrf_token) throw new Error('请先登录 Along。');

  return readEnvelope(
    await fetch(path, {
      method: 'POST',
      signal,
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-csrf-token': me.csrf_token },
      body: JSON.stringify(body),
    }),
  );
}
