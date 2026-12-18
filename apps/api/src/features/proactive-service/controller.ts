import { Elysia } from 'elysia';
import { z } from 'zod';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { forbidden, notReady, validationError } from '../../platform/errors.js';
import { feedbackSchema, proactiveServicePath, settingsUpdateSchema } from './model.js';
import type { ProactiveService } from './public.js';

const id = z.string().uuid();
const draftRevision = z.coerce.number().int().positive().max(2_147_483_647);

export function createProactiveServiceController(
  service: ProactiveService | null,
  access: HttpAccess,
  origin = process.env.APP_ORIGIN ?? 'http://localhost:3000',
) {
  const app = new Elysia({ name: 'proactive-service', strictPath: true });
  const parse = access.parser();
  const expectedOrigin = URL.parse(origin)?.origin;
  async function signed(request: Request) {
    const actor = await access.requireActor(request);
    if (!actor.sessionId) throw forbidden('Signed session required');
    if (!service) throw notReady('主动服务暂不可用。');
    return { actor: { ownerId: actor.ownerId, sessionId: actor.sessionId }, service };
  }
  async function posted<T>(request: Request, schema: z.ZodType<T>) {
    const context = await signed(request);
    if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin)
      throw forbidden('Origin mismatch');
    const result = schema.safeParse(await parse({ request }));
    if (!result.success) throw validationError('无效的主动服务请求。');
    return { ...context, input: result.data };
  }
  function pathId(value: string) {
    const parsed = id.safeParse(value);
    if (!parsed.success) throw validationError('无效的主动事项定位。');
    return parsed.data;
  }
  return app
    .get(proactiveServicePath, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const context = await signed(request);
      return okEnvelope(
        await context.service.readSettings(context.actor),
        access.requestId(request),
      );
    })
    .post(
      `${proactiveServicePath}/settings`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const context = await posted(request, settingsUpdateSchema);
        return okEnvelope(
          await context.service.saveSettings(context.actor, context.input),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .get(`${proactiveServicePath}/brief`, async ({ request, query, set }) => {
      set.headers['cache-control'] = 'no-store';
      const context = await signed(request);
      const live = query.live === '1' || query.live === 'true';
      return okEnvelope(
        await context.service.listBrief(context.actor, { live }),
        access.requestId(request),
      );
    })
    .get(`${proactiveServicePath}/conversations/:id`, async ({ request, params, set }) => {
      set.headers['cache-control'] = 'no-store';
      const context = await signed(request);
      return okEnvelope(
        await context.service.readConversation(context.actor, pathId(params.id)),
        access.requestId(request),
      );
    })
    .post(
      `${proactiveServicePath}/conversations/:id/feedback`,
      async ({ request, params, set }) => {
        set.headers['cache-control'] = 'no-store';
        const context = await posted(request, feedbackSchema);
        await context.service.feedback(context.actor, pathId(params.id), context.input);
        return okEnvelope({ recorded: true }, access.requestId(request));
      },
      { parse: 'none' },
    )
    .get(`${proactiveServicePath}/matters/:id/drafts/:revision`, async ({ request, params }) => {
      const context = await signed(request);
      const parsed = draftRevision.safeParse(params.revision);
      if (!parsed.success) throw validationError('无效的私人草稿版本。');
      const body = await context.service.download(context.actor, pathId(params.id), parsed.data);
      return new Response(body, {
        headers: {
          'cache-control': 'private, no-store',
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="along-draft-${parsed.data}.md"`,
          'x-content-type-options': 'nosniff',
        },
      });
    });
}
