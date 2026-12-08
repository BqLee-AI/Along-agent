import type { RunRow } from '../../../features/conversations/public.js';
import {
  DELEGATION_TOOL_IDS,
  FOLLOWUP_TOOL_IDS,
  DELEGATION_WORKSPACE_READ_TOOL_IDS,
  DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
  HARNESS_BASE_TOOL_IDS,
  R3_MEMORY_TOOL_IDS,
  R3_MEMORY_SOURCE_TOOL_ID,
  TOOL_IDS,
} from '../../tools/contracts.js';

const delegationTools: readonly string[] = [
  ...DELEGATION_TOOL_IDS,
  ...FOLLOWUP_TOOL_IDS,
  ...DELEGATION_WORKSPACE_READ_TOOL_IDS,
  ...DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  ...DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
];

export function supportsFrozenTools(run: RunRow): boolean {
  const frozen = run.frozen_context;
  if (!frozen) return false;
  // User-identity Feishu grants are historical evidence only, not a restore capability.
  if (frozen.feishuDocx && !('kind' in frozen.feishuDocx)) return false;
  const supported: readonly string[] = frozen.authorization_revision
    ? delegationTools
    : frozen.workspaceGrant
      ? TOOL_IDS
      : HARNESS_BASE_TOOL_IDS;
  return run.tools_allowlist.every(
    (name) =>
      (name === 'feishu_docx_read' && !!frozen.authorization_revision && !!frozen.feishuDocx) ||
      (name === 'learn_docs_search' && !!frozen.authorization_revision && !frozen.feishuDocx) ||
      ((name === 'browser_read_public_page' ||
        name === 'browser_search_public_web' ||
        name === 'browser_research_public_web') &&
        !!frozen.authorization_revision &&
        frozen.execution_profile === 'compact-memory/1' &&
        !frozen.feishuDocx) ||
      (name === 'browser_download_public_csv' &&
        !!frozen.browserDownload &&
        frozen.browserDownload.input_message_id === run.input_message_id &&
        frozen.authorization_revision === 'delegation/1' &&
        frozen.execution_profile === 'compact-memory/1' &&
        !frozen.feishuDocx) ||
      (name === 'browser_use' &&
        !!frozen.browserUse &&
        frozen.authorization_revision === 'delegation/1' &&
        frozen.execution_profile === 'compact-memory/1') ||
      supported.includes(name) ||
      ((frozen.execution_profile === 'pause-memory/1' ||
        frozen.execution_profile === 'compact-memory/1') &&
        (R3_MEMORY_TOOL_IDS as readonly string[]).includes(name)) ||
      (frozen.execution_profile === 'compact-memory/1' && name === R3_MEMORY_SOURCE_TOOL_ID),
  );
}
