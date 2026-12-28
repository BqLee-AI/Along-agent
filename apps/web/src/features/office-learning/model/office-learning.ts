import { z } from 'zod';
import { getEnvelope, parseApiData, postWithCsrf, unwrapApiData } from '@/shared/http/client';
import { safeHttpsUrl } from '@/shared/http/safe-url';

export type Purpose = 'documents' | 'calendar';
export type RootKind = 'wiki' | 'drive';

export interface OfficeConnectionState {
  state: 'disconnected' | 'connected' | 'reconnect' | 'permission_denied';
  name: string | null;
}

export interface OfficeCoverageItem {
  format: string;
  state: 'read' | 'unsupported' | 'permission_denied' | 'temporary_failure' | 'too_large';
  count: number;
}

export interface OfficeStatus {
  configured: boolean;
  connections: Record<Purpose, OfficeConnectionState>;
  roots: {
    id: string;
    kind: 'wiki' | 'drive' | 'calendar';
    title: string;
    status:
      | 'pending'
      | 'scanning'
      | 'ready'
      | 'partial'
      | 'permission_denied'
      | 'temporary_failure';
    checkedAt: string | null;
    coverage: OfficeCoverageItem[];
  }[];
  formats: { supported: string[]; unsupported: string[] };
}

export interface RootPage {
  items: { id: string; title: string; selection: string }[];
  next: string | null;
}

const base = '/api/v1/office/learning';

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

export type DeviceAttempt = z.infer<typeof deviceAttempt>;
export type DeviceCheck = {
  status:
    | 'pending'
    | 'connected'
    | 'denied'
    | 'expired'
    | 'wrong_identity'
    | 'permission_denied'
    | 'temporary_failure';
  retryAfterSeconds?: number;
};

export const officeLearningApi = {
  status: (signal?: AbortSignal) => unwrapApiData(getEnvelope<OfficeStatus>(base, signal)),
  browse(kind: RootKind, parent?: string, page?: string) {
    const params = new URLSearchParams({ kind });
    if (parent) params.set('parent', parent);
    if (page) params.set('page', page);
    return unwrapApiData(getEnvelope<RootPage>(`${base}/roots?${params}`));
  },
  authorize: (purpose: Purpose) =>
    parseApiData(postWithCsrf(`${base}/authorize`, { purpose }), authorization),
  startDevice: (purpose: Purpose, signal: AbortSignal) =>
    parseApiData(postWithCsrf(`${base}/device/start`, { purpose }, signal), deviceAttempt),
  checkDevice: (attemptId: string, signal: AbortSignal) =>
    unwrapApiData(postWithCsrf<DeviceCheck>(`${base}/device/check`, { attemptId }, signal)),
  disconnect: (purpose: Purpose) =>
    unwrapApiData(
      postWithCsrf<{ upstreamRevoked: boolean | null }>(`${base}/disconnect`, { purpose }),
    ),
  add: (selection: string) =>
    unwrapApiData(postWithCsrf<{ added: true }>(`${base}/add-root`, { selection })),
  remove: (id: string) =>
    unwrapApiData(postWithCsrf<{ removed: true }>(`${base}/remove-root`, { id })),
};
