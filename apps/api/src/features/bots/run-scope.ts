import {
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  type FrozenMcpTool,
  type PersonalBotMcpBinding,
} from '@along/contracts';
import type { PoolClient } from 'pg';
import { forbidden } from '../../platform/errors.js';

type Binding = { ownerId: string; conversationId: string; runId: string };
export type BotScope = {
  tool_ids: string[];
  workspace_ids: string[];
  skill_ids?: string[];
  mcp_bindings?: PersonalBotMcpBinding[];
  /** Model names from this Run's frozen mcpTools that still match current Bot mcp_bindings exactly. */
  allowed_mcp_tool_names?: string[];
};

function computeAllowedMcpToolNames(
  frozenMcpTools: unknown,
  currentBindings: readonly PersonalBotMcpBinding[] | undefined,
): string[] {
  if (!Array.isArray(frozenMcpTools) || !currentBindings?.length) return [];
  const allowed: string[] = [];
  for (const raw of frozenMcpTools) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<FrozenMcpTool>;
    if (
      typeof item.model_name !== 'string' ||
      typeof item.server_id !== 'string' ||
      typeof item.catalog_revision !== 'number' ||
      typeof item.original_name !== 'string'
    ) {
      continue;
    }
    const matched = currentBindings.some(
      (binding) =>
        binding.server_id.toLowerCase() === item.server_id!.toLowerCase() &&
        binding.catalog_revision === item.catalog_revision &&
        binding.allowed_tools.includes(item.original_name!),
    );
    if (matched) allowed.push(item.model_name);
  }
  return allowed;
}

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
    frozen_desktop_use: boolean;
    frozen_mcp_tools: unknown;
    frozen_attachment_slice: boolean;
    frozen_sandbox_run: boolean;
    config: BotScope;
  }>(
    `SELECT c.bot_id, r.frozen_context->'personalBot'->>'id' AS frozen_bot_id,
            r.frozen_context->>'publicWebSearchGrant' AS frozen_web_search_grant,
            COALESCE(r.frozen_context->'browserDownload'->>'input_message_id'=r.input_message_id::text,
                     false) AS frozen_browser_download,
            COALESCE(r.frozen_context ? 'browserUse' AND r.tools_allowlist ? 'browser_use',
                     false) AS frozen_browser_use,
            COALESCE(r.frozen_context ? 'desktopUse' AND r.tools_allowlist ? 'desktop_use',
                     false) AS frozen_desktop_use,
            r.frozen_context->'mcpTools' AS frozen_mcp_tools,
            COALESCE(r.tools_allowlist ? 'read_attachment_slice' AND EXISTS (
              SELECT 1 FROM message_attachments ma
              WHERE ma.owner_id=r.owner_id AND ma.conversation_id=r.conversation_id
                AND ma.message_id=r.input_message_id AND ma.kind IN ('pdf','xlsx','docx','csv')
            ), false) AS frozen_attachment_slice,
            COALESCE(r.tools_allowlist ? 'sandbox_run' AND r.frozen_context->>'sandboxEnabled'='true',
                     false) AS frozen_sandbox_run,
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
  const filtered = row.config.tool_ids.filter(
    (id) =>
      (id !== CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT ||
        row.frozen_web_search_grant === CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT) &&
      (id !== 'browser_download_public_csv' || row.frozen_browser_download) &&
      (id !== 'browser_use' || row.frozen_browser_use) &&
      (id !== 'desktop_use' || row.frozen_desktop_use) &&
      (id !== 'read_attachment_slice' || row.frozen_attachment_slice) &&
      (id !== 'sandbox_run' || row.frozen_sandbox_run),
  );
  // L0 read_attachment_slice is scoped to Runs that actually froze document attachments on admission,
  // so existing Bots can paginate user-uploaded office docs without widening non-attachment Runs.
  const toolIds =
    row.frozen_attachment_slice && !filtered.includes('read_attachment_slice')
      ? [...filtered, 'read_attachment_slice']
      : filtered;
  const allowedMcpToolNames = computeAllowedMcpToolNames(
    row.frozen_mcp_tools,
    row.config.mcp_bindings,
  );
  return {
    ...row.config,
    tool_ids: toolIds,
    ...(allowedMcpToolNames.length > 0 ? { allowed_mcp_tool_names: allowedMcpToolNames } : {}),
  };
}

/** Run-level checks still enforce the frozen allowlist and grants independently. */
export function botScopeAllows(scope: BotScope, toolId: string, workspaceId?: string): boolean {
  if (toolId.startsWith('mcp__')) {
    return Boolean(scope.allowed_mcp_tool_names?.includes(toolId));
  }
  // Neither the old per-message grant nor the raw-text grant permits contextual egress.
  const grant =
    toolId === 'browser_search_public_web' || toolId === 'browser_research_public_web'
      ? CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT
      : toolId;
  return (
    scope.tool_ids.includes(grant) && (!workspaceId || scope.workspace_ids.includes(workspaceId))
  );
}
