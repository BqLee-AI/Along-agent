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
    input: string;
    documentUrl: string | null;
    pageTitle: string | null;
    pageUrl: string | null;
  }>(
    `SELECT c.bot_id AS "botId",i.content AS input,r.frozen_context->'feishuDocx'->>'url' AS "documentUrl",
            pc.title AS "pageTitle", pc.url AS "pageUrl"
       FROM messages m JOIN conversations c ON (m.owner_id,m.conversation_id)=(c.owner_id,c.id)
       JOIN agent_runs r ON (r.owner_id,r.conversation_id,r.id)=
         (m.owner_id,m.conversation_id,coalesce(m.source_run_id,m.reply_run_id))
       JOIN messages i ON (i.owner_id,i.conversation_id,i.id)=(r.owner_id,r.conversation_id,r.input_message_id)
       LEFT JOIN message_page_contexts pc
         ON pc.message_id=i.id AND pc.owner_id=i.owner_id AND pc.conversation_id=i.conversation_id
      WHERE m.owner_id=$1 AND c.id=$2 AND m.id=$3 AND m.role='assistant' AND r.status='done'
        AND i.role='user' AND NOT EXISTS (
          SELECT FROM legacy_history_bots h WHERE (h.owner_id,h.bot_id)=(c.owner_id,c.bot_id)
        ) AND NOT EXISTS (
          SELECT FROM feishu_pending_disclosures p WHERE p.run_id=r.id AND p.is_terminal
        )`,
    [owner, conversationId, messageId],
  );
  return rows[0] ?? null;
}
