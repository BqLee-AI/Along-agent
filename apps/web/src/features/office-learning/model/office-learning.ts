import { z } from 'zod';
import { MeSchema } from '@/shared/session/identity';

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
const authorization = z.object({
  authorizationUrl: z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      url?.origin === 'https://accounts.feishu.cn' &&
      url.pathname === '/open-apis/authen/v1/authorize' &&
      !url.username &&
      !url.password
    );
  }),
});
const deviceAttempt = z.object({
  attemptId: z.string().uuid(),
  verificationUrl: z.string().refine((value) => {
    const url = URL.parse(value);
    return (
      url?.origin === 'https://accounts.feishu.cn' &&
      url.pathname === '/oauth/v1/device/verify' &&
      !url.username &&
      !url.password
    );
  }),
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

const publicError = z.object({
  msg: z.string().optional(),
  error: z
    .object({
      message: z.string().optional(),
      details: z.object({ reason: z.string().optional() }).optional(),
    })
    .nullish(),
});

async function read<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  if (!response.ok) {
    if (response.status === 401) throw new Error('请先登录 Along。');
    const safe = publicError.safeParse(await response.json().catch(() => null));
    const reason = safe.success ? safe.data.error?.details?.reason : null;
    if (reason === 'OFFICE_RECONNECT') throw new Error('飞书授权已失效，请重新连接。');
    if (reason === 'OFFICE_PERMISSION_DENIED')
      throw new Error('飞书不允许读取此范围，请检查权限或重新授权。');
    if (response.status === 400 && safe.success && safe.data.msg) throw new Error(safe.data.msg);
    throw new Error('暂时无法完成飞书连接操作，请稍后重试。');
  }
  return schema.parse(z.object({ data: z.unknown() }).parse(await response.json()).data);
}

async function post<T>(action: string, input: object, schema: z.ZodType<T>, signal?: AbortSignal) {
  const actor = await read(await fetch('/api/v1/me', { signal, cache: 'no-store' }), MeSchema);
  signal?.throwIfAborted();
  if (!actor.csrf_token) throw new Error('请先登录 Along。');
  return read(
    await fetch(`${base}/${action}`, {
      method: 'POST',
      signal,
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-csrf-token': actor.csrf_token },
      body: JSON.stringify(input),
    }),
    schema,
  );
}

export const officeLearningApi = {
  async status(signal?: AbortSignal) {
    return read(await fetch(base, { signal, cache: 'no-store' }), status);
  },
  async browse(kind: RootKind, parent?: string, page?: string) {
    const params = new URLSearchParams({ kind });
    if (parent) params.set('parent', parent);
    if (page) params.set('page', page);
    return read(await fetch(`${base}/roots?${params}`, { cache: 'no-store' }), roots);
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
