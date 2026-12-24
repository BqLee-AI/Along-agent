import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { forbidden, notReady, validationError } from '../../platform/errors.js';
import { createChannelBindings } from './bindings.js';
import { readInboundAuthorizationState, upsertInboundAuthorization } from './inbound.js';
import { readNotificationPreferences, upsertNotificationPreference } from './preferences.js';
import { lockPersonalBot } from '../bots/public.js';

const base = '/api/v1/channels/wechat';
export const channelPreferenceWritePath = `${base}/preferences`;
export const channelInboundWritePath = `${base}/inbound`;
const inboundBody = z.discriminatedUnion('enabled', [
  z
    .object({
      enabled: z.literal(true),
      binding_id: z
        .string()
        .uuid()
        .transform((id) => id.toLowerCase()),
      default_bot_id: z
        .string()
        .uuid()
        .transform((id) => id.toLowerCase()),
    })
    .strict(),
  z
    .object({
      enabled: z.literal(false),
      binding_id: z
        .string()
        .uuid()
        .transform((id) => id.toLowerCase()),
    })
    .strict(),
]);
const preferenceBody = z.discriminatedUnion('enabled', [
  z
    .object({
      source_kind: z.enum(['reminder', 'approval_notice']),
      enabled: z.literal(true),
      binding_id: z
        .string()
        .uuid()
        .transform((id) => id.toLowerCase()),
    })
    .strict(),
  z
    .object({
      source_kind: z.enum(['reminder', 'approval_notice']),
      enabled: z.literal(false),
      binding_id: z
        .string()
        .uuid()
        .transform((id) => id.toLowerCase())
        .optional(),
    })
    .strict(),
]);
const pollBody = z
  .object({
    pair_id: z
      .string()
      .uuid()
      .transform((id) => id.toLowerCase()),
    pin: z
      .string()
      .regex(/^\d{1,16}$/)
      .optional(),
  })
  .strict();

export function createChannelsController(pool: Pool | null, access: HttpAccess) {
  const controller = new Elysia({ name: 'channels', strictPath: true });
  const bindings = pool ? createChannelBindings(pool) : null;
  const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';

  async function admitted(request: Request, write = false) {
    const actor = await access.requireActor(request);
    if (!actor.sessionId) throw forbidden('Signed session required');
    if (write) {
      if (request.headers.get('origin') !== origin) throw forbidden('Origin mismatch');
      await access.csrf(request, actor);
    }
    if (!bindings) throw notReady();
    return { owner: actor.ownerId, bindings };
  }

  return controller
    .get(base, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const { owner, bindings } = await admitted(request);
      return okEnvelope(await bindings.status(owner), access.requestId(request));
    })
    .get(channelPreferenceWritePath, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const { owner } = await admitted(request);
      return okEnvelope(await readNotificationPreferences(pool!, owner), access.requestId(request));
    })
    .put(
      channelPreferenceWritePath,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner } = await admitted(request, true);
        const body = preferenceBody.safeParse(await access.json(request));
        if (!body.success) throw validationError('Invalid channel preference request');
        return okEnvelope(
          await upsertNotificationPreference(pool!, owner, {
            sourceKind: body.data.source_kind,
            enabled: body.data.enabled,
            ...(body.data.enabled ? { expectedBindingId: body.data.binding_id } : {}),
          }),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .get(channelInboundWritePath, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const { owner } = await admitted(request);
      return okEnvelope(
        await readInboundAuthorizationState(pool!, owner),
        access.requestId(request),
      );
    })
    .put(
      channelInboundWritePath,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner } = await admitted(request, true);
        const body = inboundBody.safeParse(await access.json(request));
        if (!body.success) throw validationError('Invalid channel inbound authorization request');
        return okEnvelope(
          await upsertInboundAuthorization(pool!, owner, {
            enabled: body.data.enabled,
            expectedBindingId: body.data.binding_id,
            ...(body.data.enabled ? { defaultBotId: body.data.default_bot_id } : {}),
            validateBot: async (client, ownerId, botId) => {
              const bot = await lockPersonalBot(client, ownerId, botId);
              if (!bot) throw validationError('Selected Bot not found');
              if (bot.read_only)
                throw validationError('Read-only history Bot cannot be used for IM inbound');
            },
          }),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/pair`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner, bindings } = await admitted(request, true);
        return okEnvelope(await bindings.begin(owner), access.requestId(request));
      },
      { parse: 'none' },
    )
    .get(channelInboundWritePath, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const { owner } = await admitted(request);
      return okEnvelope(
        await readInboundAuthorizationState(pool!, owner),
        access.requestId(request),
      );
    })
    .put(
      channelInboundWritePath,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner } = await admitted(request, true);
        const body = inboundBody.safeParse(await access.json(request));
        if (!body.success) throw validationError('Invalid channel inbound authorization request');
        return okEnvelope(
          await upsertInboundAuthorization(pool!, owner, {
            enabled: body.data.enabled,
            expectedBindingId: body.data.binding_id,
            ...(body.data.enabled ? { defaultBotId: body.data.default_bot_id } : {}),
            validateBot: async (client, ownerId, botId) => {
              const bot = await lockPersonalBot(client, ownerId, botId);
              if (!bot) throw validationError('Selected Bot not found');
              if (bot.read_only)
                throw validationError('Read-only history Bot cannot be used for IM inbound');
            },
          }),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/poll`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner, bindings } = await admitted(request, true);
        const body = pollBody.safeParse(await access.json(request));
        if (!body.success) throw validationError('Invalid WeChat pairing request');
        return okEnvelope(
          await bindings.poll(owner, body.data.pair_id, body.data.pin),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .get(channelInboundWritePath, async ({ request, set }) => {
      set.headers['cache-control'] = 'no-store';
      const { owner } = await admitted(request);
      return okEnvelope(
        await readInboundAuthorizationState(pool!, owner),
        access.requestId(request),
      );
    })
    .put(
      channelInboundWritePath,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner } = await admitted(request, true);
        const body = inboundBody.safeParse(await access.json(request));
        if (!body.success) throw validationError('Invalid channel inbound authorization request');
        return okEnvelope(
          await upsertInboundAuthorization(pool!, owner, {
            enabled: body.data.enabled,
            expectedBindingId: body.data.binding_id,
            ...(body.data.enabled ? { defaultBotId: body.data.default_bot_id } : {}),
            validateBot: async (client, ownerId, botId) => {
              const bot = await lockPersonalBot(client, ownerId, botId);
              if (!bot) throw validationError('Selected Bot not found');
              if (bot.read_only)
                throw validationError('Read-only history Bot cannot be used for IM inbound');
            },
          }),
          access.requestId(request),
        );
      },
      { parse: 'none' },
    )
    .post(
      `${base}/test`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner, bindings } = await admitted(request, true);
        return okEnvelope(await bindings.test(owner), access.requestId(request));
      },
      { parse: 'none' },
    )
    .delete(
      base,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { owner, bindings } = await admitted(request, true);
        return okEnvelope(await bindings.remove(owner), access.requestId(request));
      },
      { parse: 'none' },
    );
}
