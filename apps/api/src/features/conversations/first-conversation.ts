import type { PoolClient } from 'pg';

/** Creates the first thread and its durable opening in the Bot creation transaction. */
export async function createFirstBotConversation(
  client: PoolClient,
  ownerId: string,
  botId: string,
  key: string | null,
  hash: Buffer | null,
): Promise<string> {
  const { rows } = await client.query<{ conversation_id: string }>(
    `WITH first_thread AS (
       INSERT INTO conversations (id, owner_id, bot_id) VALUES (gen_random_uuid(), $1, $2)
       RETURNING id
     ) INSERT INTO bot_openings (owner_id, bot_id, conversation_id, creation_key, creation_hash)
       SELECT $1,$2,id,$3,$4 FROM first_thread RETURNING conversation_id`,
    [ownerId, botId, key, hash],
  );
  return rows[0]!.conversation_id;
}

/** The caller locks the owner and Bot and records the matter in this same transaction. */
export async function insertProactiveConversation(
  client: PoolClient,
  { ownerId, botId }: { ownerId: string; botId: string },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    'INSERT INTO conversations (id, owner_id, bot_id) VALUES (gen_random_uuid(), $1, $2) RETURNING id',
    [ownerId, botId],
  );
  return rows[0]!.id;
}

export async function insertBotOpeningMessage(
  client: PoolClient,
  args: { ownerId: string; conversationId: string; content: string; displayContent: string | null },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content, opening_display_content)
     VALUES (gen_random_uuid(), $1, $2, 'assistant', $3, $4) RETURNING id`,
    [args.ownerId, args.conversationId, args.content, args.displayContent],
  );
  return rows[0]!.id;
}
