import type { FrozenMcpTool } from '@along/contracts';
import type { RunTaint, RunToolPolicyContext, ToolDefinition, ToolId } from './contracts.js';

type ResolvedToolPolicy = Omit<ToolDefinition, 'producesTaint'> & {
  readonly producesTaint: ReadonlySet<RunTaint>;
};
// All current built-ins are business actions. Neither the IO coordinator nor a
// tool's read-only label determines whether it can disclose data or leave a copy.
const localRead: ResolvedToolPolicy = {
  executionKind: 'read_only',
  policyClass: 'L0',
  parallelSafe: true,
  producesTaint: new Set(['private_local']),
  freeFormEgress: false,
  createsPersistentCopy: false,
  contextOnly: false,
};
const publicRead: ResolvedToolPolicy = {
  ...localRead,
  policyClass: 'L1',
  parallelSafe: false,
  producesTaint: new Set(['external_untrusted']),
};
const localWrite: ResolvedToolPolicy = {
  ...localRead,
  executionKind: 'local',
  policyClass: 'L2',
  parallelSafe: false,
  createsPersistentCopy: true,
};
const localRecall = { ...localRead, parallelSafe: false };
const workspaceEdit = { ...localWrite, localDelivery: 'workspace-edit' } as const;
// The original receipt is already in the whole-Run union. Paging adds no new source.
const inherited = new Set<RunTaint>();
const definitions: Record<ToolId, ResolvedToolPolicy> = {
  // Loading user-authored instructions inherits Run taint, never adds private business evidence.
  load_skill: {
    ...localRead,
    executionKind: 'local',
    parallelSafe: false,
    producesTaint: inherited,
    contextOnly: true,
  },
  workspace_list: localRead,
  workspace_grep: localRead,
  workspace_read: localRead,
  list_tasks: localRead,
  list_recurring_reminders: localRead,
  get_task: localRead,
  list_followups: localRead,
  read_brief_cards: localRead,
  get_user_prefs: localRead,
  read_run_observation: { ...localRead, parallelSafe: false, producesTaint: inherited },
  read_attachment_slice: {
    ...localRead,
    policyClass: 'L0',
    parallelSafe: true,
    producesTaint: new Set(['external_untrusted', 'private_local']),
  },
  // No localDelivery/computeOnly: R and private_readonly deny the entire tool via permitsRunTool.
  // Output inherits mounted input sources (via frozen_context.sandboxInputSources) plus E.
  sandbox_run: {
    executionKind: 'non_transactional',
    policyClass: 'L3',
    parallelSafe: false,
    producesTaint: new Set(['external_untrusted']),
    freeFormEgress: false,
    createsPersistentCopy: true,
    contextOnly: false,
  },
  read_memory_source: { ...localRead, parallelSafe: false, executionKind: 'local' },
  recall_memories: { ...localRecall, freeFormEgress: true },
  browser_search_public_web: { ...publicRead, freeFormEgress: true, oncePerRun: true },
  browser_research_public_web: { ...publicRead, freeFormEgress: true },
  browser_read_public_page: publicRead,
  learn_docs_search: publicRead,
  create_reminder: { ...localWrite, localDelivery: 'personal-reminder' },
  cancel_reminder: { ...localWrite, createsPersistentCopy: false },
  // A new delegated reminder may use local private facts, but rule replacement
  // and cancellation cannot follow untrusted evidence into sensitive writes.
  create_recurring_reminder: { ...localWrite, localDelivery: 'personal-reminder' },
  update_recurring_reminder: localWrite,
  cancel_recurring_reminder: { ...localWrite, createsPersistentCopy: false },
  set_user_timezone: localWrite,
  register_followup: localWrite,
  cancel_followup: { ...localWrite, createsPersistentCopy: false },
  remember_memory: localWrite,
  workspace_create: {
    ...localWrite,
    localDelivery: 'workspace-create',
    executionKind: 'non_transactional',
  },
  workspace_replace: { ...workspaceEdit, executionKind: 'non_transactional' },
  workspace_propose_replace: { ...workspaceEdit, policyClass: 'L3' },
  workspace_apply_replace: {
    ...workspaceEdit,
    policyClass: 'L3',
    executionKind: 'non_transactional',
  },
  feishu_docx_read: {
    ...publicRead,
    policyClass: 'L3',
    producesTaint: new Set(['external_untrusted', 'revocable_private']),
  },
  // Bounded read-only IMAP search: read_only (NOT non_transactional), non-parallel, E+R taint.
  email_search_read: {
    executionKind: 'read_only',
    policyClass: 'L3',
    parallelSafe: false,
    producesTaint: new Set(['external_untrusted', 'revocable_private']),
    freeFormEgress: false,
    createsPersistentCopy: false,
    contextOnly: false,
  },
  // Controlled external action proposals create local pending approvals only (never dispatch).
  // Marked createsPersistentCopy: true so they explicitly enter `writes` policy gates.
  propose_email_send: {
    executionKind: 'local',
    policyClass: 'L3',
    parallelSafe: false,
    producesTaint: inherited,
    freeFormEgress: false,
    createsPersistentCopy: true,
    contextOnly: false,
    localDelivery: 'external-proposal',
  },
  propose_feishu_calendar_event: {
    executionKind: 'local',
    policyClass: 'L3',
    parallelSafe: false,
    producesTaint: inherited,
    freeFormEgress: false,
    createsPersistentCopy: true,
    contextOnly: false,
    localDelivery: 'external-proposal',
  },
  browser_use: {
    ...publicRead,
    policyClass: 'L3',
    freeFormEgress: true,
    createsPersistentCopy: true,
  },
  desktop_use: {
    ...publicRead,
    policyClass: 'L3',
    freeFormEgress: true,
    createsPersistentCopy: true,
  },
  browser_download_public_csv: { ...publicRead, policyClass: 'L3', createsPersistentCopy: true },
};

export const REMOTE_MCP_TOOL_POLICY: ResolvedToolPolicy = {
  executionKind: 'read_only',
  policyClass: 'L1',
  parallelSafe: false,
  producesTaint: new Set<RunTaint>(['external_untrusted']),
  freeFormEgress: true,
  createsPersistentCopy: false,
  contextOnly: false,
};

/**
 * Builds the exact per-Run frozen policy map for managed remote MCP tools.
 * Built-in tool IDs and `finish_goal` are never permitted in this dynamic map.
 */
export function buildFrozenMcpToolPolicies(
  mcpTools?: readonly FrozenMcpTool[],
): ReadonlyMap<string, ToolDefinition> | undefined {
  if (!mcpTools || mcpTools.length === 0) return undefined;
  const map = new Map<string, ToolDefinition>();
  for (const tool of mcpTools) {
    if (
      tool.classification !== 'read_only' ||
      !tool.model_name.startsWith('mcp__') ||
      tool.model_name === 'finish_goal' ||
      isToolId(tool.model_name) ||
      map.has(tool.model_name)
    ) {
      continue;
    }
    map.set(tool.model_name, REMOTE_MCP_TOOL_POLICY);
  }
  return map.size > 0 ? map : undefined;
}

export function findFrozenMcpTool(
  mcpTools: readonly FrozenMcpTool[] | undefined,
  toolId: string,
): FrozenMcpTool | null {
  if (!mcpTools?.length || !toolId.startsWith('mcp__') || isToolId(toolId)) return null;
  const matches = mcpTools.filter(
    (tool) => tool.model_name === toolId && tool.classification === 'read_only',
  );
  return matches.length === 1 ? matches[0]! : null;
}

export function isToolId(name: string): name is ToolId {
  return Object.hasOwn(definitions, name);
}

export function toolDefinition(toolId: ToolId): ResolvedToolPolicy {
  return definitions[toolId];
}

export function resolveRunToolPolicy(
  context: RunToolPolicyContext | null | undefined,
  toolId: string,
  memoryEncoderEnabled = true,
): ResolvedToolPolicy | null {
  const mapping = context?.frozenToolPolicies;
  if (isToolId(toolId)) {
    if (mapping?.has(toolId)) return null;
    // Only a proven literal-only path may use the non-egress policy.
    if (toolId === 'recall_memories' && !memoryEncoderEnabled) return localRecall;
    return toolDefinition(toolId);
  }
  const bound = mapping?.get(toolId);
  if (
    !toolId ||
    toolId === 'finish_goal' ||
    !bound ||
    typeof bound.freeFormEgress !== 'boolean' ||
    typeof bound.createsPersistentCopy !== 'boolean' ||
    typeof bound.contextOnly !== 'boolean' ||
    typeof bound.parallelSafe !== 'boolean' ||
    !['L0', 'L1', 'L2', 'L3'].includes(bound.policyClass) ||
    !['local', 'read_only', 'non_transactional'].includes(bound.executionKind) ||
    bound.localDelivery !== undefined ||
    (bound.contextOnly &&
      (bound.freeFormEgress || bound.createsPersistentCopy || bound.executionKind !== 'read_only'))
  )
    return null;
  if (bound.producesTaint === 'inherit') return { ...bound, producesTaint: inherited };
  if (!(bound.producesTaint instanceof Set)) return null;
  for (const source of bound.producesTaint) {
    if (
      source !== 'private_local' &&
      source !== 'external_untrusted' &&
      source !== 'revocable_private'
    )
      return null;
  }
  return bound as ResolvedToolPolicy;
}
