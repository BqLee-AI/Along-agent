import { FrozenMcpToolSchema, type FrozenMcpTool } from '@along/contracts';
import type { RunRow } from '../../features/conversations/public.js';
import { validateSupportedMcpInputSchema } from '../../features/remote-mcp/public.js';
import {
  DELEGATION_TOOL_IDS,
  FOLLOWUP_TOOL_IDS,
  DELEGATION_WORKSPACE_READ_TOOL_IDS,
  DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
  MEMORY_TOOL_IDS,
  MEMORY_SOURCE_TOOL_ID,
} from '../tools/contracts.js';
import { isToolId } from '../tools/definitions.js';

const delegationTools: readonly string[] = [
  ...DELEGATION_TOOL_IDS,
  ...FOLLOWUP_TOOL_IDS,
  ...DELEGATION_WORKSPACE_READ_TOOL_IDS,
  ...DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  ...DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
];

function validateFrozenMcpTools(
  rawTools: unknown,
  allowlist: readonly string[],
  hasHardExclusion: boolean,
): Set<string> | null {
  const allowlistMcpNames = allowlist.filter((name) => name.startsWith('mcp__'));
  if (rawTools === undefined) {
    // Legacy Runs without mcpTools remain restorable only when no mcp__* appears in allowlist.
    return allowlistMcpNames.length === 0 ? new Set() : null;
  }
  if (!Array.isArray(rawTools) || hasHardExclusion) return null;
  const frozenNames = new Set<string>();
  for (const entry of rawTools) {
    const parsed = FrozenMcpToolSchema.safeParse(entry);
    if (!parsed.success) return null;
    const tool: FrozenMcpTool = parsed.data;
    if (
      tool.model_name === 'finish_goal' ||
      isToolId(tool.model_name) ||
      frozenNames.has(tool.model_name) ||
      !validateSupportedMcpInputSchema(tool.input_schema).ok
    ) {
      return null;
    }
    frozenNames.add(tool.model_name);
  }
  // Enforce exact 1:1 pairing between frozen mcpTools basis and allowlist mcp__* names.
  if (frozenNames.size !== allowlistMcpNames.length) return null;
  for (const name of allowlistMcpNames) {
    if (!frozenNames.has(name)) return null;
  }
  return frozenNames;
}

export function supportsFrozenTools(run: RunRow): boolean {
  const frozen = run.frozen_context;
  if (!frozen || frozen.execution_profile !== 'compact-memory/1') return false;
  if (frozen.compactControl === true) return run.tools_allowlist.length === 0;
  if (frozen.authorization_revision !== 'delegation/1') return false;
  // User-identity Feishu grants are historical evidence only, not a restore capability.
  if (frozen.feishuDocx && !('kind' in frozen.feishuDocx)) return false;

  const frozenMcpNames = validateFrozenMcpTools(
    frozen.mcpTools,
    run.tools_allowlist,
    Boolean(
      frozen.feishuDocx ||
      frozen.browserUse ||
      frozen.browserDownload ||
      frozen.hasDocumentAttachments,
    ),
  );
  if (frozenMcpNames === null) return false;

  return run.tools_allowlist.every(
    (name) =>
      frozenMcpNames.has(name) ||
      (name === 'feishu_docx_read' && !!frozen.feishuDocx) ||
      (name === 'learn_docs_search' && !frozen.feishuDocx) ||
      ((name === 'browser_read_public_page' ||
        name === 'browser_search_public_web' ||
        name === 'browser_research_public_web') &&
        !frozen.feishuDocx) ||
      (name === 'browser_download_public_csv' &&
        !!frozen.browserDownload &&
        frozen.browserDownload.input_message_id === run.input_message_id &&
        !frozen.feishuDocx) ||
      (name === 'browser_use' && !!frozen.browserUse) ||
      (name === 'read_attachment_slice' && !!frozen.hasDocumentAttachments) ||
      (name === 'sandbox_run' && !!frozen.sandboxEnabled) ||
      delegationTools.includes(name) ||
      (MEMORY_TOOL_IDS as readonly string[]).includes(name) ||
      name === MEMORY_SOURCE_TOOL_ID,
  );
}
