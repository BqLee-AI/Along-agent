import {
  ConversationListPageSchema,
  SkillMetadataSchema,
  SkillToolsMetadataSchema,
} from '@along/contracts';
import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { z } from 'zod';
import { idempotencyKeyOf, queryOf, type HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import { forbidden, notReady, validationError } from '../../platform/errors.js';
import {
  ActionKeySchema,
  createBotConversation,
  getConversationList,
} from '../conversations/public.js';
import { skillToolsFormat, skillToolsReply } from '../skills/public.js';
import { readBotOpening } from './opening.js';
import {
  createPersonalBot,
  getPersonalBot,
  getPersonalBotSkills,
  listPersonalBots,
  updatePersonalBot,
  type BotToolCatalogBudgetValidator,
} from './public.js';
import {
  FormattedPersonalBotSchema,
  LegacyPersonalBotListSchema,
  LegacyPersonalBotSchema,
  PersonalBotConfigSchema,
  PersonalBotFormatQuerySchema,
  PersonalBotListQuerySchema,
  PersonalBotListSchema,
  UpdatePersonalBotSchema,
  type PersonalBot,
  type PersonalBotFormat,
} from './schemas.js';

export const botWriteScopes = ['/api/v1/bots'] as const;
const ConversationCreatedSchema = z.object({ conversation_id: z.string().uuid() }).strict();
const BotConversationBodySchema = z.object({}).strict();
const botResponse = responses(z.union([FormattedPersonalBotSchema, LegacyPersonalBotSchema]));
const botCreatedResponse = responses(
  z.union([
    FormattedPersonalBotSchema.extend({ opening_conversation_id: z.string().uuid() }),
    LegacyPersonalBotSchema.extend({ opening_conversation_id: z.string().uuid() }),
    FormattedPersonalBotSchema,
    LegacyPersonalBotSchema,
  ]),
);

function botFormatOf(request: Request) {
  const query = PersonalBotFormatQuerySchema.safeParse(queryOf(request));
  if (!query.success) throw validationError('invalid Bot format');
  return query.data.format;
}

function personalBotReply(bot: PersonalBot, format: PersonalBotFormat | undefined) {
  if (format) return { ...bot, format };
  if (bot.config.avatar === undefined) return bot;
  const config = { ...bot.config };
  delete config.avatar;
  return { ...bot, config };
}

function botIdOf(path: string) {
  return literalUuidAt(path, 3, 'Bot not found').toLowerCase();
}

function validateBotPath({ path, params }: { path: string; params: { botId: string } }) {
  params.botId = botIdOf(path);
}

export interface BotControllerOptions {
  validateToolCatalogBudget: BotToolCatalogBudgetValidator;
}

export function createBotController(
  pool: Pool | null,
  access: HttpAccess,
  options: BotControllerOptions,
) {
  function db() {
    if (!pool) throw notReady();
    return pool;
  }
  const baseParser = access.parser();
  // Enforce the extension_token zero-privilege gate on raw parsed JSON BEFORE Elysia runs
  // PersonalBotConfigSchema member validation, idempotency replay, or any DB resource lookup.
  const parseBotCreateBody = async ({ request }: { request: Request }) => {
    const rawBody = await baseParser({ request });
    const actor = await access.requireActor(request);
    if (
      actor.authKind === 'extension_token' &&
      rawBody !== null &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      Object.hasOwn(rawBody, 'mcp_bindings')
    ) {
      const bindings = (rawBody as Record<string, unknown>).mcp_bindings;
      if (Array.isArray(bindings) && bindings.length > 0) {
        throw forbidden('extension tokens can only create zero-privilege personal Bots');
      }
    }
    return rawBody;
  };
  return new Elysia({ name: 'bots', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => ({
      actor: await access.requireActor(request),
      requestId: access.requestId(request),
    }))
    .get(
      '/api/v1/bots',
      async ({ actor, request, requestId }) => {
        const query = PersonalBotListQuerySchema.safeParse(queryOf(request));
        if (!query.success) throw validationError('invalid Bot list format or cursor');
        const { format, cursor } = query.data;
        if (!format) return okEnvelope(await listPersonalBots(db(), actor.ownerId), requestId);
        const page = await listPersonalBots(db(), actor.ownerId, { cursor });
        return okEnvelope({ format, ...page }, requestId);
      },
      { response: responses(z.union([PersonalBotListSchema, LegacyPersonalBotListSchema])) },
    )
    .post(
      '/api/v1/bots',
      async ({ actor, body, request, requestId }) => {
        const format = botFormatOf(request);
        if (!format && body.avatar !== undefined)
          throw validationError('Bot avatar requires format=avatars-v1');
        // Extension pairing tokens may only create zero-privilege personal chat Bots;
        // attaching tools, skills, workspaces, MCP bindings, or custom model selections requires the full Web session.
        if (actor.authKind === 'extension_token') {
          if (
            body.tool_ids.length > 0 ||
            body.workspace_ids.length > 0 ||
            (body.skill_ids && body.skill_ids.length > 0) ||
            (body.mcp_bindings && body.mcp_bindings.length > 0) ||
            body.model_selection !== null
          ) {
            throw forbidden('extension tokens can only create zero-privilege personal Bots');
          }
        }
        const key = idempotencyKeyOf(request);
        if (key !== null && !ActionKeySchema.safeParse(key).success)
          throw validationError('invalid Bot creation idempotency key');
        const { opening_conversation_id, ...bot } = await createPersonalBot(
          db(),
          actor,
          body,
          key,
          options.validateToolCatalogBudget,
        );
        const reply = personalBotReply(bot, format);
        return okEnvelope(key === null ? reply : { ...reply, opening_conversation_id }, requestId);
      },
      {
        parse: parseBotCreateBody,
        body: PersonalBotConfigSchema,
        response: botCreatedResponse,
      },
    )
    .get(
      '/api/v1/bots/:botId',
      async ({ actor, path, request, requestId }) => {
        const botId = botIdOf(path);
        const format = botFormatOf(request);
        const bot = await getPersonalBot(db(), actor.ownerId, botId);
        return okEnvelope(personalBotReply(bot, format), requestId);
      },
      { response: botResponse },
    )
    .get(
      '/api/v1/bots/:botId/opening',
      async ({ actor, path, requestId }) =>
        okEnvelope(await readBotOpening(db(), actor.ownerId, botIdOf(path)), requestId),
      {
        response: responses(
          z
            .object({
              conversation_id: z.string().uuid().nullable(),
              pending: z.boolean(),
              memory_status: z.enum(['available', 'partial']).nullable(),
              memory_refs: z
                .array(
                  z
                    .object({ id: z.string().uuid(), revision: z.number().int().positive() })
                    .strict(),
                )
                .nullable(),
            })
            .strict(),
        ),
      },
    )
    .get(
      '/api/v1/bots/:botId/skills',
      async ({ actor, path, request, requestId }) => {
        const full = skillToolsFormat(queryOf(request).format);
        const items = await getPersonalBotSkills(db(), actor.ownerId, botIdOf(path));
        return okEnvelope({ items: items.map((item) => skillToolsReply(item, full)) }, requestId);
      },
      {
        response: responses(
          z.union([
            z.object({ items: z.array(SkillMetadataSchema) }).strict(),
            z.object({ items: z.array(SkillToolsMetadataSchema) }).strict(),
          ]),
        ),
      },
    )
    .post(
      '/api/v1/bots/:botId',
      async ({ actor, params, body: { revision, ...config }, request, requestId }) => {
        const format = botFormatOf(request);
        if (!format && config.avatar !== undefined)
          throw validationError('Bot avatar requires format=avatars-v1');
        const bot = await updatePersonalBot(
          db(),
          actor,
          params.botId,
          revision,
          config,
          !format,
          options.validateToolCatalogBudget,
        );
        return okEnvelope(personalBotReply(bot, format), requestId);
      },
      {
        parse: access.parser(),
        transform: validateBotPath,
        body: UpdatePersonalBotSchema,
        response: botResponse,
      },
    )
    .get(
      '/api/v1/bots/:botId/conversations',
      async ({ actor, path, request, requestId }) =>
        okEnvelope(
          await getConversationList({ pool }, actor.ownerId, queryOf(request), botIdOf(path)),
          requestId,
        ),
      { response: responses(ConversationListPageSchema) },
    )
    .post(
      '/api/v1/bots/:botId/conversations',
      async ({ actor, params, request, requestId }) => {
        const key = ActionKeySchema.safeParse(idempotencyKeyOf(request));
        if (!key.success) throw validationError('invalid conversation creation idempotency key');
        return okEnvelope(
          await createBotConversation(db(), actor, params.botId, key.data),
          requestId,
        );
      },
      {
        parse: access.parser(),
        transform: validateBotPath,
        body: BotConversationBodySchema,
        response: responses(ConversationCreatedSchema),
      },
    );
}
