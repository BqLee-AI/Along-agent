import { Elysia } from 'elysia';
import {
  ExtensionStandingPrefillCreateSchema,
  StandingActionProposalPolicySchema,
} from '@along/contracts';
import { z } from 'zod';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { forbidden, notFound, notReady, validationError } from '../../platform/errors.js';
import type { StandingAction, StandingTasksService } from './public.js';
import { cadenceSchema } from './schedule.js';

export const standingTaskWriteScope = '/api/v1/standing-tasks';
const base = standingTaskWriteScope;
const uuid = z.string().uuid();
const receipt = z.strictObject({ requestId: uuid });
const definition = receipt.extend({
  title: z.string().trim().min(1).max(120),
  botId: uuid,
  scope: z.string().trim().min(1).max(2000),
  output: z.string().trim().min(1).max(2000),
  sources: z
    .array(
      z.strictObject({
        kind: z.enum(['document', 'calendar', 'memory', 'email']),
        id: z.string().trim().min(1).max(128),
      }),
    )
    .min(1)
    .max(12),
  destination: z.strictObject({
    provider_id: uuid,
    model_id: z.string().trim().min(1).max(512),
    version_id: uuid,
  }),
  cadence: cadenceSchema,
  timezone: z.string({ required_error: '请选择时区。' }).trim().min(1, '请选择时区。').max(96),
  fold: z.enum(['none', 'first', 'second']),
  delivery: z.enum(['conversation', 'brief', 'wechat']),
  deliverOnlyOnChange: z.boolean().default(true),
  actionProposalPolicy: StandingActionProposalPolicySchema.optional(),
});
const edit = definition.extend({ revision: z.number().int().positive().max(2_147_483_647) });
const prefill = z.strictObject({ conversationId: uuid, messageId: uuid });
const actions = z.enum([
  'pause',
  'resume',
  'stop',
  'trial',
] as const satisfies readonly StandingAction[]);
const noAutoParse = { parse: 'none' } as const;

function routeId(raw: string) {
  const parsed = uuid.safeParse(raw);
  if (!parsed.success) throw notFound('找不到这条常事。');
  return parsed.data;
}

export function createStandingTasksController(
  service: StandingTasksService | undefined,
  access: HttpAccess,
) {
  const expectedOrigin = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000')?.origin;
  async function signed(request: Request) {
    const actor = await access.requireActor(request);
    if (!actor.sessionId) throw forbidden('请先登录 Along。');
    if (!service) throw notReady('常事服务暂不可用。');
    return { service, actor: { ownerId: actor.ownerId, sessionId: actor.sessionId } };
  }
  const parse = access.parser();
  async function write<T>(request: Request, schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
    const context = await signed(request);
    if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin)
      throw forbidden('Origin mismatch');
    const parsed = schema.safeParse(await parse({ request }));
    if (!parsed.success)
      throw validationError(parsed.error.issues[0]?.message ?? '请确认常事设置。');
    return { ...context, input: parsed.data };
  }
  return new Elysia({ name: 'standing-tasks', strictPath: true })
    .get(base, async ({ request }) => {
      const { service, actor } = await signed(request);
      return okEnvelope({ items: await service.list(actor) }, access.requestId(request));
    })
    .get(`${base}/options`, async ({ request }) => {
      const { service, actor } = await signed(request);
      return okEnvelope(await service.options(actor), access.requestId(request));
    })
    .get(`${base}/brief`, async ({ request }) => {
      const { service, actor } = await signed(request);
      return okEnvelope({ items: await service.brief(actor) }, access.requestId(request));
    })
    .get(`${base}/extension-prefill/:ref`, async ({ request, params }) => {
      const { service, actor } = await signed(request);
      return okEnvelope(
        await service.readExtensionPrefill(actor, params.ref),
        access.requestId(request),
      );
    })
    .post(
      `${base}/extension-prefill`,
      async ({ request }) => {
        const actor = await access.requireActor(request);
        if (actor.authKind !== 'extension_token') {
          throw forbidden('仅限已配对浏览器扩展创建临时预填引用。');
        }
        if (!service) throw notReady('常事服务暂不可用。');
        const raw = await parse({ request });
        const parsed = ExtensionStandingPrefillCreateSchema.safeParse(raw);
        if (!parsed.success) {
          throw validationError(parsed.error.issues[0]?.message ?? '请确认网页预填内容。');
        }
        return okEnvelope(
          await service.createExtensionPrefill(
            {
              ownerId: actor.ownerId,
              sessionId: actor.sessionId,
              extensionTokenId: actor.extensionTokenId ?? null,
              authKind: actor.authKind,
            },
            parsed.data,
          ),
          access.requestId(request),
        );
      },
      noAutoParse,
    )
    .get(`${base}/:id`, async ({ request, params }) => {
      const { service, actor } = await signed(request);
      return okEnvelope(await service.get(actor, routeId(params.id)), access.requestId(request));
    })
    .get(`${base}/:id/runs`, async ({ request, params, query }) => {
      const { service, actor } = await signed(request);
      const focusRunId = query.runId === undefined ? undefined : routeId(query.runId);
      return okEnvelope(
        { items: await service.runs(actor, routeId(params.id), focusRunId) },
        access.requestId(request),
      );
    })
    .get(`${base}/:id/runs/:runId/draft`, async ({ request, params }) => {
      const { service, actor } = await signed(request);
      return new Response(await service.draft(actor, routeId(params.id), routeId(params.runId)), {
        headers: {
          'cache-control': 'private, no-store',
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': 'attachment; filename="along-standing-draft.md"',
          'x-content-type-options': 'nosniff',
        },
      });
    })
    .post(
      `${base}/prefill`,
      async ({ request }) => {
        const { service, actor, input } = await write(request, prefill);
        return okEnvelope(
          await service.prefill(actor, input.conversationId, input.messageId),
          access.requestId(request),
        );
      },
      noAutoParse,
    )
    .post(
      base,
      async ({ request }) => {
        const {
          service,
          actor,
          input: { requestId, ...fields },
        } = await write(request, definition);
        return okEnvelope(await service.save(actor, requestId, fields), access.requestId(request));
      },
      noAutoParse,
    )
    .post(
      `${base}/:id/edit`,
      async ({ request, params }) => {
        const {
          service,
          actor,
          input: { requestId, revision, ...fields },
        } = await write(request, edit);
        return okEnvelope(
          await service.save(actor, requestId, fields, { id: routeId(params.id), revision }),
          access.requestId(request),
        );
      },
      noAutoParse,
    )
    .post(
      `${base}/:id/:action`,
      async ({ request, params }) => {
        const { service, actor, input } = await write(request, receipt);
        const action = actions.safeParse(params.action);
        if (!action.success) throw notFound('找不到此常事操作。');
        return okEnvelope(
          await service.act(actor, routeId(params.id), action.data, input.requestId),
          access.requestId(request),
        );
      },
      noAutoParse,
    );
}
