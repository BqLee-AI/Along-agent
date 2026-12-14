import type { Pool, PoolClient } from 'pg';
import type { HarnessStart, PageContext } from '@along/contracts';
import { stateConflict } from '../../../platform/errors.js';
import type { RunContext } from '../contracts.js';

export interface ConversationRow {
  id: string;
  owner_id: string;
  bot_id: string;
  status: string;
  read_only: boolean;
  confirmed_timezone_id: string | null;
  anchor_received_at_utc: Date | null;
}

export async function getConversation(
  client: Pick<Pool | PoolClient, 'query'>,
  conversationId: string,
): Promise<ConversationRow | null> {
  const { rows } = await client.query<ConversationRow>(
    `SELECT c.id, c.owner_id, c.bot_id, c.status, c.confirmed_timezone_id,
            c.anchor_received_at_utc, h.bot_id IS NOT NULL AS read_only
     FROM conversations c
     LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
     WHERE c.id=$1`,
    [conversationId],
  );
  return rows[0] ?? null;
}

// First confirmed timezone wins and freezes for the conversation; later
// messages cannot move the anchor's clock.
export async function freezeConversationTimezone(
  client: Pick<Pool | PoolClient, 'query'>,
  conversationId: string,
  timezoneId: string,
): Promise<void> {
  await client.query(
    `UPDATE conversations SET confirmed_timezone_id = $2, updated_at = now()
     WHERE id = $1 AND confirmed_timezone_id IS NULL`,
    [conversationId, timezoneId],
  );
}

export async function insertMessage(
  client: Pick<Pool | PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    requestId: string | null;
    sourceRunId?: string | null;
    replyRunId?: string;
    skill?: { id: string; revision: number; name: string };
  },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content, request_id, created_at, source_run_id, skill, reply_run_id)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, clock_timestamp(), $6, $7, $8) RETURNING id`,
    [
      args.ownerId,
      args.conversationId,
      args.role,
      args.content,
      args.requestId,
      args.sourceRunId ?? null,
      args.skill ?? null,
      args.replyRunId ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('message insert returned no row');
  return id;
}

export async function insertMessagePageContext(
  client: Pick<Pool | PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    messageId: string;
    pageContext: PageContext;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO message_page_contexts (message_id, owner_id, conversation_id, mode, title, url, content, truncated)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      args.messageId,
      args.ownerId,
      args.conversationId,
      args.pageContext.mode,
      args.pageContext.title,
      args.pageContext.url,
      args.pageContext.content,
      args.pageContext.truncated,
    ],
  );
}

// Freeze the newest 63 prompt-eligible predecessors plus the complete accepted
// input. PostgreSQL preserves microsecond ordering; current input is always last.
export async function listHarnessMessageRefs(
  client: Pick<Pool | PoolClient, 'query'>,
  binding: Pick<RunContext, 'ownerId' | 'conversationId' | 'userMessageId'>,
): Promise<string[]> {
  const { ownerId, conversationId, userMessageId } = binding;
  const { rows } = await client.query<{ id: string }>(
    `WITH accepted AS (
       SELECT m.id,m.created_at FROM messages m
       WHERE m.id=$3 AND m.owner_id=$1 AND m.conversation_id=$2 AND m.role='user'
         AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=$2 AND c.owner_id=$1)
     ), history AS (
       SELECT m.id,m.created_at FROM messages m CROSS JOIN accepted a
       WHERE m.owner_id=$1 AND m.conversation_id=$2 AND m.role IN ('user','assistant')
         AND m.source_run_id IS NULL AND m.id<>a.id
       ORDER BY m.created_at DESC,m.id DESC LIMIT 63
     )
     SELECT id FROM (
       SELECT *,false AS current_input FROM history
       UNION ALL SELECT *,true AS current_input FROM accepted
     ) visible ORDER BY current_input,created_at,id`,
    [ownerId, conversationId, userMessageId],
  );
  if (rows.at(-1)?.id !== userMessageId) throw stateConflict('Run accepted message missing');
  return rows.map((row) => row.id);
}

// Execution and resume resolve only frozen, ordered references, never reselect
// later history. Every message is owner/conversation/eligible-role scoped.
export async function readHarnessMessages(
  client: Pick<Pool | PoolClient, 'query'>,
  binding: Pick<RunContext, 'ownerId' | 'conversationId' | 'userMessageId'>,
  messageRefs: readonly string[],
): Promise<HarnessStart['messages']> {
  const { ownerId, conversationId, userMessageId } = binding;
  if (
    messageRefs.length === 0 ||
    messageRefs.length > 64 ||
    messageRefs.at(-1) !== userMessageId ||
    new Set(messageRefs).size !== messageRefs.length
  )
    throw stateConflict('snapshot message reference conflict');
  const { rows } = await client.query<{
    message_id: string;
    role: 'user' | 'assistant';
    content: string;
    page_context: PageContext | null;
  }>(
    `SELECT m.id AS message_id, m.role, m.content,
            CASE WHEN pc.message_id IS NOT NULL THEN
              jsonb_build_object(
                'mode', pc.mode,
                'title', pc.title,
                'url', pc.url,
                'content', pc.content,
                'truncated', pc.truncated
              )
            END AS page_context
     FROM unnest($3::uuid[]) WITH ORDINALITY AS refs(id,position)
     JOIN messages m ON m.id=refs.id AND m.owner_id=$1 AND m.conversation_id=$2
       AND m.role IN ('user','assistant') AND m.source_run_id IS NULL
     LEFT JOIN message_page_contexts pc
       ON pc.message_id=m.id AND pc.owner_id=m.owner_id AND pc.conversation_id=m.conversation_id
     WHERE EXISTS (SELECT 1 FROM conversations c WHERE c.id=$2 AND c.owner_id=$1)
     ORDER BY refs.position`,
    [ownerId, conversationId, messageRefs],
  );
  if (rows.length !== messageRefs.length || rows.at(-1)?.role !== 'user')
    throw stateConflict('snapshot message reference conflict');
  return rows.map((row) => {
    if (!row.page_context) {
      return { message_id: row.message_id, role: row.role, content: row.content };
    }
    // Only the current turn receives full external page text; historical turns keep metadata only.
    if (row.message_id === userMessageId) {
      return {
        message_id: row.message_id,
        role: row.role,
        content: row.content,
        page_context: row.page_context,
      };
    }
    return {
      message_id: row.message_id,
      role: row.role,
      content: row.content,
      page_context: {
        mode: row.page_context.mode,
        title: row.page_context.title,
        url: row.page_context.url,
        truncated: row.page_context.truncated,
      },
    };
  });
}
