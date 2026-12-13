import { Elysia } from 'elysia';
import { z } from 'zod';
import type { HttpAccess } from '../../../http/access.js';
import { okEnvelope } from '../../../http/errors.js';
import {
  ApplicationError,
  forbidden,
  notReady,
  stateConflict,
  validationError,
} from '../../../platform/errors.js';
import { FeishuError, officeLearningPath as base, purposes } from './feishu.js';
import { LocalAccessChanged, type Viewer } from './grant-store.js';
import type { OAuthResult } from './oauth.js';
import type { OfficeLearning } from './public.js';

const rootKind = z.enum(['wiki', 'drive']);
const rootId = z.string().regex(/^[a-zA-Z0-9._@-]{1,300}$/u);
const cursor = z.string().min(1).max(4096);
const action = z.object({ purpose: purposes }).strict();
const authorizationState = /^[A-Za-z0-9_-]{43}$/u;

async function withFeishu<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof LocalAccessChanged)
      throw stateConflict('飞书连接已更改，请重试。', { reason: 'OFFICE_RECONNECT' });
    if (!(error instanceof FeishuError)) throw error;
    switch (error.reason) {
      case 'reconnect':
        throw stateConflict('飞书授权已失效，请重新连接。', { reason: 'OFFICE_RECONNECT' });
      case 'missing_scope':
      case 'permission_denied':
      case 'not_found':
        throw new ApplicationError(
          403,
          'FORBIDDEN',
          '飞书不允许读取该范围，请检查权限或重新授权。',
          { reason: 'OFFICE_PERMISSION_DENIED' },
        );
      default:
        throw notReady('飞书暂时不可用，请稍后重试。');
    }
  }
}

export function createOfficeLearningController(
  service: OfficeLearning | null,
  access: HttpAccess,
  origin = process.env.APP_ORIGIN ?? 'http://localhost:3000',
) {
  const app = new Elysia({ name: 'office-learning', strictPath: true });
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
    run: (learning: OfficeLearning, viewer: Viewer, input: z.output<S>) => Promise<T>,
  ) {
    return app.post(
      `${base}/${path}`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const viewer = await signed(request);
        if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin)
          throw forbidden('Origin mismatch');
        const input = schema.safeParse(await parse({ request }));
        if (!input.success) throw validationError('无效的飞书连接请求。');
        if (!service) throw notReady('Office learning storage is unavailable');
        return okEnvelope(
          await withFeishu(() => run(service, viewer, input.data)),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    );
  }

  app.get(base, async ({ request, set }) => {
    set.headers['cache-control'] = 'no-store';
    const viewer = await signed(request);
    if (!service) throw notReady('Office learning storage is unavailable');
    return okEnvelope(await service.status(viewer), access.requestId(request));
  });
  app.get(`${base}/roots`, async ({ request, set }) => {
    set.headers['cache-control'] = 'no-store';
    const viewer = await signed(request);
    if (!service) throw notReady('Office learning storage is unavailable');
    const url = new URL(request.url);
    const input = z
      .object({ kind: rootKind, parent: rootId.optional(), page: cursor.optional() })
      .safeParse(Object.fromEntries(url.searchParams));
    if (!input.success || (input.data.kind === 'wiki' && input.data.parent))
      throw validationError('无效的飞书目录。');
    const { kind, parent, page } = input.data;
    return okEnvelope(
      await withFeishu(() => service.browse(viewer, kind, parent, page)),
      access.requestId(request),
    );
  });
  app.get(`${base}/callback`, async ({ request }) => {
    const url = new URL(request.url);
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    let result: OAuthResult = 'expired';
    if (
      service &&
      state &&
      authorizationState.test(state) &&
      (!code || code.length <= 1024) &&
      url.searchParams.getAll('code').length <= 1 &&
      url.searchParams.getAll('state').length === 1
    ) {
      const actor = await access.actor(request);
      if (actor?.sessionId)
        result = await service.finish(
          { ownerId: actor.ownerId, sessionId: actor.sessionId },
          state,
          code,
          url.searchParams.has('error'),
        );
    }
    return new Response(null, {
      status: 303,
      headers: {
        location: `/connectors?app=feishu&office_oauth=${result}`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      },
    });
  });
  post('authorize', action, (learning, viewer, { purpose }) => learning.begin(viewer, purpose));
  post('device/start', action, (learning, viewer, { purpose }) =>
    learning.startDevice(viewer, purpose),
  );
  post(
    'device/check',
    z.object({ attemptId: z.string().uuid() }).strict(),
    (learning, viewer, { attemptId }) => learning.checkDevice(viewer, attemptId),
  );
  post('disconnect', action, (learning, viewer, { purpose }) =>
    learning.disconnect(viewer, purpose),
  );
  post(
    'add-root',
    z.object({ selection: z.string().min(1).max(8192) }).strict(),
    async (learning, viewer, { selection }) => {
      await learning.addRoot(viewer, selection);
      return { added: true };
    },
  );
  post(
    'remove-root',
    z.object({ id: z.string().uuid() }).strict(),
    async (learning, viewer, { id }) => {
      await learning.removeRoot(viewer, id);
      return { removed: true };
    },
  );
  return app;
}
