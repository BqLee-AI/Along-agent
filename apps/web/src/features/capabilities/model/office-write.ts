import { z } from 'zod';
import { MeSchema } from '@/shared/session/identity';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';

const base = '/api/v1/office/write';

export const officeWritePurposeSchema = z.enum(['calendar_write', 'document_write']);
export type OfficeWritePurpose = z.infer<typeof officeWritePurposeSchema>;

const purposeStatusSchema = z.object({
  purpose: officeWritePurposeSchema,
  status: z.enum(['disconnected', 'connected', 'reconnect', 'permission_denied']),
  connectionId: z.string().uuid().nullable(),
  grantRevision: z.string().uuid().nullable(),
  displayName: z.string().nullable(),
  scopes: z.array(z.string()),
  updatedAt: z.string().nullable(),
});

const statusResponseSchema = z.object({
  ownerId: z.string().uuid(),
  configured: z.boolean(),
  purposes: z.array(purposeStatusSchema),
});

const oauthUrlSchema = z.object({
  url: z.string().url(),
});

const deviceStartSchema = z.object({
  attemptId: z.string().uuid(),
  userCode: z.string(),
  verificationUrl: z.string().url(),
  qr: z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
  expiresIn: z.number().int().positive(),
  intervalSeconds: z.number().int().positive(),
});

const deviceCheckSchema = z.object({
  status: z.enum([
    'pending',
    'slow_down',
    'connected',
    'denied',
    'expired',
    'permission_denied',
    'failed',
  ]),
  retryAfterSeconds: z.number().int().positive().optional(),
});

export type OfficeWritePurposeStatus = z.infer<typeof purposeStatusSchema>;
export type OfficeWriteStatusResponse = z.infer<typeof statusResponseSchema>;
export type OfficeWriteDeviceStart = z.infer<typeof deviceStartSchema>;

export class OfficeWriteSessionChanged extends Error {}

export function isOfficeWriteSessionChanged(error: unknown): boolean {
  return (
    error instanceof OfficeWriteSessionChanged ||
    (error instanceof ApiReadError &&
      error.status === 403 &&
      typeof error.details === 'object' &&
      error.details !== null &&
      'reason' in error.details &&
      error.details.reason === 'CSRF_MISMATCH')
  );
}

async function readMe(signal?: AbortSignal) {
  const result = await api.api.v1.me.get({ fetch: { signal } });
  const { user, csrf_token } = MeSchema.parse(await readEnvelope(result));
  if (!csrf_token) throw new OfficeWriteSessionChanged('请先登录 Along。');
  return { ownerId: user.id, csrfToken: csrf_token };
}

/**
 * P2-05: Bind every mutating write-grant action to the exact owner whose status
 * is displayed in the panel. Rejects if another tab switched Along accounts.
 */
async function csrfForOwner(expectedOwnerId: string, signal?: AbortSignal): Promise<string> {
  const current = await readMe(signal);
  if (current.ownerId !== expectedOwnerId) {
    throw new OfficeWriteSessionChanged('Along 登录账号已切换，请刷新页面后重新操作。');
  }
  return current.csrfToken;
}

async function postJson(path: string, body: object, ownerId: string, signal?: AbortSignal) {
  const token = await csrfForOwner(ownerId, signal);
  const response = await fetch(`${base}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': token },
    body: JSON.stringify(body),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  if (response.status === 401) throw new OfficeWriteSessionChanged('请先登录 Along。');
  return readEnvelope(response);
}

export function officeWriteError(error: unknown, fallback: string): string {
  if (error instanceof OfficeWriteSessionChanged) return error.message;
  if (error instanceof ApiReadError && error.publicMessage) return error.publicMessage;
  if (error instanceof Error && error.name !== 'ZodError' && error.message) return error.message;
  return fallback;
}

export const officeWriteApi = {
  async loadWithOwner(
    signal?: AbortSignal,
  ): Promise<{ ownerId: string; status: OfficeWriteStatusResponse }> {
    // P2-05: Bind ownerId from the exact same status response (no separate preflight /me window).
    const response = await fetch(base, { cache: 'no-store', signal });
    if (response.status === 401) throw new OfficeWriteSessionChanged('请先登录 Along。');
    const status = statusResponseSchema.parse(await readEnvelope(response));
    return { ownerId: status.ownerId, status };
  },
  async status(signal?: AbortSignal): Promise<OfficeWriteStatusResponse> {
    const response = await fetch(base, { cache: 'no-store', signal });
    if (response.status === 401) throw new OfficeWriteSessionChanged('请先登录 Along。');
    return statusResponseSchema.parse(await readEnvelope(response));
  },
  async beginOAuth(purpose: OfficeWritePurpose, ownerId: string): Promise<{ url: string }> {
    return oauthUrlSchema.parse(await postJson('authorize', { purpose }, ownerId));
  },
  async startDevice(purpose: OfficeWritePurpose, ownerId: string): Promise<OfficeWriteDeviceStart> {
    return deviceStartSchema.parse(await postJson('device/start', { purpose }, ownerId));
  },
  async checkDevice(attemptId: string, ownerId: string) {
    return deviceCheckSchema.parse(await postJson('device/check', { attemptId }, ownerId));
  },
  async disconnect(purpose: OfficeWritePurpose, ownerId: string) {
    return postJson('disconnect', { purpose }, ownerId);
  },
};
