import type { PoolClient } from 'pg';

export interface ConversationSummary {
  id: string;
  revision: string;
  text: string;
  messageIds: string[];
}

export interface UncoveredConversationMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

export async function readLatestSummary(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
): Promise<ConversationSummary | null> {
  const row = (
    await client.query<{
      id: string;
      revision: number;
      summary_text: string;
      covered_message_ids: string[];
    }>(
      `SELECT id, revision, summary_text, covered_message_ids
         FROM conversation_summaries
        WHERE owner_id = $1 AND conversation_id = $2
        ORDER BY revision DESC
        LIMIT 1`,
      [ownerId, conversationId],
    )
  ).rows[0];
  if (!row) return null;
  return {
    id: row.id,
    revision: String(row.revision),
    text: row.summary_text,
    messageIds: row.covered_message_ids ?? [],
  };
}

export async function readConversationCompactState(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
): Promise<{
  summary: ConversationSummary | null;
  uncovered: UncoveredConversationMessage[];
}> {
  const summary = await readLatestSummary(client, ownerId, conversationId);
  const coveredIds = summary?.messageIds ?? [];
  const { rows } = await client.query<UncoveredConversationMessage>(
    `SELECT id, role, content
       FROM messages
      WHERE owner_id = $1
        AND conversation_id = $2
        AND role IN ('user', 'assistant')
        AND source_run_id IS NULL
        AND NOT (id = ANY($3::uuid[]))
      ORDER BY created_at ASC, id ASC`,
    [ownerId, conversationId, coveredIds],
  );
  return { summary, uncovered: rows };
}

export async function saveConversationSummary(
  client: PoolClient,
  input: {
    ownerId: string;
    conversationId: string;
    summaryText: string;
    coveredMessageIds: string[];
  },
): Promise<{ id: string; revision: number }> {
  const { rows } = await client.query<{ id: string; revision: number }>(
    `INSERT INTO conversation_summaries (owner_id, conversation_id, revision, summary_text, covered_message_ids)
     VALUES (
       $1,
       $2,
       COALESCE((SELECT MAX(revision) FROM conversation_summaries WHERE owner_id = $1 AND conversation_id = $2), 0) + 1,
       $3,
       $4::uuid[]
     )
     RETURNING id, revision`,
    [input.ownerId, input.conversationId, input.summaryText.trim(), input.coveredMessageIds],
  );
  return rows[0]!;
}
