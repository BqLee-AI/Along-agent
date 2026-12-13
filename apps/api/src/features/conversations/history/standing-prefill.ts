import type { PoolClient } from 'pg';

/** Only accepted replies and their exact Run input are usable as prefill context. */
export async function readStandingPrefillSource(
  client: PoolClient,
  owner: string,
  conversationId: string,
  messageId: string,
) {
  const { rows } = await client.query<{
    botId: string;
    input: string | null;
    documentUrl: string | null;
  }>(
    `SELECT c.bot_id AS "botId",i.content AS input,r.frozen_context->'feishuDocx'->>'url' AS "documentUrl"
       FROM messages m JOIN conversations c ON (m.owner_id,m.conversation_id)=(c.owner_id,c.id)
       LEFT JOIN agent_runs r ON (r.owner_id,r.conversation_id,r.id)=(m.owner_id,m.conversation_id,m.source_run_id)
       LEFT JOIN messages i ON (i.owner_id,i.conversation_id,i.id)=(r.owner_id,r.conversation_id,r.input_message_id) AND i.role='user'
      WHERE m.owner_id=$1 AND c.id=$2 AND m.id=$3 AND m.role='assistant'
        AND NOT EXISTS (SELECT FROM feishu_pending_disclosures p WHERE p.run_id=m.source_run_id AND p.is_terminal)`,
    [owner, conversationId, messageId],
  );
  return rows[0] ?? null;
}
