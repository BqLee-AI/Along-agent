import type { GoalResult } from '@along/contracts';
import type {
  BrowserResearchPublicWebPayload,
  HarnessModelReply,
  HarnessObservation,
  HarnessR3ContextStart,
} from '../src/platform/harness-contracts';
import { expect, test } from 'bun:test';
import { RuntimeResearch } from '../src/agent/runtime/runtime-research.js';
import { executeRuntimeLoop } from '../src/agent/runtime/runtime-loop.js';
import { RuntimeState } from '../src/agent/runtime/runtime-state.js';
import type { HarnessSessionOperations } from '../src/agent/runtime/session.js';
import {
  LOAD_SKILL_RESERVED_TOOL_DEFINITION,
  selectDelegationToolDefinitions,
} from '../src/agent/tools/catalog.js';
import type { ToolResult } from '../src/agent/tools/contracts.js';
import { toolDefinition } from '../src/agent/tools/definitions.js';

const tool = 'browser_research_public_web';
const searchId = '00000000-0000-4000-8000-000000000001';
const readId = '00000000-0000-4000-8000-000000000002';
const laterSearchId = '00000000-0000-4000-8000-000000000003';
const candidate = {
  source_id: `${searchId}:1`,
  url: 'https://example.com/releases',
  title: 'Release notes',
  snippet: 'An upcoming release',
  page: null,
};
const secondCandidate = {
  ...candidate,
  source_id: `${searchId}:2`,
  url: 'https://example.com/announcements',
};
const page = {
  url: 'https://example.com/releases/v1',
  title: 'Version 1 release notes',
  text: 'Version 1 released Tuesday.',
  truncated: false,
};

function observation(
  invocation_id: string,
  action: BrowserResearchPublicWebPayload['action'],
  items: BrowserResearchPublicWebPayload['items'],
  purpose?: BrowserResearchPublicWebPayload['purpose'],
) {
  return {
    view: 'full',
    invocation_id,
    tool_id: tool,
    result: { status: 'ok', result: { kind: tool, provider: 'deepseek', action, items, purpose } },
  } as const;
}

function completed(...receipt_refs: string[]): GoalResult {
  return {
    status: 'completed',
    outcomes: [{ description: 'Release evidence', status: 'achieved', receipt_refs }],
    clarification: null,
    answer: 'Found release evidence.',
  };
}

test('checks argument shape and accepts only source IDs from this Run', () => {
  const research = new RuntimeResearch();
  const query = ` ${'🧪'.repeat(128)} `;
  expect(research.arguments(JSON.stringify({ query }))).toEqual({ query });
  expect(research.arguments(JSON.stringify({ query: '🧪'.repeat(129) }))).toBeNull();
  expect(research.arguments('{"query":"   "}')).toBeNull();
  expect(research.arguments('{"query":"terms","purpose":"invalid"}')).toBeNull();
  expect(research.arguments('{"query":"terms","sources":[]}')).toBeNull();
  expect(research.arguments('{"sources":["https://example.com/"]}')).toBeNull();

  const readArgs = { sources: [candidate.source_id] };
  expect(research.arguments(JSON.stringify(readArgs))).toBeNull();
  research.restore(observation(searchId, 'search', [candidate]));
  expect(research.arguments(JSON.stringify(readArgs))).toEqual(readArgs);
  expect(
    research.arguments(JSON.stringify({ sources: [candidate.source_id, candidate.source_id] })),
  ).toBeNull();
});

test('requires restored page evidence for verification, not summaries or unsuccessful reads', () => {
  const research = new RuntimeResearch();
  const search = observation(searchId, 'search', [candidate, secondCandidate]);
  research.restore(search);
  expect(research.missingEvidence(completed(searchId))).toContain('actual page text');
  expect(research.finishGuidance()).toContain('read relevant unread candidates');

  const missed = observation(readId, 'read', [secondCandidate]);
  research.accept(readId, missed.result, { sources: [secondCandidate.source_id] });
  expect(research.missingEvidence(completed(searchId, readId))).toContain('actual page text');

  const hit = observation(laterSearchId, 'read', [{ ...candidate, page }]);
  const restored = new RuntimeResearch();
  for (const saved of [search, missed, hit]) restored.restore(saved);
  expect(restored.missingEvidence(completed(searchId))).toContain('actual page text');
  expect(restored.missingEvidence(completed(laterSearchId))).toBeNull();
  expect(restored.finishGuidance()).not.toContain('read relevant unread candidates');
});

test('locks discovery purpose at the first successful search and needs a nonempty result', () => {
  const research = new RuntimeResearch();
  const unsuccessful = observation(searchId, 'search', [], 'find_sources');
  research.accept(searchId, unsuccessful.result, {
    query: 'release notes',
    purpose: 'find_sources',
  });
  expect(research.missingEvidence(completed(searchId))).toContain('receipt that returned sources');
  const later = observation(laterSearchId, 'search', [
    { ...candidate, source_id: `${laterSearchId}:1` },
  ]);
  research.accept(laterSearchId, later.result, { query: 'official release notes' });
  expect(research.missingEvidence(completed(laterSearchId))).toBeNull();
});

const prefsId = '00000000-0000-4000-8000-000000000004';
const inputId = '00000000-0000-4000-8000-000000000005';
const prefs = {
  view: 'full',
  invocation_id: prefsId,
  tool_id: 'get_user_prefs',
  result: {
    status: 'ok',
    result: {
      kind: 'prefs',
      timezone_id: 'Asia/Shanghai',
      alias_version: 'v1',
      quiet_hours: null,
      locale: null,
    },
  },
} satisfies HarnessObservation;

test('restores mixed discovery as requiring body evidence regardless of other receipt position', () => {
  for (const prior of [true, false]) {
    const research = new RuntimeResearch();
    const search = observation(searchId, 'search', [candidate], 'find_sources');
    const read = observation(readId, 'read', [{ ...candidate, page }]);
    for (const saved of prior ? [prefs, search] : [search, prefs]) research.restore(saved);
    expect(research.missingEvidence(completed(searchId, prefsId))).toContain('actual page text');
    research.restore(read);
    expect(research.missingEvidence(completed(readId, prefsId))).toBeNull();
  }
});

function proposal(name: string, args: unknown) {
  return {
    content: null,
    tool_calls: [
      {
        type: 'function' as const,
        id: `call-${name}`,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}

function startWith(
  businessTools: string[],
  observations: HarnessObservation[] = [],
  pending: HarnessModelReply['message'] | null = null,
): HarnessR3ContextStart {
  const context = {
    manifest: { message_ids: [] },
    messages: [],
    summary: null,
    input: {
      type: 'user' as const,
      message_id: inputId,
      content: 'Find release evidence and check my timezone.',
    },
  };
  return {
    protocol: 'harness/v8',
    type: 'start',
    tools: selectDelegationToolDefinitions(businessTools, []),
    trusted_context: {
      version: 1,
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'server-owned',
      input_message_id: inputId,
      received_at_utc: '2026-12-14T00:00:00Z',
      request_anchor_utc: '2026-12-14T00:00:00Z',
      continuation: null,
      timezone: {
        timezone_id: 'Asia/Shanghai',
        source: 'preference',
        reference: inputId,
      },
      time_capabilities: { elapsed_revision: null, wall_rules: null },
      workspaces: [],
    },
    r3_context: observations.length ? null : context,
    snapshot: observations.length
      ? {
          version: 4,
          original_manifest: context.manifest,
          original_summary: null,
          context,
          tool_refs: observations.map(({ invocation_id }) => invocation_id),
          next_call_no: observations.length + 1,
          usage: { iterations: observations.length + 1, tokens: 10 },
          waiting: null,
          native_state: {
            protected_messages: [{ role: 'user', content: context.input.content }],
            history_index: 0,
            units: observations.map((observation) => ({
              observation,
              entries: [{ role: 'user', content: JSON.stringify(observation) }],
              seen: true,
              projected: false,
            })),
            hard_denied: '',
            closing_goal: false,
            pending_model: pending,
          },
        }
      : null,
    observations,
    approval: null,
    context_policy: {
      revision: 'r2a/1',
      completion_cap: 100,
      model_window_tokens: 1000,
      reserve_tokens: 10,
      input_meter: 'verified',
      meter_revision: 'fixture/1',
      model_binding: { model: 'fixture', adapter_revision: 'fixture/1' },
    },
    budget: { max_iterations: 10, max_tokens: 1000 },
  };
}

function loopOps(
  replies: HarnessModelReply['message'][],
  results: { invocation_id: string; tool_id: string; result: ToolResult }[],
) {
  const reserved: string[] = [];
  const finished: GoalResult[] = [];
  const messages: string[] = [];
  const failed: unknown[] = [];
  const ops: HarnessSessionOperations = {
    permitsBatch: async (names) => names.every((name) => reads.includes(name)),
    pauseProbe: async () => ({ pending: false }),
    pausePoint: async () => ({ paused: false }),
    measureContext: async () => ({
      wire_bytes: 100,
      http_bytes: 100,
      input_meter: { quality: 'verified', input_tokens: 10, meter_revision: 'fixture/1' },
      output_ceiling: 100,
      limit_reason: null,
    }),
    startModel: async (input, accept) => {
      messages.push(...input.messages.map(({ content }) => content ?? ''));
      const message = replies.shift();
      if (!message) throw new Error('unexpected model request');
      accept({ type: 'complete', reply: { message, usage: { total_tokens: 10 } } });
    },
    nextModel: async () => {
      throw new Error('unexpected delta');
    },
    emitDelta: async () => ({ accepted: true }),
    reserveToolBatch: async (inputs) => {
      reserved.push(...inputs.map(({ tool_id }) => tool_id));
      return {
        invocation_ids: results.slice(0, inputs.length).map(({ invocation_id }) => invocation_id),
      };
    },
    reserveTool: async ({ tool_id }) => {
      reserved.push(tool_id);
      const result = results[0];
      if (!result || result.tool_id !== tool_id) throw new Error('unexpected reservation');
      return { invocation_id: result.invocation_id };
    },
    invokeTool: async ({ invocation_id }, accept) => {
      const result = results.shift()!;
      expect(invocation_id).toBe(result.invocation_id);
      accept({ ...result.result, invocationId: invocation_id, replayed: false });
    },
    readContextSource: async () => {
      throw new Error('unexpected source read');
    },
    writeSnapshot: async () => {
      throw new Error('unexpected snapshot');
    },
    suspend: async () => {
      throw new Error('unexpected suspension');
    },
    finishGoal: async ({ goal_result }) => {
      finished.push(goal_result);
      return { accepted: true };
    },
    finish: async (result) => {
      failed.push(result);
      return { accepted: true };
    },
  };
  return { ops, reserved, finished, messages, failed };
}

const reads = [prefs.tool_id, 'list_tasks'];
function batch(size: number) {
  return {
    content: null,
    tool_calls: Array.from({ length: size }, (_, i) => ({
      ...proposal(prefs.tool_id, {}).tool_calls[0]!,
      id: `read-${i}`,
    })),
  };
}
function receipts(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...prefs,
    invocation_id: `00000000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`,
  }));
}

test('three independent reads overlap, but the next request observes proposal order and one charge', async () => {
  const results = receipts(3);
  const ids = results.map(({ invocation_id }) => invocation_id);
  const goal = completed(...ids);
  for (const serial of [false, true]) {
    const start = startWith(reads);
    const state = new RuntimeState(start);
    const calls = batch(3).tool_calls;
    const proposals = serial
      ? calls.map((call) => ({ content: null, tool_calls: [call] }))
      : [batch(3)];
    const fixture = loopOps([...proposals, proposal('finish_goal', goal)], [...results]);
    const order: string[] = [];
    if (!serial) {
      const last = Promise.withResolvers<void>();
      fixture.ops.invokeTool = async ({ invocation_id }, accept) => {
        if (invocation_id === ids[2]) last.resolve();
        else await last.promise;
        order.push(invocation_id);
        accept({ ...prefs.result, invocationId: invocation_id, replayed: false });
      };
    }
    await executeRuntimeLoop(state, start, fixture.ops);
    expect(fixture.reserved).toEqual(Array(3).fill(prefs.tool_id));
    expect(fixture.finished).toEqual([goal]);
    expect(state.budget.usage()).toEqual(
      serial ? { iterations: 4, tokens: 40 } : { iterations: 2, tokens: 20 },
    );
    expect(state.toolRefs).toEqual(ids);
    expect(state.nextCall).toBe(4);
    if (!serial) {
      expect(order[0]).toBe(ids[2]);
      expect(state.context.units.flatMap((unit) => unit.entries)).toMatchObject([
        { role: 'assistant', tool_calls: calls },
        ...calls.map(({ id }) => ({ role: 'tool', tool_call_id: id })),
      ]);
    }
  }
});

test('batch validation rejects every member before reserving a prefix', async () => {
  const first = batch(1).tool_calls[0]!;
  for (const invalid of [
    batch(7),
    ...[
      'finish_goal',
      'workspace_replace',
      'workspace_propose_replace',
      tool,
      'read_run_observation',
      'unregistered',
      'get_task',
    ].map((name) => ({
      content: null,
      tool_calls: [first, ...proposal(name, {}).tool_calls],
    })),
    { content: null, tool_calls: [first, first] },
    {
      content: null,
      tool_calls: [first, ...proposal(prefs.tool_id, { ref: first.id }).tool_calls],
    },
  ]) {
    const start = startWith([
      ...reads,
      tool,
      'get_task',
      'read_run_observation',
      'workspace_replace',
      'workspace_propose_replace',
    ]);
    const fixture = loopOps([invalid, proposal('finish_goal', completed())], []);
    await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops);
    expect(fixture.reserved).toEqual([]);
    expect(fixture.finished).toEqual([completed()]);
  }
});

test('six reads may reach 64 exactly; seven or an excess reference never enter a reservation', async () => {
  for (const prior of [58, 59]) {
    const all = receipts(prior + 6);
    const start = startWith([...reads, 'workspace_read'], all.slice(0, prior));
    start.budget.max_iterations = 80;
    const six = batch(6);
    six.tool_calls[3]!.function = {
      name: 'workspace_read',
      arguments: JSON.stringify({ workspace_id: 'docs', path: 'missing.txt' }),
    };
    const partial = {
      ...all[prior + 3]!,
      tool_id: 'workspace_read',
      result: {
        status: 'ok',
        result: { kind: 'operation_error', path: 'missing.txt', reason: 'not_found' },
      },
    } as const;
    const fixture = loopOps(
      [six, proposal('finish_goal', completed())],
      all.slice(prior).map((row, i) => (i === 3 ? partial : row)),
    );
    fixture.ops.permitsBatch = async () => true;
    const state = new RuntimeState(start);
    await executeRuntimeLoop(state, start, fixture.ops);
    expect(state.toolRefs).toEqual(
      all.slice(0, prior === 58 ? 64 : prior).map((r) => r.invocation_id),
    );
    expect(fixture.reserved).toHaveLength(prior === 58 ? 6 : 0);
    if (prior === 58) expect(state.context.units[61]!.observation).toEqual(partial);
  }
});

test('a permission stop in the middle preserves peers and rejects further business calls', async () => {
  const start = startWith(reads);
  const state = new RuntimeState(start);
  const rows = receipts(3);
  const denied = {
    ...rows[1]!,
    result: { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message: 'denied' } },
  } as const;
  const goal = completed(rows[0]!.invocation_id, rows[2]!.invocation_id);
  const fixture = loopOps(
    [batch(3), batch(2), proposal('finish_goal', goal)],
    [rows[0]!, denied, rows[2]!],
  );
  await executeRuntimeLoop(state, start, fixture.ops);
  expect(state.hardDenied).toBe('TOOL_FORBIDDEN');
  expect(state.context.units.map((unit) => unit.observation)).toEqual([rows[0], denied, rows[2]]);
  expect(fixture.reserved).toEqual(Array(3).fill(prefs.tool_id));
  expect(fixture.finished).toEqual([goal]);
});

test('a lost reply drains all siblings without writing a partial batch or starting another model', async () => {
  const start = startWith(reads);
  const state = new RuntimeState(start);
  const fixture = loopOps([batch(2)], receipts(2));
  let drained = false;
  fixture.ops.invokeTool = async ({ invocation_id }, _accept, signal) => {
    if (!invocation_id.endsWith('100')) throw new Error('lost reply');
    const turn = Promise.withResolvers<void>();
    setImmediate(turn.resolve);
    await turn.promise;
    drained = signal?.aborted === true;
    throw new Error('peer stopped');
  };
  await expect(executeRuntimeLoop(state, start, fixture.ops)).rejects.toThrow('lost reply');
  expect(drained).toBe(true);
  expect(state.toolRefs).toEqual([]);
  expect(state.context.units).toEqual([]);
});
test('restored mixed Run corrects stale research and summary-only completion before truthful partial result', async () => {
  const search = observation(searchId, 'search', [candidate], 'find_sources');
  const start = startWith(
    [tool, prefs.tool_id],
    [search, prefs],
    proposal(tool, { sources: [candidate.source_id] }),
  );
  const partial: GoalResult = {
    status: 'partial',
    outcomes: [
      { description: 'Timezone checked', status: 'achieved', receipt_refs: [prefsId] },
      { description: 'Release date unverified', status: 'not_done', receipt_refs: [] },
    ],
    clarification: null,
    answer: 'Timezone checked; release unverified.',
  };
  const fixture = loopOps(
    [proposal('finish_goal', completed(searchId, prefsId)), proposal('finish_goal', partial)],
    [],
  );
  fixture.ops.permitsTool = async (name) => name !== tool;
  await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops);
  const feedback = fixture.messages.join('\n');
  expect(feedback).toContain('no longer available');
  expect(feedback).toContain('actual page text');
  expect(feedback).not.toContain('read relevant unread candidates');
  expect(fixture.finished).toEqual([partial]);
  expect(fixture.reserved).toEqual([]);
  expect(fixture.failed).toEqual([]);
});

test('live research obtains page evidence before private read, then corrects an omitted research receipt', async () => {
  const search = observation(searchId, 'search', [candidate], 'find_sources');
  const read = observation(readId, 'read', [{ ...candidate, page }]);
  const start = startWith([tool, prefs.tool_id]);
  const goal = completed(readId, prefsId);
  const fixture = loopOps(
    [
      proposal(tool, { query: 'release', purpose: 'find_sources' }),
      proposal(tool, { sources: [candidate.source_id] }),
      proposal(prefs.tool_id, {}),
      proposal(tool, { query: 'release date' }),
      proposal('finish_goal', completed(prefsId)),
      proposal('finish_goal', goal),
    ],
    [search, read, prefs],
  );
  fixture.ops.permitsTool = async (name) =>
    name !== tool || !fixture.reserved.includes(prefs.tool_id);
  await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops);
  expect(fixture.reserved).toEqual([tool, tool, prefs.tool_id]);
  expect(fixture.finished).toEqual([goal]);
  expect(fixture.messages.join('\n')).toContain('no longer available');
  expect(fixture.messages.join('\n')).toContain('actual page text');
  expect(fixture.failed).toEqual([]);
});

for (const restored of [false, true]) {
  test(`a frozen context loader preserves ${restored ? 'restored' : 'live'} link discovery`, async () => {
    const loader = 'fixture_context_loader';
    const toolPolicyContext = {
      frozenToolPolicies: new Map([
        [loader, { ...toolDefinition('get_user_prefs'), contextOnly: true }],
      ]),
    };
    const loaded = { ...prefs, tool_id: loader };
    const search = observation(searchId, 'search', [candidate], 'find_sources');
    const goal = completed(searchId);
    const start = startWith([tool, prefs.tool_id], restored ? [loaded, search] : []);
    start.tools = start.tools.map((definition) =>
      definition.name === prefs.tool_id ? { ...definition, name: loader } : definition,
    );
    const fixture = loopOps(
      [
        ...(restored
          ? []
          : [proposal(loader, {}), proposal(tool, { query: 'release', purpose: 'find_sources' })]),
        proposal('finish_goal', goal),
        proposal('finish_goal', {
          status: 'blocked',
          outcomes: [{ description: 'Evidence unavailable', status: 'not_done', receipt_refs: [] }],
          clarification: null,
          answer: 'Evidence unavailable.',
        }),
      ],
      restored ? [] : [loaded, search],
    );
    await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops, { toolPolicyContext });
    expect(fixture.finished).toEqual([goal]);
    expect(fixture.reserved).toEqual(restored ? [] : [loader, tool]);
  });
}

for (const restored of [false, true]) {
  test(`load_skill is context-only during ${restored ? 'restored' : 'live'} source discovery`, async () => {
    const loaded = {
      view: 'full',
      invocation_id: prefsId,
      tool_id: 'load_skill',
      result: {
        status: 'ok',
        result: {
          kind: 'skill_loaded',
          skill: { id: inputId, revision: 1, name: 'release', body: 'Find release links.' },
        },
      },
    } satisfies HarnessObservation;
    const search = observation(searchId, 'search', [candidate], 'find_sources');
    const goal = completed(searchId);
    const start = startWith([tool], restored ? [loaded, search] : []);
    start.tools.push(LOAD_SKILL_RESERVED_TOOL_DEFINITION);
    const fixture = loopOps(
      [
        ...(restored
          ? []
          : [
              proposal('load_skill', { name: 'release' }),
              proposal(tool, { query: 'release', purpose: 'find_sources' }),
            ]),
        proposal('finish_goal', goal),
      ],
      restored ? [] : [loaded, search],
    );
    await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops);
    expect(fixture.finished).toEqual([goal]);
    expect(fixture.reserved).toEqual(restored ? [] : ['load_skill', tool]);
  });
}

test('a frozen context loader does not itself satisfy source discovery or verification', () => {
  const loader = 'fixture_context_loader';
  const context = {
    frozenToolPolicies: new Map([
      [loader, { ...toolDefinition('get_user_prefs'), contextOnly: true }],
    ]),
  };
  const discovery = new RuntimeResearch(context);
  discovery.restore({ ...prefs, tool_id: loader });
  discovery.restore(observation(searchId, 'search', [candidate], 'find_sources'));
  expect(discovery.missingEvidence(completed(prefsId))).toContain('receipt that returned sources');

  const verification = new RuntimeResearch(context);
  verification.restore({ ...prefs, tool_id: loader });
  verification.restore(observation(searchId, 'search', [candidate]));
  expect(verification.missingEvidence(completed(prefsId))).toContain('actual page text');
  expect(verification.missingEvidence(completed(searchId, prefsId))).toContain('actual page text');
});

test('unresolved frozen tool identity in a restored ledger cannot reach the model', async () => {
  const unknown = 'fixture_unknown_loader';
  const saved = { ...prefs, tool_id: unknown };
  const start = startWith([tool, prefs.tool_id], [saved]);
  const fixture = loopOps([proposal('finish_goal', completed(prefsId))], []);
  await expect(executeRuntimeLoop(new RuntimeState(start), start, fixture.ops)).rejects.toThrow(
    'unresolved tool policy',
  );
  expect(fixture.finished).toEqual([]);
  expect(fixture.messages).toEqual([]);
});

test('an advertised tool without a frozen identity cannot be reserved', async () => {
  const unknown = 'fixture_unknown_loader';
  const saved = { ...prefs, tool_id: unknown };
  const live = startWith([prefs.tool_id]);
  live.tools = live.tools.map((definition) =>
    definition.name === prefs.tool_id ? { ...definition, name: unknown } : definition,
  );
  const proposed = loopOps([proposal(unknown, {})], [saved]);
  await executeRuntimeLoop(new RuntimeState(live), live, proposed.ops);
  expect(proposed.reserved).toEqual([]);
  expect(proposed.failed).toMatchObject([{ error: { code: 'TOOL_DENIED' } }]);
});

test('ordinary search permits a later local read but not a second search', async () => {
  const name = 'browser_search_public_web';
  const search = {
    view: 'full',
    invocation_id: searchId,
    tool_id: name,
    result: {
      status: 'ok',
      result: {
        kind: name,
        items: [{ url: candidate.url, title: candidate.title, snippet: candidate.snippet, page }],
      },
    },
  } satisfies HarnessObservation;
  const start = startWith([name, prefs.tool_id]);
  const goal = completed(searchId, prefsId);
  const fixture = loopOps(
    [
      proposal(name, { query: 'release' }),
      proposal(name, { query: 'release news' }),
      proposal(prefs.tool_id, {}),
      proposal('finish_goal', goal),
      proposal('finish_goal', {
        status: 'partial',
        outcomes: [
          { description: 'Release evidence', status: 'achieved', receipt_refs: [searchId] },
          { description: 'Timezone not read', status: 'not_done', receipt_refs: [] },
        ],
        clarification: null,
        answer: 'Release evidence found but timezone not read.',
      }),
    ],
    [search, prefs],
  );
  await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops);
  expect(fixture.reserved).toEqual([name, prefs.tool_id]);
  expect(fixture.finished).toEqual([goal]);
  expect(fixture.failed).toEqual([]);
});

test('rejects mismatched receipt identity, requested sources, and restored lineage', () => {
  const research = new RuntimeResearch();
  expect(() => research.restore(observation(laterSearchId, 'search', [candidate]))).toThrow(
    'invalid source identity',
  );
  expect(() => research.restore(observation(readId, 'read', [candidate]))).toThrow(
    'does not match its accepted search source',
  );
  research.restore(observation(searchId, 'search', [candidate, secondCandidate]));
  const read = observation(readId, 'read', [candidate, secondCandidate]);
  expect(() =>
    research.accept(readId, read.result, {
      sources: [secondCandidate.source_id, candidate.source_id],
    }),
  ).toThrow('does not match its accepted search source');
  expect(() =>
    research.restore(observation(readId, 'read', [{ ...candidate, snippet: 'Changed summary' }])),
  ).toThrow('does not match its accepted search source');
});

test('soft-guides revoked tools after an unconstrained skill load, but hard-stops after a narrowing skill load', async () => {
  const skillId = '00000000-0000-4000-8000-000000000099';
  const loadedOutcome: ToolResult = {
    status: 'ok',
    result: {
      kind: 'skill_loaded',
      skill: { id: skillId, revision: 1, name: 'helper', body: 'Follow the host rules.' },
    },
  };
  const partial: GoalResult = {
    status: 'blocked',
    outcomes: [{ description: 'Unavailable tool', status: 'blocked', receipt_refs: [] }],
    clarification: null,
    answer: 'list_tasks is no longer available.',
  };

  for (const allowedTools of [null, ['get_user_prefs']] as const) {
    const start = {
      ...startWith([prefs.tool_id, 'list_tasks']),
      tools: [
        ...startWith([prefs.tool_id, 'list_tasks']).tools,
        LOAD_SKILL_RESERVED_TOOL_DEFINITION,
      ],
    };
    const fixture = loopOps(
      [
        proposal('load_skill', { name: 'helper' }),
        proposal('list_tasks', {}),
        proposal('finish_goal', partial),
      ],
      [
        {
          invocation_id: searchId,
          tool_id: 'load_skill',
          result: loadedOutcome,
        },
      ],
    );
    fixture.ops.permitsTool = async (name) => name !== 'list_tasks';
    await executeRuntimeLoop(new RuntimeState(start), start, fixture.ops, {
      toolPolicyContext: {
        skillCatalog: [
          {
            id: skillId,
            revision: 1,
            name: 'helper',
            description: 'Helper skill',
            allowed_tools: allowedTools ? [...allowedTools] : null,
          },
        ],
      },
    });
    if (allowedTools === null) {
      expect(fixture.failed).toEqual([]);
      expect(fixture.finished).toEqual([partial]);
    } else {
      expect(fixture.failed).toMatchObject([{ outcome: 'failed', error: { code: 'TOOL_DENIED' } }]);
      expect(fixture.finished).toEqual([]);
    }
  }
});
