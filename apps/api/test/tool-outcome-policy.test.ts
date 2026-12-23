import { expect, test } from 'bun:test';
import { toolDefinition } from '../src/agent/tools/definitions.js';
import {
  hasBlockingInvocationFailure,
  type RunInvocationState,
} from '../src/agent/tools/invocations/run-state.js';
import {
  classifyLedgerOutcome,
  classifyToolOutcome,
  isRecoverableToolFailure,
  researchToolRole,
} from '../src/agent/tools/outcome-policy.js';

const row = (
  tool_id: string,
  outcome_kind: RunInvocationState['outcome_kind'],
  state: RunInvocationState['state'] = 'completed',
): RunInvocationState => ({
  invocation_id: '00000000-0000-4000-8000-000000000001',
  call_key: 'harness/1',
  tool_id,
  state,
  outcome_kind,
  approval_id: null,
  approval_ref: null,
});

test('completed recoverable failures do not block later actions, but remain failed observations', () => {
  for (const tool of [
    'browser_research_public_web',
    'learn_docs_search',
    'browser_read_public_page',
    'browser_download_public_csv',
    'browser_search_public_web',
  ]) {
    const expected =
      tool === 'browser_research_public_web'
        ? 'recoverable_research_failure'
        : 'recoverable_read_failure';
    const failed = row(tool, 'failed');
    expect(classifyToolOutcome(tool, 'failed')).toBe(expected);
    expect(classifyLedgerOutcome(failed)).toBe(expected);
    expect(isRecoverableToolFailure(classifyLedgerOutcome(failed))).toBe(true);
    expect(hasBlockingInvocationFailure(failed)).toBe(false);
    expect(classifyToolOutcome(tool, 'denied')).toBe('denied');
    expect(classifyLedgerOutcome(row(tool, 'denied'))).toBe('denied');
    expect(hasBlockingInvocationFailure(row(tool, null, 'unknown'))).toBe(true);
  }
  for (const tool of ['workspace_read', 'feishu_docx_read', 'workspace_replace']) {
    expect(classifyToolOutcome(tool, 'failed')).toBe('failed');
    expect(hasBlockingInvocationFailure(row(tool, 'failed'))).toBe(true);
  }
});

test('only loader input errors are recoverable and the loader is context-only', () => {
  expect(
    classifyLedgerOutcome({ ...row('load_skill', 'denied'), error_code: 'TOOL_INPUT_INVALID' }),
  ).toBe('recoverable_skill_input');
  expect(
    classifyLedgerOutcome({
      ...row('mcp__example__read', 'denied'),
      error_code: 'TOOL_INPUT_INVALID',
    }),
  ).toBe('denied');
  expect(classifyLedgerOutcome({ ...row('load_skill', 'denied'), error_code: 'TOOL_DENIED' })).toBe(
    'denied',
  );
  expect(researchToolRole(null, 'load_skill')).toBe('context');
  expect(toolDefinition('load_skill').producesTaint.size).toBe(0);
});

test('reservation, approval, denial and successful observations remain distinct ledger states', () => {
  const tool = 'workspace_propose_replace';
  expect(classifyLedgerOutcome(row(tool, null, 'reserved'))).toBe('unresolved');
  expect(classifyLedgerOutcome(row(tool, null, 'unknown'))).toBe('unknown');
  for (const status of [
    'success',
    'approval_pending',
    'clarification',
    'time_error',
    'denied',
  ] as const) {
    const observation = row(tool, status);
    expect(classifyLedgerOutcome(observation)).toBe(status);
    expect(hasBlockingInvocationFailure(observation)).toBe(false);
  }
});

test('research composition uses exact frozen identity, not prefixes or generic read-only behavior', () => {
  const localRead = toolDefinition('get_user_prefs');
  const context = {
    frozenToolPolicies: new Map([
      ['fixture_loader', { ...localRead, contextOnly: true }],
      ['fixture_business_read', localRead],
    ]),
  };
  expect(researchToolRole(context, 'fixture_loader')).toBe('context');
  expect(researchToolRole(context, 'fixture_business_read')).toBe('business');
  expect(researchToolRole(context, 'fixture_loader_suffix')).toBeNull();
  expect(researchToolRole(null, 'fixture_loader')).toBeNull();
  expect(researchToolRole(context, 'finish_goal')).toBe('control');
  expect(researchToolRole(context, 'browser_research_public_web')).toBe('research');
  expect(researchToolRole(context, 'get_user_prefs')).toBe('business');
  expect(researchToolRole(context, 'read_run_observation')).toBe('business');
});
