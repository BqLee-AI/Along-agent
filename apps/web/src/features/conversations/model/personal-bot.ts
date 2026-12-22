import {
  AvatarDataUrlSchema,
  ConversationListPageSchema,
  ModelSelectionSchema,
  PersonalBotMcpBindingsSchema,
  workspaceSummarySchema,
} from '@along/contracts';
import { z } from 'zod';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api, writeOptions, type ApiClient } from '@/shared/http/eden';
import { readHistoryCollectionPage } from '@/shared/http/page';
import { MeSchema } from '@/shared/session/identity';
import { prepareAvatar } from '@/shared/ui/avatar-image';
import type { TaskIntent } from './task';

const id = z.string().uuid();
const BotConfigSchema = z
  .object({
    name: z.string(),
    avatar: AvatarDataUrlSchema.optional(),
    introduction: z.string(),
    role: z.string(),
    instructions: z.string(),
    model_selection: ModelSelectionSchema.nullable(),
    tool_ids: z.array(z.string()),
    workspace_ids: z.array(workspaceSummarySchema.shape.workspace_id),
    skill_ids: z.array(id).optional(),
    // Preserve optional managed MCP bindings returned by the API so Bot listing and
    // non-MCP settings edits stay compatible before the dedicated Web MCP UI ships.
    mcp_bindings: PersonalBotMcpBindingsSchema.optional(),
  })
  .strict();
const BotSchema = z
  .object({
    id,
    revision: z.number().int().positive(),
    config: BotConfigSchema,
    read_only: z.literal(true).optional(),
  })
  .strict();
const botFormat = 'avatars-v1' as const;
const botQuery = { format: botFormat };
const LegacyBotSchema = BotSchema.extend({ config: BotConfigSchema.omit({ avatar: true }) });
const BotReplySchema = z.union([
  BotSchema.extend({ format: z.literal(botFormat) }),
  LegacyBotSchema,
]);
const CreatedBotReplySchema = z.union([
  BotSchema.extend({ format: z.literal(botFormat), opening_conversation_id: id }),
  LegacyBotSchema.extend({ opening_conversation_id: id }),
  BotReplySchema,
]);
const BotOpeningSchema = z
  .object({
    conversation_id: id.nullable(),
    pending: z.boolean(),
    memory_status: z.enum(['available', 'partial']).nullable(),
    memory_refs: z
      .array(z.object({ id, revision: z.number().int().positive() }).strict())
      .nullable(),
  })
  .strict();
const BotListSchema = z.union([
  z
    .object({ format: z.literal(botFormat), items: z.array(BotSchema), next_cursor: id.optional() })
    .strict(),
  z.object({ items: z.array(LegacyBotSchema) }).strict(),
]);
const ConversationKindSchema = z.enum(['ordinary', 'proactive']);
const BotRelationSchema = z.object({ bot_id: id, kind: ConversationKindSchema }).strict();
const ConversationCreatedSchema = z.object({ conversation_id: id }).strict();
const botRequestLimit = 128 * 1024;
const botSizeMessage = 'Bot 配置超过 128 KiB。请缩短设置中的文字，或移除头像后再保存。';

export type PersonalBotConfig = z.infer<typeof BotConfigSchema>;
export type PersonalBot = z.infer<typeof BotSchema>;
export type SavedPersonalBot = PersonalBot & { opening_conversation_id?: string };
export type ConversationKind = z.infer<typeof ConversationKindSchema>;

function botFromReply(reply: z.infer<typeof BotReplySchema>): PersonalBot {
  if (!('format' in reply)) return reply;
  const { id, revision, config, read_only } = reply;
  return { id, revision, config, ...(read_only ? { read_only } : {}) };
}

export function botHref(
  botId: string,
  conversationId?: string | null,
  intent?: TaskIntent | null,
): string {
  const query = new URLSearchParams({ bot_id: botId });
  if (conversationId) query.set('conversation_id', conversationId);
  else if (intent && intent !== 'chat') query.set('intent', intent);
  return `/conversations?${query}`;
}

export async function readBots(
  _cursor: string | null,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const items: PersonalBot[] = [];
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const result = await client.api.v1.bots.get({
      query: { ...botQuery, ...(cursor ? { cursor } : {}) },
      fetch: { signal },
    });
    const page = BotListSchema.parse(await readEnvelope(result));
    // The old API ignores query parameters and returns the entire list, even
    // if a request with a cursor arrives during a version change.
    if (!('format' in page)) return { items: page.items, nextCursor: null };
    for (const item of page.items) items.push(item);
    cursor = page.next_cursor;
  } while (cursor !== undefined);
  return { items, nextCursor: null };
}

export async function readBotSelection(
  botId: string | null,
  conversationId: string | null,
  signal: AbortSignal,
  client: ApiClient = api,
): Promise<{ bot: PersonalBot; conversationKind: ConversationKind | null } | null> {
  if (conversationId) {
    signal.throwIfAborted();
    const result = await client.api.v1
      .conversations({ id: conversationId })
      .bot.get({ query: { include_kind: '1' }, fetch: { signal } });
    const relation = BotRelationSchema.parse(await readEnvelope(result));
    if (botId && botId !== relation.bot_id) throw new Error('此会话不属于所选的 Bot。');
    return {
      bot: await readBot(relation.bot_id, signal, client),
      conversationKind: relation.kind,
    };
  }
  return botId ? { bot: await readBot(botId, signal, client), conversationKind: null } : null;
}

export async function readBot(botId: string, signal: AbortSignal, client: ApiClient = api) {
  signal.throwIfAborted();
  const result = await client.api.v1.bots({ botId }).get({ query: botQuery, fetch: { signal } });
  const bot = botFromReply(BotReplySchema.parse(await readEnvelope(result)));
  if (bot.id !== botId) throw new Error('返回的 Bot 与读取地址不匹配。');
  return bot;
}

export async function readBotOpening(botId: string, signal: AbortSignal) {
  try {
    const result = await api.api.v1.bots({ botId }).opening.get({ fetch: { signal } });
    return BotOpeningSchema.parse(await readEnvelope(result));
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 404) return null;
    throw error;
  }
}

export function readBotConversations(
  botId: string,
  cursor: string | null,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  return readHistoryCollectionPage(
    client.api.v1.bots({ botId }).conversations.get({
      query: { limit: '20', ...(cursor !== null ? { cursor } : {}) },
      fetch: { signal },
    }),
    ConversationListPageSchema,
  );
}

async function botWriteOptions(client: ApiClient, signal: AbortSignal, key?: string) {
  const me = MeSchema.parse(await readEnvelope(await client.api.v1.me.get({ fetch: { signal } })));
  signal.throwIfAborted();
  return writeOptions(me.csrf_token, signal, key);
}

export async function saveBot(
  previous: PersonalBot | null,
  config: PersonalBotConfig,
  signal: AbortSignal,
  client: ApiClient = api,
  creationKey?: string,
): Promise<SavedPersonalBot> {
  signal.throwIfAborted();
  const avatar = config.avatar;
  if (avatar !== undefined && !AvatarDataUrlSchema.safeParse(avatar).success) {
    throw new Error('头像必须是有效的 JPEG 图片，且编码长度不能超过 65,536 字符。');
  }
  const byteLength = new TextEncoder().encode(
    JSON.stringify(previous ? { ...config, revision: previous.revision } : config),
  ).byteLength;
  if (byteLength > botRequestLimit) {
    const available = (avatar?.length ?? 0) - (byteLength - botRequestLimit);
    if (!avatar || available <= 0) throw new Error(botSizeMessage);
    // The validated data URL is ASCII and needs no JSON escaping.
    const bytes = Uint8Array.from(atob(avatar.slice(avatar.indexOf(',') + 1)), (char) =>
      char.charCodeAt(0),
    );
    const file = new File([bytes], 'avatar.jpg', { type: 'image/jpeg' });
    const compressed = await prepareAvatar(file, available);
    signal.throwIfAborted();
    if (!AvatarDataUrlSchema.safeParse(compressed).success) throw new Error(botSizeMessage);
    config = { ...config, avatar: compressed };
  }
  const options = {
    ...(await botWriteOptions(client, signal, previous ? undefined : creationKey)),
    query: botQuery,
  };
  let data: unknown;
  try {
    data = previous
      ? await readEnvelope(
          await client.api.v1
            .bots({ botId: previous.id })
            .post({ ...config, revision: previous.revision }, options),
        )
      : await readEnvelope(await client.api.v1.bots.post(config, options));
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 413) {
      throw new Error(botSizeMessage, { cause: error });
    }
    throw error;
  }
  const reply = (previous ? BotReplySchema : CreatedBotReplySchema).parse(data);
  if (
    !('format' in reply) &&
    (config.avatar !== undefined || previous?.config.avatar !== undefined)
  )
    throw new Error('当前服务尚未确认 Bot 头像变更，请重新读取 Bot 设置。');
  const saved = botFromReply(reply);
  const opened =
    !previous &&
    'opening_conversation_id' in reply &&
    typeof reply.opening_conversation_id === 'string'
      ? reply.opening_conversation_id
      : undefined;
  if ((!opened || saved.revision === 1) && saved.config.avatar !== config.avatar)
    throw new Error('保存回执与所提交的 Bot 头像不匹配。');
  if (previous && (saved.id !== previous.id || saved.revision <= previous.revision))
    throw new Error('保存回执与原 Bot 设置不匹配。');
  return opened ? { ...saved, opening_conversation_id: opened } : saved;
}

export async function createBotConversation(
  botId: string,
  key: string,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await botWriteOptions(client, signal, key);
  const result = await client.api.v1.bots({ botId }).conversations.post({}, options);
  return ConversationCreatedSchema.parse(await readEnvelope(result)).conversation_id;
}
