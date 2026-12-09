import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import type { PoolClient } from 'pg';
import { forbidden } from '../../platform/errors.js';

type Binding = { ownerId: string; conversationId: string; runId: string };
export type BotScope = { tool_ids: string[]; workspace_ids: string[]; skill_ids?: string[] };

/** Keep the current range stable through the caller's local effect or disclosure decision. */
export async function lockRunBotScope(
  client: Pick<PoolClient, 'query'>,
  binding: Binding,
): Promise<BotScope> {
  const { rows } = await client.query<{
    bot_id: string;
    frozen_bot_id: string | null;
    frozen_web_search_grant: string | null;
    frozen_browser_download: boolean;
    frozen_browser_use: boolean;
    config: BotScope;
  }>(
    `SELECT c.bot_id, r.frozen_context->'personalBot'->>'id' AS frozen_bot_id,
            r.frozen_context->>'publicWebSearchGrant' AS frozen_web_search_grant,
            COALESCE(r.frozen_context->'browserDownload'->>'input_message_id'=r.input_message_id::text,
                     false) AS frozen_browser_download,
            COALESCE(r.frozen_context ? 'browserUse' AND r.tools_allowlist ? 'browser_use',
                     false) AS frozen_browser_use,
            b.config
       FROM agent_runs r
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
       JOIN personal_bots b ON b.id=c.bot_id AND b.owner_id=c.owner_id
      WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.id=$3
      FOR SHARE OF b`,
    [binding.ownerId, binding.conversationId, binding.runId],
  );
  const row = rows[0];
  if (!row) throw forbidden('Run Bot not found');
  if (row.frozen_bot_id && row.frozen_bot_id !== row.bot_id)
    throw forbidden('Run Bot binding changed');
  // A grant added later cannot expand an existing Run's frozen authority.
  const toolIds = row.config.tool_ids.filter(
    (id) =>
      (id !== CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT ||
        row.frozen_web_search_grant === CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT) &&
      (id !== 'browser_download_public_csv' || row.frozen_browser_download) &&
      (id !== 'browser_use' || row.frozen_browser_use),
  );
  return toolIds.length === row.config.tool_ids.length
    ? row.config
    : { ...row.config, tool_ids: toolIds };
}

/** Run-level checks still enforce the frozen allowlist and grants independently. */
export function botScopeAllows(scope: BotScope, toolId: string, workspaceId?: string): boolean {
  // Neither the old per-message grant nor the raw-text grant permits contextual egress.
  const grant =
    toolId === 'browser_search_public_web' || toolId === 'browser_research_public_web'
      ? CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT
      : toolId;
  return (
    scope.tool_ids.includes(grant) && (!workspaceId || scope.workspace_ids.includes(workspaceId))
  );
}
