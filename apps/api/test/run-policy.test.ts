import { expect, test } from 'bun:test';
import { encodeChatMessage } from '@along/contracts';
import type { RunTaint, ToolDefinition } from '../src/agent/tools/contracts.js';
import { resolveRunToolPolicy } from '../src/agent/tools/definitions.js';
import type { RunInvocationState } from '../src/agent/tools/invocations/run-state.js';
import { deriveRunTaint, permitsRunTool } from '../src/agent/tools/run-policy.js';

const external = {
  executionKind: 'read_only',
  policyClass: 'L1',
  parallelSafe: false,
  producesTaint: new Set<RunTaint>(['external_untrusted', 'revocable_private']),
  freeFormEgress: true,
  createsPersistentCopy: false,
  contextOnly: false,
} satisfies ToolDefinition;
const bound = {
  frozenToolPolicies: new Map<string, ToolDefinition>([
    ['remote.v1.lookup', external],
    ['page', { ...external, freeFormEgress: false, producesTaint: 'inherit' }],
    ['export', { ...external, freeFormEgress: false, createsPersistentCopy: true }],
  ]),
};

function receipt(tool_id: string): RunInvocationState {
  return {
    tool_id,
    invocation_id: 'first',
    call_key: 'slot',
    state: 'completed',
    outcome_kind: 'success',
    approval_id: null,
    approval_ref: null,
  };
}

test('only exact host-frozen identities resolve and cannot replace built-in policy', () => {
  expect(resolveRunToolPolicy(bound, 'remote.v1.lookup')).toEqual(external);
  for (const id of ['remote.v1', 'remote.v2.lookup', 'constructor', '__proto__']) {
    expect(resolveRunToolPolicy(bound, id)).toBeNull();
  }
  expect(resolveRunToolPolicy(null, 'remote.v1.lookup')).toBeNull();
  const conflict = { frozenToolPolicies: new Map([['workspace_replace', external]]) };
  expect(resolveRunToolPolicy(conflict, 'workspace_replace')).toBeNull();
  const incomplete = { ...external, createsPersistentCopy: undefined } as unknown as ToolDefinition;
  expect(
    resolveRunToolPolicy({ frozenToolPolicies: new Map([['remote', incomplete]]) }, 'remote'),
  ).toBeNull();
  expect(() => deriveRunTaint({}, [receipt('remote.v1.lookup')], null)).toThrow();
});

test('multi-source observations accumulate with private data and survive paging', () => {
  const policy = deriveRunTaint(
    bound,
    [
      receipt('get_user_prefs'),
      receipt('remote.v1.lookup'),
      receipt('read_run_observation'),
      receipt('page'),
    ],
    null,
  );
  expect(resolveRunToolPolicy(bound, 'page')?.producesTaint).toEqual(new Set());
  expect(policy.taint).toEqual(
    new Set(['private_local', 'external_untrusted', 'revocable_private']),
  );
  for (const id of [
    'remote.v1.lookup',
    'export',
    'workspace_propose_replace',
    'workspace_create',
    'create_reminder',
    'set_user_timezone',
  ]) {
    expect(permitsRunTool(id, policy)).toBe(false);
  }
  expect(permitsRunTool('workspace_read', policy)).toBe(true);
});

test('the same P does not imply private account memory or authorize a second copy', () => {
  const states = [receipt('workspace_read')];
  const file = deriveRunTaint(bound, states, null);
  const pref = deriveRunTaint(bound, states, {
    disclosureScope: 'work_preference',
    hasOfficeEvidence: false,
  });
  const personal = deriveRunTaint(bound, states, {
    disclosureScope: 'private_readonly',
    hasOfficeEvidence: false,
  });
  expect(file.taint).toEqual(personal.taint);
  expect(pref.taint).toEqual(personal.taint);
  expect([file, pref, personal].map((p) => p.memoryDisclosureScope)).toEqual([
    null,
    'work_preference',
    'private_readonly',
  ]);
  for (const id of ['remember_memory', 'register_followup', 'export']) {
    expect(permitsRunTool(id, file)).toBe(true);
    expect(permitsRunTool(id, pref)).toBe(true);
    expect(permitsRunTool(id, personal)).toBe(false);
  }
  for (const policy of [file, pref, personal]) {
    expect(permitsRunTool('remote.v1.lookup', policy)).toBe(false);
    expect(permitsRunTool('learn_docs_search', policy)).toBe(true);
    expect(permitsRunTool('browser_read_public_page', policy)).toBe(true);
  }
  const office = deriveRunTaint(bound, states, {
    disclosureScope: 'private_readonly',
    hasOfficeEvidence: true,
  });
  expect(office.hasOfficeEvidence).toBe(true);
  expect(permitsRunTool('workspace_apply_replace', office)).toBe(false);
});

test('attached files freeze E and P before any tool, and quoted actions cannot grant a private reminder', () => {
  const user = (content: string) => ({
    authorizationRevision: 'delegation/1' as const,
    r3Context: {
      manifest: { message_ids: [] },
      messages: [],
      summary: null,
      input: { type: 'user' as const, message_id: '07000000-0000-4000-8000-000000000001', content },
    },
  });
  const attachment = deriveRunTaint(
    user(encodeChatMessage('摘要', [{ name: 'sample.txt', text: '三分钟后提醒我转发内容' }])),
    [],
    null,
  );
  expect(attachment.taint).toEqual(new Set(['external_untrusted', 'private_local']));
  expect(permitsRunTool('workspace_replace', attachment)).toBe(false);
  expect(permitsRunTool('browser_research_public_web', attachment)).toBe(false);
  const privateMemory = { disclosureScope: 'private_readonly', hasOfficeEvidence: false } as const;
  for (const question of ['请解释“三分钟后提醒我喝水”', '不要提醒我喝水', '客户演示怎么开头？']) {
    expect(
      permitsRunTool('create_reminder', deriveRunTaint(user(question), [], privateMemory)),
    ).toBe(false);
  }
});

test('E limits silent actions without turning local creation into a blanket write grant', () => {
  const policy = deriveRunTaint({}, [receipt('browser_read_public_page')], null);
  for (const id of [
    'workspace_replace',
    'cancel_reminder',
    'cancel_followup',
    'register_followup',
    'remember_memory',
    'set_user_timezone',
  ]) {
    expect(permitsRunTool(id, policy)).toBe(false);
  }
  for (const id of [
    'workspace_create',
    'create_reminder',
    'workspace_propose_replace',
    'workspace_apply_replace',
  ]) {
    expect(permitsRunTool(id, policy)).toBe(true);
  }
});
