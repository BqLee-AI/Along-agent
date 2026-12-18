import { z } from 'zod';
import { parseApiData, postWithCsrf, readEnvelope } from '@/shared/http/client';
import { safeHttpsUrl } from '@/shared/http/safe-url';

const base = '/api/v1/office/learning';
const state = z.object({
  state: z.enum(['disconnected', 'connected', 'reconnect', 'permission_denied']),
  name: z.string().nullable(),
});
const coverage = z.object({
  format: z.string(),
  state: z.enum(['read', 'unsupported', 'permission_denied', 'temporary_failure', 'too_large']),
  count: z.number().int(),
});
const status = z.object({
  configured: z.boolean(),
  connections: z.object({ documents: state, calendar: state }),
  roots: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['wiki', 'drive', 'calendar']),
      title: z.string(),
      status: z.enum([
        'pending',
        'scanning',
        'ready',
        'partial',
        'permission_denied',
        'temporary_failure',
      ]),
      checkedAt: z.string().nullable(),
      coverage: z.array(coverage),
    }),
  ),
  formats: z.object({ supported: z.array(z.string()), unsupported: z.array(z.string()) }),
});
const roots = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string(), selection: z.string() })),
  next: z.string().nullable(),
});
function feishuAuthorizationPath(path: string) {
  return z.string().refine((value) => {
    const url = safeHttpsUrl(value);
    return url?.origin === 'https://accounts.feishu.cn' && url.pathname === path;
  });
}
const authorization = z.object({
  authorizationUrl: feishuAuthorizationPath('/open-apis/authen/v1/authorize'),
});
const deviceAttempt = z.object({
  attemptId: z.string().uuid(),
  verificationUrl: feishuAuthorizationPath('/oauth/v1/device/verify'),
  qrDataUrl: z.string().startsWith('data:image/png;base64,').optional(),
  userCode: z.string().min(1),
  expiresAt: z.string().datetime({ offset: true }),
  remainingMs: z.number().int().nonnegative(),
  intervalSeconds: z.number().int().positive(),
});
const deviceCheck = z.object({
  status: z.enum([
    'pending',
    'connected',
    'denied',
    'expired',
    'wrong_identity',
    'permission_denied',
    'temporary_failure',
  ]),
  retryAfterSeconds: z.number().int().positive().optional(),
});
export type DeviceAttempt = z.infer<typeof deviceAttempt>;
export type OfficeStatus = z.infer<typeof status>;
export type RootPage = z.infer<typeof roots>;
export type Purpose = keyof OfficeStatus['connections'];
export type RootKind = 'wiki' | 'drive';

async function get<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
  return parseApiData(readEnvelope(await fetch(path, { signal, cache: 'no-store' })), schema);
}

function post<T>(action: string, input: object, schema: z.ZodType<T>, signal?: AbortSignal) {
  return parseApiData(postWithCsrf(`${base}/${action}`, input, signal), schema);
}

export const officeLearningApi = {
  status: (signal?: AbortSignal) => get(base, status, signal),
  browse(kind: RootKind, parent?: string, page?: string) {
    const params = new URLSearchParams({ kind });
    if (parent) params.set('parent', parent);
    if (page) params.set('page', page);
    return get(`${base}/roots?${params}`, roots);
  },
  authorize: (purpose: Purpose) => post('authorize', { purpose }, authorization),
  startDevice: (purpose: Purpose, signal: AbortSignal) =>
    post('device/start', { purpose }, deviceAttempt, signal),
  checkDevice: (attemptId: string, signal: AbortSignal) =>
    post('device/check', { attemptId }, deviceCheck, signal),
  disconnect: (purpose: Purpose) =>
    post('disconnect', { purpose }, z.object({ upstreamRevoked: z.boolean().nullable() })),
  add: (selection: string) => post('add-root', { selection }, z.object({ added: z.literal(true) })),
  remove: (id: string) => post('remove-root', { id }, z.object({ removed: z.literal(true) })),
};
