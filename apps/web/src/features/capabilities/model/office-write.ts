import {
  OfficeWritePurposeSchema,
  OfficeWriteStatusResponseSchema,
  type OfficeWritePurpose,
  type OfficeWritePurposeStatus,
  type OfficeWriteStatusResponse,
} from '@along/contracts';
import { z } from 'zod';
import { ApiReadError, getEnvelope, requireOwnerCsrf, sendEnvelope } from '@/shared/http/client';

const base = '/api/v1/office/write';

export const officeWritePurposeSchema = OfficeWritePurposeSchema;
export type { OfficeWritePurpose, OfficeWritePurposeStatus, OfficeWriteStatusResponse };

const oauthUrlSchema = z.object({ url: z.string().url() });
const deviceStartSchema = z.object({
  attemptId: z.string().uuid(),
  userCode: z.string(),
  verificationUrl: z.string().url(),
  qr: z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/),
  expiresIn: z.number().int().positive(),
  intervalSeconds: z.number().int().positive(),
});

export type OfficeWriteDeviceStart = z.infer<typeof deviceStartSchema>;
export type OfficeWriteDeviceCheck = {
  status:
    | 'pending'
    | 'slow_down'
    | 'connected'
    | 'denied'
    | 'expired'
    | 'permission_denied'
    | 'failed';
  retryAfterSeconds?: number;
};

export class OfficeWriteSessionChanged extends Error {}

const onUnauthorized = (): never => {
  throw new OfficeWriteSessionChanged('请先登录 Along。');
};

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

async function postJson<T>(path: string, body: object, ownerId: string, signal?: AbortSignal) {
  const csrf = await requireOwnerCsrf(ownerId, signal, (msg) => new OfficeWriteSessionChanged(msg));
  return sendEnvelope<T>(`${base}/${path}`, {
    method: 'POST',
    csrf,
    body,
    signal,
    redirect: 'error',
    onUnauthorized,
  });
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
    const status = OfficeWriteStatusResponseSchema.parse(
      await getEnvelope(base, signal, { onUnauthorized }),
    );
    return { ownerId: status.ownerId, status };
  },
  async status(signal?: AbortSignal): Promise<OfficeWriteStatusResponse> {
    return OfficeWriteStatusResponseSchema.parse(
      await getEnvelope(base, signal, { onUnauthorized }),
    );
  },
  async beginOAuth(purpose: OfficeWritePurpose, ownerId: string): Promise<{ url: string }> {
    return oauthUrlSchema.parse(await postJson('authorize', { purpose }, ownerId));
  },
  async startDevice(purpose: OfficeWritePurpose, ownerId: string): Promise<OfficeWriteDeviceStart> {
    return deviceStartSchema.parse(await postJson('device/start', { purpose }, ownerId));
  },
  checkDevice(attemptId: string, ownerId: string) {
    return postJson<OfficeWriteDeviceCheck>('device/check', { attemptId }, ownerId);
  },
  disconnect(purpose: OfficeWritePurpose, ownerId: string) {
    return postJson('disconnect', { purpose }, ownerId);
  },
};
