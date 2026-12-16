import type { Pool, PoolClient } from 'pg';
import type { PageContext } from '@along/contracts';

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
