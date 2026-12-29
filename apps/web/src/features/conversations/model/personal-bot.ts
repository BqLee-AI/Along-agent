import {
  AvatarDataUrlSchema,
  ConversationListPageSchema,
  type ModelSelection,
  type PersonalBotMcpBinding,
} from '@along/contracts';
import { ApiReadError, csrfWriteOptions, readEnvelope } from '@/shared/http/client';
import { api, type ApiClient } from '@/shared/http/eden';
import { readHistoryCollectionPage } from '@/shared/http/page';
import { prepareAvatar } from '@/shared/media/avatar-image';
import type { TaskIntent } from './task';

const botFormat = 'avatars-v1' as const;
const botQuery = { format: botFormat };
const botRequestLimit = 128 * 1024;
const botSizeMessage = 'Bot 配置超过 128 KiB。请缩短设置中的文字，或移除头像后再保存。';

export type PersonalBotConfig = {
  name: string;
  avatar?: string;
  introduction: string;
  role: string;
  instructions: string;
  model_selection: ModelSelection | null;
  tool_ids: string[];
  workspace_ids: string[];
  skill_ids?: string[];
  mcp_bindings?: PersonalBotMcpBinding[];
};
export type PersonalBot = {
  id: string;
  revision: number;
  config: PersonalBotConfig;
  read_only?: true;
};
export type SavedPersonalBot = PersonalBot & { opening_conversation_id?: string };
export type ConversationKind = 'ordinary' | 'proactive';

type BotReply = PersonalBot & { format?: typeof botFormat; opening_conversation_id?: string };
type BotOpening = {
  conversation_id: string | null;
  pending: boolean;
  memory_status: 'available' | 'partial' | null;
  memory_refs: { id: string; revision: number }[] | null;
};

function botFromReply(reply: BotReply): PersonalBot {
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
    const page = (await readEnvelope(result)) as {
      format?: typeof botFormat;
      items: PersonalBot[];
      next_cursor?: string;
    };
    for (const item of page.items) items.push(item);
    cursor = page.format === botFormat ? page.next_cursor : undefined;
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
    const relation = (await readEnvelope(result)) as { bot_id: string; kind: ConversationKind };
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
  const bot = botFromReply((await readEnvelope(result)) as BotReply);
  if (bot.id !== botId) throw new Error('返回的 Bot 与读取地址不匹配。');
  return bot;
}

export async function readBotOpening(
  botId: string,
  signal: AbortSignal,
): Promise<BotOpening | null> {
  try {
    const result = await api.api.v1.bots({ botId }).opening.get({ fetch: { signal } });
    return (await readEnvelope(result)) as BotOpening;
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
    ...(await csrfWriteOptions(client, signal, previous ? undefined : creationKey)),
    query: botQuery,
  };
  let reply: BotReply;
  try {
    reply = (
      previous
        ? await readEnvelope(
            await client.api.v1
              .bots({ botId: previous.id })
              .post({ ...config, revision: previous.revision }, options),
          )
        : await readEnvelope(await client.api.v1.bots.post(config, options))
    ) as BotReply;
  } catch (error) {
    if (error instanceof ApiReadError && error.status === 413) {
      throw new Error(botSizeMessage, { cause: error });
    }
    throw error;
  }
  const saved = botFromReply(reply);
  const opened =
    !previous && typeof reply.opening_conversation_id === 'string'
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
  const options = await csrfWriteOptions(client, signal, key);
  const result = await client.api.v1.bots({ botId }).conversations.post({}, options);
  return ((await readEnvelope(result)) as { conversation_id: string }).conversation_id;
}
