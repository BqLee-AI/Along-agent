import {
  OfficeWritePurposeSchema,
  OfficeWriteStatusResponseSchema,
  type OfficeWritePurpose,
  type OfficeWritePurposeStatus,
  type OfficeWriteStatusResponse,
} from '@along/contracts';
import { z } from 'zod';
import {
  ApiReadError,
  getEnvelope,
  isCsrfMismatch,
  requireOwnerCsrf,
  sendEnvelope,
} from '@/shared/http/client';

const base = '/api/v1/office/write';

export const officeWritePurposeSchema = OfficeWritePurposeSchema;
export type { OfficeWritePurpose, OfficeWritePurposeStatus, OfficeWriteStatusResponse };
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

export class OfficeWriteSessionChanged extends Error {}

const onUnauthorized = (): never => {
  throw new OfficeWriteSessionChanged('请先登录 Along。');
};

export function isOfficeWriteSessionChanged(error: unknown): boolean {
  return error instanceof OfficeWriteSessionChanged || isCsrfMismatch(error);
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
  status: async (signal?: AbortSignal): Promise<OfficeWriteStatusResponse> =>
    OfficeWriteStatusResponseSchema.parse(await getEnvelope(base, signal, { onUnauthorized })),
  beginOAuth: async (purpose: OfficeWritePurpose, ownerId: string, signal?: AbortSignal) =>
    oauthUrlSchema.parse(await postJson('authorize', { purpose }, ownerId, signal)),
  startDevice: async (purpose: OfficeWritePurpose, ownerId: string, signal?: AbortSignal) =>
    deviceStartSchema.parse(await postJson('device/start', { purpose }, ownerId, signal)),
  checkDevice: (attemptId: string, ownerId: string, signal?: AbortSignal) =>
    postJson<OfficeWriteDeviceCheck>('device/check', { attemptId }, ownerId, signal),
  disconnect: (purpose: OfficeWritePurpose, ownerId: string, signal?: AbortSignal) =>
    postJson('disconnect', { purpose }, ownerId, signal),
};
