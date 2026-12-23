import { resolveRunToolPolicy } from './definitions.js';
import type { RunToolPolicyContext, ToolResult } from './contracts.js';

export type LedgerOutcome =
  | 'success'
  | 'approval_pending'
  | 'clarification'
  | 'time_error'
  | 'denied'
  | 'failed';

export type OutcomeClassification =
  | Exclude<LedgerOutcome, 'failed'>
  | 'unknown'
  | 'unresolved'
  | 'failed'
  | 'recoverable_read_failure'
  | 'recoverable_research_failure'
  | 'recoverable_skill_input';

// Recovery after an accepted operational failure is distinct from proving the
// goal complete. Only research has an independent later evidence requirement
// that can supersede its earlier failed attempts. Approval resolution and hard
// denial handling remain the responsibility of each consumer.
export function classifyToolOutcome(
  toolId: string,
  outcome: ToolResult['status'] | LedgerOutcome,
  errorCode?: string | null,
): Exclude<OutcomeClassification, 'unresolved'> {
  if (toolId === 'load_skill' && outcome === 'denied' && errorCode === 'TOOL_INPUT_INVALID')
    return 'recoverable_skill_input';
  if (outcome === 'ok') return 'success';
  if (outcome !== 'failed') return outcome;
  // Managed remote MCP tools are Phase 1 read-only external observations; completed
  // operational failures (timeout/service/protocol/too_large) return to the model as
  // recoverable failure observations rather than aborting the Run or claiming success.
  if (toolId.startsWith('mcp__')) return 'recoverable_read_failure';
  switch (toolId) {
    case 'browser_research_public_web':
      return 'recoverable_research_failure';
    case 'learn_docs_search':
    case 'browser_read_public_page':
    case 'browser_download_public_csv':
    case 'browser_search_public_web':
      return 'recoverable_read_failure';
    default:
      return 'failed';
  }
}

export function classifyLedgerOutcome(row: {
  tool_id: string;
  state: 'reserved' | 'unknown' | 'completed';
  outcome_kind: LedgerOutcome | null;
  error_code?: string | null;
}): OutcomeClassification {
  if (row.state === 'unknown') return 'unknown';
  if (row.state !== 'completed' || row.outcome_kind === null) return 'unresolved';
  return classifyToolOutcome(row.tool_id, row.outcome_kind, row.error_code);
}

export function isRecoverableToolFailure(outcome: OutcomeClassification): boolean {
  return (
    outcome === 'recoverable_read_failure' ||
    outcome === 'recoverable_research_failure' ||
    outcome === 'recoverable_skill_input'
  );
}

// Only explicitly classified context loaders and the control exit are exempt
// from business mixing. Unknown identities cannot be assumed to be loaders.
export function researchToolRole(
  context: RunToolPolicyContext | null,
  toolId: string,
): 'research' | 'business' | 'context' | 'control' | null {
  if (toolId === 'finish_goal') return 'control';
  const policy = resolveRunToolPolicy(context, toolId);
  if (!policy) return null;
  if (toolId === 'browser_research_public_web') return 'research';
  return policy.contextOnly ? 'context' : 'business';
}
