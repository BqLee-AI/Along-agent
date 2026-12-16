export interface ErrorEnvelopeOptions {
  /** Application error code in the top-level `code` field (defaults to HTTP `status`). */
  businessCode?: number;
  details?: unknown;
  reason?: string;
  msg?: string;
  requestId?: string;
  headers?: HeadersInit;
}

export interface MeEnvelopeOptions {
  id?: string;
  displayName?: string;
  csrfToken?: string | null;
  confirmedTimezone?: string | null;
  requestId?: string;
  extra?: Record<string, unknown>;
}

/** Standard success API envelope matching `packages/contracts` HTTP response shape. */
export function okEnvelope(
  data: unknown,
  options: { requestId?: string; status?: number; headers?: HeadersInit } = {},
): Response {
  return Response.json(
    {
      code: 0,
      msg: 'ok',
      data,
      error: null,
      request_id: options.requestId ?? 'test',
    },
    { status: options.status ?? 200, headers: options.headers },
  );
}

/** Standard error API envelope matching `packages/contracts` HTTP error shape. */
export function errorEnvelope(
  status: number,
  code: string,
  message = 'error',
  options: ErrorEnvelopeOptions = {},
): Response {
  const requestId = options.requestId ?? 'test-error';
  const details =
    options.details !== undefined
      ? options.details
      : options.reason !== undefined
        ? { reason: options.reason }
        : undefined;
  return Response.json(
    {
      code: options.businessCode ?? status,
      msg: options.msg ?? 'error',
      data: null,
      error: {
        code,
        message,
        request_id: requestId,
        ...(details !== undefined ? { details } : {}),
      },
      request_id: requestId,
    },
    { status, headers: options.headers },
  );
}

/** Authenticated `/api/v1/me` envelope fixture for Web component and hook tests. */
export function meEnvelope(options: MeEnvelopeOptions = {}): Response {
  return okEnvelope(
    {
      user: {
        id: options.id ?? '11111111-1111-4111-8111-111111111111',
        display_name: options.displayName ?? 'Owner',
      },
      csrf_token: options.csrfToken === undefined ? 'csrf-test' : options.csrfToken,
      confirmed_timezone: options.confirmedTimezone ?? null,
      ...(options.extra ?? {}),
    },
    { requestId: options.requestId },
  );
}

/** Controlled SSE response stream delivering pre-formatted event chunks in order. */
export function sseResponse(chunks: readonly string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder();
  const headers = new Headers(init.headers);
  if (!headers.has('content-type')) {
    headers.set('content-type', 'text/event-stream; charset=utf-8');
  }
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    }),
    { ...init, status: init.status ?? 200, headers },
  );
}
