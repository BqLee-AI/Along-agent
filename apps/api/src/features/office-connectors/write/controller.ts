import { Elysia } from 'elysia';
import { z } from 'zod';
import { OfficeWritePurposeSchema } from '@along/contracts';
import type { HttpAccess } from '../../../http/access.js';
import { okEnvelope } from '../../../http/errors.js';
import {
  ApplicationError,
  forbidden,
  notReady,
  stateConflict,
  validationError,
} from '../../../platform/errors.js';
import type { Viewer } from '../learning/grant-store.js';
import { FeishuWriteError, officeWritePath as base } from './feishu-write.js';
import type { WriteOAuthResult } from './auth.js';
import { LocalWriteAccessChanged } from './grants.js';
import type { OfficeWriteService } from './index.js';

const purposeBody = z.object({ purpose: OfficeWritePurposeSchema }).strict();
const authStateRe = /^[A-Za-z0-9_-]{43}$/u;

async function mapFeishuWriteError<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof LocalWriteAccessChanged) {
      throw stateConflict('飞书写授权状态已变更，请重试。', { reason: 'OFFICE_WRITE_CHANGED' });
    }
    if (!(error instanceof FeishuWriteError)) throw error;
    switch (error.reason) {
      case 'reconnect':
        throw stateConflict('飞书写授权已失效，请重新连接。', { reason: 'OFFICE_WRITE_RECONNECT' });
      case 'missing_scope':
      case 'permission_denied':
      case 'not_found':
        throw new ApplicationError(403, 'FORBIDDEN', '飞书未授予所需的写入权限，请重新授权。', {
          reason: 'OFFICE_WRITE_PERMISSION_DENIED',
        });
      default:
        throw notReady('飞书写授权服务暂时不可用，请稍后重试。');
    }
  }
}

export const officeWriteScope = base;

export function createOfficeWriteController(
  service: OfficeWriteService | null,
  access: HttpAccess,
  origin = process.env.APP_ORIGIN ?? 'http://localhost:3000',
) {
  const app = new Elysia({ name: 'office-write', strictPath: true });
  const expectedOrigin = URL.parse(origin)?.origin;
  const parse = access.parser();

  async function signed(request: Request): Promise<Viewer> {
    const actor = await access.requireActor(request);
    if (!actor.sessionId) throw forbidden('Signed session required');
    return { ownerId: actor.ownerId, sessionId: actor.sessionId };
  }

  function post<S extends z.ZodTypeAny, T>(
    path: string,
    schema: S,
    run: (svc: OfficeWriteService, viewer: Viewer, input: z.output<S>) => Promise<T>,
  ) {
    return app.post(
      `${base}/${path}`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const viewer = await signed(request);
        if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin) {
          throw forbidden('Origin mismatch');
        }
        const input = schema.safeParse(await parse({ request }));
        if (!input.success) throw validationError('无效的飞书写授权请求。');
        if (!service) throw notReady('飞书写授权暂不可用。');
        return okEnvelope(
          await mapFeishuWriteError(() => run(service, viewer, input.data)),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    );
  }

  app.get(base, async ({ request, set }) => {
    set.headers['cache-control'] = 'no-store';
    const viewer = await signed(request);
    if (!service) throw notReady('飞书写授权暂不可用。');
    return okEnvelope(await service.grants.status(viewer), access.requestId(request));
  });

  app.get(`${base}/callback`, async ({ request }) => {
    const url = new URL(request.url);
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    let result: WriteOAuthResult = 'expired';
    if (
      service &&
      state &&
      authStateRe.test(state) &&
      (!code || code.length <= 1024) &&
      url.searchParams.getAll('code').length <= 1 &&
      url.searchParams.getAll('state').length === 1
    ) {
      const actor = await access.actor(request);
      if (actor?.sessionId) {
        result = await service.auth.finishOAuth(
          { ownerId: actor.ownerId, sessionId: actor.sessionId },
          state,
          code,
          url.searchParams.has('error'),
        );
      }
    }
    return new Response(null, {
      status: 303,
      headers: {
        location: `/connectors?app=feishu&office_write_oauth=${result}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    });
  });

  post('authorize', purposeBody, (svc, viewer, { purpose }) =>
    svc.auth.beginOAuth(viewer, purpose),
  );
  post('device/start', purposeBody, (svc, viewer, { purpose }) =>
    svc.auth.startDevice(viewer, purpose),
  );
  post(
    'device/check',
    z.object({ attemptId: z.string().uuid() }).strict(),
    (svc, viewer, { attemptId }) => svc.auth.checkDevice(viewer, attemptId),
  );
  post('disconnect', purposeBody, (svc, viewer, { purpose }) =>
    svc.grants.disconnect(viewer, purpose),
  );

  return app;
}
