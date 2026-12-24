// Same-origin proxy to the API. Keeps cookies and CSRF headers intact and
// streams responses (SSE included) without buffering.
import type { NextRequest } from 'next/server';
import { EnvelopeSchema } from '@along/contracts';

const API_BASE = process.env.API_BASE ?? 'http://127.0.0.1:3000';
const FORWARD_REQUEST = [
  'cookie',
  'authorization',
  'content-type',
  'x-csrf-token',
  'idempotency-key',
  'x-request-id',
  'accept',
  'origin',
  'access-control-request-method',
  'access-control-request-headers',
  // The API, not this proxy, decides whether the forwarding chain is trusted.
  'x-forwarded-for',
  'forwarded',
  'cf-connecting-ip',
];
const FORWARD_RESPONSE = [
  'content-type',
  'content-disposition',
  'cache-control',
  'x-request-id',
  'x-conversation-id',
  'x-run-id',
  'set-cookie',
  'retry-after',
  'x-content-type-options',
  'access-control-allow-origin',
  'access-control-expose-headers',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-max-age',
  'vary',
];

interface RouteContext {
  params: Promise<{ path: string[] }>;
}

async function proxy(req: NextRequest, context: RouteContext): Promise<Response> {
  const { path } = await context.params;
  const target = new URL(`/api/${path.join('/')}`, API_BASE);
  target.search = new URL(req.url).search;
  const tencentDocs = path[1] === 'office' && path[2] === 'tencent-docs';
  const emailConnector = path[1] === 'connectors' && path[2] === 'email';

  const headers = new Headers();
  for (const name of FORWARD_REQUEST) {
    const value = req.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (target.pathname.startsWith('/api/v1/webhooks/billing/')) {
    // Billing webhooks authenticate the raw body with a provider signature, not a browser session.
    headers.delete('cookie');
    const signature = req.headers.get('stripe-signature');
    if (signature) headers.set('stripe-signature', signature);
  }
  // Only the loopback-only local lifecycle injects this server-side capability.
  // It is never accepted from the browser or exposed in a response.
  if (
    process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN &&
    path[0] === 'v1' &&
    (path[1] === 'model-providers' ||
      (path.length === 4 &&
        path[1] === 'model-selection' &&
        path[2] === 'actions' &&
        path[3] === 'set-default') ||
      (req.method === 'POST' &&
        path.length === 4 &&
        tencentDocs &&
        (path[3] === 'spaces' || path[3] === 'connect')) ||
      (req.method === 'POST' &&
        emailConnector &&
        (path.length === 3 ||
          (path.length === 4 && path[3] === 'probe') ||
          (path.length === 5 && (path[4] === 'update' || path[4] === 'write')) ||
          (path.length === 6 && path[4] === 'write' && path[5] === 'probe'))))
  ) {
    headers.set('x-along-local-model-proxy', process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN);
  }
  // Next's Node adapter signals a premature response close, not normal EOF.
  // Passing req.signal directly into fetch propagates request aborts to the
  // upstream socket, while returning upstream.body directly propagates
  // downstream reader.cancel() without a second ReadableStream copy.
  const init: RequestInit & { duplex?: 'half' } = {
    method: req.method,
    headers,
    cache: 'no-store',
    redirect: 'manual',
    signal: req.signal,
  };
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && req.body) {
    init.body = req.body;
    init.duplex = 'half';
  }

  let upstream: Response;
  try {
    upstream = await fetch(target, init);
  } catch {
    if (req.signal.aborted) throw req.signal.reason;
    const requestId = req.headers.get('x-request-id') ?? crypto.randomUUID();
    return Response.json(
      EnvelopeSchema.parse({
        code: 502,
        data: null,
        msg: 'api unreachable',
        error: { code: 'BAD_GATEWAY', message: 'API 不可达', request_id: requestId },
        request_id: requestId,
      }),
      { status: 502, headers: { 'x-request-id': requestId, 'cache-control': 'no-store' } },
    );
  }
  if (req.signal.aborted) {
    // Close the upstream stream immediately if the client disconnected right as headers arrived.
    await upstream.body?.cancel(req.signal.reason).catch(() => undefined);
    throw req.signal.reason;
  }

  const responseHeaders = new Headers();
  for (const name of FORWARD_RESPONSE) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  const joinedPath = path.join('/');
  if (joinedPath === 'v1/office/learning/callback' || joinedPath === 'v1/office/write/callback') {
    // The OAuth code is in the incoming URL; never send it as a Referer on the return trip.
    responseHeaders.set('referrer-policy', 'no-referrer');
    responseHeaders.set('cache-control', 'no-store');
    const location = upstream.headers.get('location');
    if (upstream.status === 303 && location?.startsWith('/connectors?')) {
      responseHeaders.set('location', location);
    }
  }
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length > 0) {
    responseHeaders.delete('set-cookie');
    for (const cookie of cookies) responseHeaders.append('set-cookie', cookie);
  }
  const feishuBot = path[1] === 'office' && path[2] === 'feishu' && path[3] === 'bot';
  const searchBudgetAdmin = path.length === 3 && path[1] === 'admin' && path[2] === 'search-budget';
  const browserTask = path[1] === 'conversations' && path[2] === 'runs' && path[4] === 'browser';
  const officeWrite = path[1] === 'office' && path[2] === 'write';
  if (
    path[0] === 'v1' &&
    (path[1] === 'auth' ||
      path[1] === 'me' ||
      path[1] === 'oversight' ||
      path[1] === 'standing-tasks' ||
      feishuBot ||
      searchBudgetAdmin ||
      tencentDocs ||
      officeWrite ||
      emailConnector ||
      browserTask)
  ) {
    responseHeaders.set('cache-control', 'no-store');
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export const dynamic = 'force-dynamic';

export {
  proxy as GET,
  proxy as POST,
  proxy as PUT,
  proxy as PATCH,
  proxy as DELETE,
  proxy as OPTIONS,
};
