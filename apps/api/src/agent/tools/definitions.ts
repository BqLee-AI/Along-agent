import type { ExecutionKind, ToolId } from './contracts.js';

export type RunTaint = 'private_local' | 'external_untrusted' | 'revocable_private';
interface ToolDefinition {
  executionKind: ExecutionKind;
  policyClass: 'L0' | 'L1' | 'L2' | 'L3';
  parallelSafe: boolean;
  producesTaint: RunTaint | 'inherit';
}

// An IO coordinator's executionKind says nothing about disclosure or independent reads.
const localRead = {
  executionKind: 'read_only',
  policyClass: 'L0',
  parallelSafe: true,
  producesTaint: 'private_local',
} as const;
const publicRead = {
  executionKind: 'read_only',
  policyClass: 'L1',
  parallelSafe: false,
  producesTaint: 'external_untrusted',
} as const;
const localWrite = {
  executionKind: 'local',
  policyClass: 'L2',
  parallelSafe: false,
  producesTaint: 'private_local',
} as const;
const definitions: Record<ToolId, ToolDefinition> = {
  workspace_list: localRead,
  workspace_grep: localRead,
  workspace_read: localRead,
  list_tasks: localRead,
  get_task: localRead,
  list_followups: localRead,
  read_brief_cards: localRead,
  get_user_prefs: localRead,
  read_run_observation: { ...localRead, parallelSafe: false, producesTaint: 'inherit' },
  read_memory_source: { ...localRead, parallelSafe: false, executionKind: 'local' },
  recall_memories: { ...localRead, parallelSafe: false },
  browser_search_public_web: publicRead,
  browser_research_public_web: publicRead,
  browser_read_public_page: publicRead,
  learn_docs_search: publicRead,
  create_reminder: localWrite,
  cancel_reminder: localWrite,
  set_user_timezone: localWrite,
  register_followup: localWrite,
  cancel_followup: localWrite,
  remember_memory: localWrite,
  workspace_create: { ...localWrite, executionKind: 'non_transactional' },
  workspace_replace: { ...localWrite, executionKind: 'non_transactional' },
  workspace_propose_replace: { ...localWrite, policyClass: 'L3' },
  workspace_apply_replace: { ...localWrite, policyClass: 'L3', executionKind: 'non_transactional' },
  feishu_docx_read: { ...publicRead, policyClass: 'L3', producesTaint: 'revocable_private' },
  browser_use: { ...publicRead, policyClass: 'L3' },
  browser_download_public_csv: { ...publicRead, policyClass: 'L3' },
};

export function isToolId(name: string): name is ToolId {
  return Object.hasOwn(definitions, name);
}

export function toolDefinition(toolId: ToolId): ToolDefinition {
  return definitions[toolId];
}
