import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  HarnessRequestSchema,
  HarnessR3SnapshotSchema,
  LearnDocsSearchPayloadSchema,
  type HarnessRequest,
} from '@along/contracts';

const policy = {
  revision: 'r2a/1',
  completion_cap: 37,
  model_window_tokens: null,
  input_meter: 'unavailable',
  meter_revision: 'unavailable/1',
  reserve_tokens: 0,
  model_binding: { model: 'fixture', adapter_revision: 'openai-chat/v1' },
};
const intents = ['task_list_bounded', 'prefs_timezone_read', 'brief_cards_read'];
const routing = {
  revision: 'r2b/1',
  mode: 'shadow',
  bundle_sha256: 'a'.repeat(64),
  encoding_sha256: 'b'.repeat(64),
  candidate_intents: intents,
  direct_intents: [],
  competition: [...intents, 'other_query'],
  thresholds: Object.fromEntries(intents.map((x) => [x, { tau_intent: 0.8, tau_gap: 0.1 }])),
  deadline_ms: 1000,
  max_inflight: 2,
  guard_revision: 'guard/1',
  parser_revision: 'parser/1',
  handler_revision: 'handler/1',
  renderer_revision: 'renderer/1',
  scorer_revision: 'scorer/1',
};

async function run(
  start: Record<string, unknown>,
  handle: (request: HarnessRequest) => Record<string, unknown>,
  expectedExit = 0,
) {
  if (!process.env.HARNESS_BINARY) throw new Error('HARNESS_BINARY is required');
  const child = Bun.spawn([process.env.HARNESS_BINARY], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      LD_LIBRARY_PATH: process.env.HARNESS_LIBRARY_PATH ?? process.env.LD_LIBRARY_PATH,
    },
  });
  const protocol = start.protocol;
  child.stdin.write(JSON.stringify(start) + '\n');
  const requests: HarnessRequest[] = [];
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of child.stdout) {
    buffer += decoder.decode(bytes, { stream: true });
    while (buffer.includes('\n')) {
      const at = buffer.indexOf('\n');
      const request = HarnessRequestSchema.parse(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
      requests.push(request);
      const result = handle(request);
      child.stdin.write(
        JSON.stringify({ protocol, type: 'reply', reply_to: request.request_ref, ...result }) +
          '\n',
      );
    }
  }
  expect(await child.exited, await new Response(child.stderr).text()).toBe(expectedExit);
  child.stdin.end();
  return requests;
}
const base = {
  type: 'start',
  trusted_context: null,
  tools: [],
  budget: { max_iterations: 4, max_tokens: 1000 },
  context_policy: policy,
  routing_policy: { revision: 'r2b/1', mode: 'off' },
  eligible_phase: 'disabled',
  snapshot: null,
  observations: [],
  approval: null,
};

test('delegated Learn search restores accepted R3 receipts, continues after failure and rejects bad results', async () => {
  const inputId = randomUUID();
  const invocationId = randomUUID();
  const toolId = 'learn_docs_search';
  const userMessage =
    '请查微软官方文档：Azure Database for PostgreSQL 灵活服务器的备份可以保留多久？请给出处。';
  const query = 'Azure Database for PostgreSQL Flexible Server backup retention';
  const searchTerms = ' \tAzure 数据库，cafe\u0301';
  const trailingWhitespace = '\u00a0\n';
  const remainingCodePoints = 500 - [...searchTerms, ...trailingWhitespace].length;
  const boundaryQuery = searchTerms + '😀'.repeat(remainingCodePoints) + trailingWhitespace;
  const context = {
    manifest: { message_ids: [] },
    summary: null,
    messages: [],
    input: { type: 'user', message_id: inputId, content: userMessage },
  };
  const start = {
    ...base,
    protocol: 'harness/v8',
    r3_context: context,
    trusted_context: {
      version: 1,
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'request-bound',
      input_message_id: inputId,
      received_at_utc: '2026-11-23T10:20:30Z',
      request_anchor_utc: '2026-11-23T10:20:30Z',
      continuation: null,
      timezone: { timezone_id: 'UTC', source: 'preference', reference: inputId },
      time_capabilities: { elapsed_revision: null, wall_rules: null },
      workspaces: [],
    },
    tools: [
      {
        name: toolId,
        description: 'Search Microsoft Learn using public technical keywords.',
        parameters: {
          type: 'object',
          properties: {},
          required: [],
          additionalProperties: false,
        },
        risk: 'low',
      },
    ],
  };
  const item = {
    title: 'Backup and restore in Azure Database for PostgreSQL Flexible Server',
    url: 'https://learn.microsoft.com/en-us/azure/postgresql/flexible-server/concepts-backup-restore?a=b&c=d',
    content: 'The backup retention period can be configured from 7 to 35 days.',
  };
  const payload = LearnDocsSearchPayloadSchema.parse({
    kind: toolId,
    query,
    fetched_at: '2026-11-23T10:20:30.123Z',
    representation: 'search_excerpts',
    items: [item],
  });
  const result = { status: 'ok', result: payload };
  const observation = { view: 'full', invocation_id: invocationId, tool_id: toolId, result };
  const goal = {
    status: 'completed',
    outcomes: [
      {
        description: 'Answer with official backup retention guidance',
        status: 'achieved',
        receipt_refs: [invocationId],
      },
    ],
    clarification: null,
    answer: `备份保留期可配置为 7 至 35 天。来源：${item.url}`,
  };
  const measure = {
    value: {
      wire_bytes: 1,
      http_bytes: 1,
      input_meter: { quality: 'unavailable', input_tokens: null, meter_revision: 'fixture/1' },
      output_ceiling: 37,
      limit_reason: null,
    },
  };
  const toolCall = (name: string, args: unknown) => ({
    value: {
      type: 'complete',
      reply: {
        message: {
          content: null,
          tool_calls: [
            {
              id: 'provider-tool',
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        usage: { total_tokens: 5 },
      },
    },
  });
  async function search(receipt: unknown, expectedExit = 0) {
    let invoked = false;
    return run(
      start,
      (request) => {
        switch (request.type) {
          case 'pause_probe':
            return { value: { pending: invoked } };
          case 'measure_context':
            return measure;
          case 'model':
            expect(request.messages).toContainEqual({ role: 'user', content: userMessage });
            return toolCall(toolId, {});
          case 'reserve':
            expect(request.tool_id).toBe(toolId);
            expect(request.args).toEqual({});
            return { value: { invocation_id: invocationId } };
          case 'invoke':
            expect(request).toMatchObject({ tool_id: toolId, invocation_id: invocationId });
            expect(request.args).toEqual({});
            invoked = true;
            return {
              value: { status: 'ok', result: receipt, invocationId, replayed: false },
            };
          case 'pause_point':
            return { value: { paused: true } };
          default:
            throw new Error(`Unexpected Learn search request ${request.type}`);
        }
      },
      expectedExit,
    );
  }
  expect(await run({ ...start, trusted_context: null }, () => ({}), 2)).toEqual([]);
  const requests = await search(payload);
  const pause = requests.find((request) => request.type === 'pause_point');
  if (!pause || pause.context.version !== 4) throw new Error('Missing paused Learn observation');
  expect(pause.context.tool_refs).toEqual([invocationId]);
  expect(pause.context.native_state.units).toMatchObject([{ observation, projected: false }]);

  const resumed = await run(
    { ...start, snapshot: pause.context, observations: [observation] },
    (request) => {
      switch (request.type) {
        case 'pause_probe':
          return { value: { pending: false } };
        case 'measure_context':
          return measure;
        case 'model': {
          const tool = request.messages.find((message) => message.role === 'tool');
          if (!tool) throw new Error('Missing restored Learn receipt');
          expect(JSON.parse(tool.content)).toEqual(observation);
          return toolCall('finish_goal', goal);
        }
        case 'finish_goal':
          return { value: { accepted: true } };
        default:
          throw new Error(`Unexpected Learn restore request ${request.type}`);
      }
    },
  );
  expect(resumed.at(-1)).toMatchObject({ type: 'finish_goal', goal_result: goal });

  const failure = {
    status: 'failed',
    error: {
      code: 'REMOTE_MCP_SERVICE_FAILED',
      message: 'Microsoft Learn 查询未完成。',
    },
  };
  const failedObservation = { ...observation, result: failure };
  const blocked = {
    status: 'blocked',
    outcomes: [{ description: '查询微软官方资料', status: 'blocked', receipt_refs: [] }],
    clarification: null,
    answer: 'Microsoft Learn 暂时无法查询，未能核实官方出处。',
  };
  const failed = await run(start, (request) => {
    switch (request.type) {
      case 'pause_probe':
        return { value: { pending: false } };
      case 'measure_context':
        return measure;
      case 'model': {
        const tool = request.messages.find((message) => message.role === 'tool');
        if (!tool) return toolCall(toolId, {});
        expect(JSON.parse(tool.content)).toEqual(failedObservation);
        return toolCall('finish_goal', blocked);
      }
      case 'reserve':
        return { value: { invocation_id: invocationId } };
      case 'invoke':
        return {
          value: {
            outcome: { ...failure, invocationId, replayed: false },
            auxiliary_usage: { iterations: 2, tokens: 10 },
          },
        };
      case 'snapshot':
        if (request.context.version !== 4) throw new Error('Missing R3 checkpoint');
        expect(request.context.usage).toEqual({ iterations: 2, tokens: 10 });
        expect(
          request.context.native_state.units.map((unit) => unit.observation.invocation_id),
        ).toEqual(request.context.tool_refs);
        return { value: { checkpoint_ref: randomUUID() } };
      case 'finish_goal':
        return { value: { accepted: true } };
      default:
        throw new Error(`Unexpected failed Learn search request ${request.type}`);
    }
  });
  expect(failed.at(-1)).toMatchObject({ type: 'finish_goal', goal_result: blocked });

  const boundaryPayload = LearnDocsSearchPayloadSchema.parse({ ...payload, query: boundaryQuery });
  expect((await search(boundaryPayload)).at(-1)).toMatchObject({
    type: 'pause_point',
    context: {
      native_state: {
        units: [
          { observation: { result: { status: 'ok', result: boundaryPayload } }, projected: false },
        ],
      },
    },
  });

  const malformed = [
    { ...payload, query: '' },
    { ...payload, query: ' \t\n\u00a0\u3000\ufeff' },
    { ...payload, query: boundaryQuery + '😀' },
    { ...payload, query: 'x'.repeat(500) + '\n' },
    { ...payload, query: 'query\uD800' },
    { ...payload, query: '\uDC00query' },
    { ...payload, items: [{ ...item, url: 'https://@learn.microsoft.com/' }] },
    { ...payload, items: [{ ...item, content: '😀'.repeat(1025) }] },
    { ...payload, items: Array(10).fill({ ...item, content: '"'.repeat(4096) }) },
    { kind: 'effect_evidence', evidence_ref: 'otherwise-valid' },
  ];
  for (const invalid of malformed) {
    expect((await search(invalid, 2)).at(-1)).toMatchObject({ type: 'invoke' });
  }
}, 30_000);

test('contextual public web search sends the model query as its sole tool and preserves the outcome on v8 restore', async () => {
  const inputId = randomUUID();
  const topicId = randomUUID();
  const query = 'Firefox release notes October 2026';
  const search = 'browser_search_public_web';
  const ordinary = 'set_user_timezone';
  const context = {
    manifest: { message_ids: [topicId] },
    summary: null,
    messages: [
      { message_id: topicId, role: 'user', content: 'Find the current Firefox release notes.' },
    ],
    input: { type: 'user', message_id: inputId, content: 'How about last month?' },
  };
  const trusted = {
    version: 1,
    authorization_revision: 'delegation/1',
    execution_lifecycle: 'server-owned',
    input_message_id: inputId,
    received_at_utc: '2026-11-23T10:20:30Z',
    request_anchor_utc: '2026-11-23T10:20:30Z',
    continuation: null,
    timezone: null,
    time_capabilities: { elapsed_revision: null, wall_rules: null },
    workspaces: [],
  };
  const searchParameters = {
    type: 'object',
    properties: { query: { type: 'string', minLength: 1, maxLength: 128 } },
    required: ['query'],
    additionalProperties: false,
  };
  const tools = [search, ordinary].map((name) => ({
    name,
    description: 'Fixture',
    parameters: name === search ? searchParameters : {},
    risk: 'low',
  }));
  const start = {
    ...base,
    protocol: 'harness/v8',
    trusted_context: trusted,
    r3_context: context,
    tools,
    budget: { max_iterations: 6, max_tokens: 1000 },
  };
  const measure = {
    value: {
      wire_bytes: 1,
      http_bytes: 1,
      input_meter: { quality: 'unavailable', input_tokens: null, meter_revision: 'fixture/1' },
      output_ceiling: 37,
      limit_reason: null,
    },
  };
  const toolCall = (name: string, args: object = {}) => ({
    id: `call-${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  });
  const searchCall = toolCall(search, { query });
  const model = (...tool_calls: ReturnType<typeof toolCall>[]) => ({
    value: {
      type: 'complete',
      reply: { message: { content: null, tool_calls }, usage: { total_tokens: 5 } },
    },
  });
  const successfulSearch = { status: 'ok', result: { kind: search, items: [] } };
  for (const invalid of [
    { ...start, trusted_context: null },
    { ...start, tools: [...tools, { ...tools[0], name: 'browser_read_public_page' }] },
    {
      ...start,
      protocol: 'harness/v7',
      r3_context: undefined,
      messages: [{ message_id: inputId, role: 'user', content: context.input.content }],
    },
    {
      ...start,
      trusted_context: {
        ...trusted,
        continuation: {
          run_id: randomUUID(),
          invocation_id: null,
          original_input_message_id: randomUUID(),
          original_text: 'Earlier public query',
          goal_result: null,
          receipts: [{ invocation_id: randomUUID(), tool_id: search, result: successfulSearch }],
          source_result: null,
        },
      },
    },
  ]) {
    expect(await run(invalid, () => ({}), 2)).toEqual([]);
  }

  for (const [firstTool, result] of [
    [search, successfulSearch],
    [
      search,
      {
        status: 'failed',
        error: {
          code: 'WEB_SEARCH_UNAVAILABLE',
          message: 'The upstream search sources require verification.',
        },
      },
    ],
    [
      search,
      {
        status: 'failed',
        error: { code: 'WEB_SEARCH_UNAVAILABLE', message: 'The search service is unavailable.' },
      },
    ],
    [
      ordinary,
      {
        status: 'ok',
        result: {
          kind: 'timezone_setting',
          timezone_id: 'UTC',
          previous_timezone_id: null,
          alias_version: 'fixture',
        },
      },
    ],
  ] as const) {
    const invocationId = randomUUID();
    const observation = { view: 'full', invocation_id: invocationId, tool_id: firstTool, result };
    const ordinaryCall = toolCall(ordinary, { timezone_id: 'UTC' });
    const firstCall = firstTool === search ? searchCall : ordinaryCall;
    const expectedArgs = JSON.parse(firstCall.function.arguments);
    let invoked = false;
    let proposedStale = false;
    let probesAfterStale = 0;
    let firstRound = true;
    const initial = await run(start, (request) => {
      switch (request.type) {
        case 'pause_probe':
          // Let the stale reply reach the native guard before pausing at the next boundary.
          return { value: { pending: proposedStale && ++probesAfterStale === 2 } };
        case 'measure_context':
          return measure;
        case 'model':
          if (firstRound) {
            firstRound = false;
            const instruction = request.messages.find(
              (message) =>
                message.role === 'system' &&
                message.content.startsWith('Use browser_search_public_web'),
            );
            expect(instruction?.content).toContain('Pass exactly {"query":"..."}');
            expect(instruction?.content).toContain(
              'earlier conversation messages marked role=user',
            );
            expect(instruction?.content).toContain('received_at_utc');
            expect(instruction?.content).toContain('historical summaries');
            expect(instruction?.content).toContain('successful empty result');
            expect(instruction?.content).toContain('Do not ask the user to rephrase');
            expect(request.messages.some((message) => message.content.includes(topicId))).toBe(
              true,
            );
            expect(request.messages.at(-1)).toEqual({
              role: 'user',
              content: context.input.content,
            });
            return model(searchCall, ordinaryCall);
          }
          if (invoked) {
            proposedStale = true;
            return model(firstTool === search ? ordinaryCall : searchCall);
          }
          return model(firstCall);
        case 'reserve':
          expect(request).toMatchObject({
            tool_id: firstTool,
            call_key: 'harness/1',
            args: expectedArgs,
          });
          return { value: { invocation_id: invocationId } };
        case 'invoke':
          expect(request).toMatchObject({
            tool_id: firstTool,
            invocation_id: invocationId,
            args: expectedArgs,
          });
          invoked = true;
          return { value: { ...result, invocationId, replayed: false } };
        case 'pause_point':
          return { value: { paused: true } };
        default:
          throw new Error(`Unexpected initial request ${request.type}`);
      }
    });
    const pause = initial.at(-1);
    if (pause?.type !== 'pause_point' || pause.context.version !== 4) {
      throw new Error('Expected a v8 snapshot at the pause point');
    }
    expect(initial.filter((request) => request.type === 'reserve')).toHaveLength(1);
    expect(pause.context.tool_refs).toEqual([invocationId]);
    expect(pause.context.usage).toEqual({ iterations: 3, tokens: 15 });

    const stale = firstTool === search ? [ordinaryCall, searchCall] : [searchCall];
    const staleCount = stale.length;
    const goal = {
      status: result.status === 'ok' ? 'completed' : 'blocked',
      outcomes: [
        {
          description: 'Report the actual outcome',
          status: result.status === 'ok' ? 'achieved' : 'blocked',
          receipt_refs: result.status === 'ok' ? [invocationId] : [],
        },
      ],
      clarification: null,
      answer:
        result.status === 'failed'
          ? result.error.message
          : firstTool === search
            ? 'The search completed and returned no results.'
            : 'The timezone is set to UTC.',
    };
    const resumed = await run(
      { ...start, snapshot: pause.context, observations: [observation] },
      (request) => {
        switch (request.type) {
          case 'pause_probe':
            return { value: { pending: false } };
          case 'measure_context':
            return measure;
          case 'model': {
            const originatingCall = request.messages.find((message) => 'tool_calls' in message);
            expect(originatingCall).toMatchObject({ tool_calls: [firstCall] });
            const receipt = request.messages.find((message) => message.role === 'tool');
            expect(receipt && JSON.parse(receipt.content)).toEqual(observation);
            const proposed = stale.shift();
            return model(proposed ?? toolCall('finish_goal', goal));
          }
          case 'finish_goal':
            return { value: { accepted: true } };
          default:
            throw new Error(`Unexpected resumed request ${request.type}`);
        }
      },
    );
    expect(resumed.at(-1)).toMatchObject({
      type: 'finish_goal',
      goal_result: goal,
      usage: { iterations: 4 + staleCount, tokens: 20 + staleCount * 5 },
    });
  }
}, 30_000);

test('native research resumes with accepted source IDs and admits only one research action per turn', async () => {
  const inputId = randomUUID();
  const searchId = randomUUID();
  const readId = randomUUID();
  const research = 'browser_research_public_web';
  const ordinary = 'get_user_prefs';
  const query = 'Firefox October 2026 release notes';
  const start = {
    ...base,
    protocol: 'harness/v8',
    r3_context: {
      manifest: { message_ids: [] },
      messages: [],
      summary: null,
      input: {
        type: 'user',
        message_id: inputId,
        content: 'Verify the October 2026 Firefox release.',
      },
    },
    trusted_context: {
      version: 1,
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'server-owned',
      input_message_id: inputId,
      received_at_utc: '2026-11-23T10:20:30Z',
      request_anchor_utc: '2026-11-23T10:20:30Z',
      continuation: null,
      timezone: null,
      time_capabilities: { elapsed_revision: null, wall_rules: null },
      workspaces: [],
    },
    tools: [research, ordinary].map((name) => ({
      name,
      description: 'Fixture',
      parameters: {},
      risk: 'low',
    })),
    budget: { max_iterations: 10, max_tokens: 1000 },
  };
  const measure = {
    value: {
      wire_bytes: 1,
      http_bytes: 1,
      input_meter: { quality: 'unavailable', input_tokens: null, meter_revision: 'fixture/1' },
      output_ceiling: 37,
      limit_reason: null,
    },
  };
  type ResearchCall = {
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  };
  const call = (name: string, args: object): ResearchCall => ({
    id: `call-${name}`,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  });
  const model = (...tool_calls: ResearchCall[]) => ({
    value: {
      type: 'complete',
      reply: { message: { content: null, tool_calls }, usage: { total_tokens: 5 } },
    },
  });
  const source = {
    source_id: `${searchId}:1`,
    url: 'https://www.mozilla.org/firefox/releases/',
    title: 'Official release notes',
    snippet: 'Primary publication.',
    page: null,
  };
  const searchResult = {
    status: 'ok',
    result: { kind: research, provider: 'deepseek', action: 'search', items: [source] },
  };
  const observation = {
    view: 'full',
    invocation_id: searchId,
    tool_id: research,
    result: searchResult,
  };
  const ordinaryCall = call(ordinary, {});
  let round = 0;
  let searched = false;
  for (const candidate of [
    { ...start, trusted_context: null },
    {
      ...start,
      tools: [...start.tools, { ...start.tools[0]!, name: 'browser_search_public_web' }],
    },
    {
      ...start,
      trusted_context: {
        ...start.trusted_context,
        continuation: {
          run_id: randomUUID(),
          invocation_id: null,
          original_input_message_id: randomUUID(),
          original_text: 'Earlier query',
          goal_result: null,
          receipts: [{ invocation_id: searchId, tool_id: research, result: searchResult }],
          source_result: null,
        },
      },
    },
  ]) {
    expect(await run(candidate, () => ({}), 2)).toEqual([]);
  }
  const initial = await run(start, (request) => {
    switch (request.type) {
      case 'pause_probe':
        return { value: { pending: searched } };
      case 'measure_context':
        return measure;
      case 'model': {
        const search = call(research, { query });
        return ++round === 1 ? model(search, ordinaryCall) : model(search);
      }
      case 'reserve':
        expect(request).toMatchObject({
          tool_id: research,
          call_key: 'harness/1',
          args: { query },
        });
        return { value: { invocation_id: searchId } };
      case 'invoke':
        searched = true;
        return { value: { ...searchResult, invocationId: searchId, replayed: false } };
      case 'pause_point':
        return { value: { paused: true } };
      default:
        throw new Error(`Unexpected initial request ${request.type}`);
    }
  });
  expect(initial.filter((request) => request.type === 'invoke')).toHaveLength(1);
  const pause = initial.at(-1);
  if (pause?.type !== 'pause_point' || pause.context.version !== 4)
    throw new Error('Expected a v8 research snapshot at the pause point');
  const restored = { ...start, snapshot: pause.context, observations: [observation] };
  const foreign = `${randomUUID()}:1`;
  expect(
    await run(
      {
        ...restored,
        observations: [
          {
            ...observation,
            result: {
              ...searchResult,
              result: { ...searchResult.result, items: [{ ...source, source_id: foreign }] },
            },
          },
        ],
      },
      () => ({}),
      2,
    ),
  ).toEqual([]);
  const readResult = {
    status: 'ok',
    result: {
      kind: research,
      provider: 'deepseek',
      action: 'read',
      items: [
        {
          ...source,
          page: {
            url: source.url,
            title: source.title,
            text: 'Dated release evidence',
            truncated: false,
          },
        },
      ],
    },
  };
  const goal = {
    status: 'completed',
    outcomes: [{ description: 'Verify the release', status: 'achieved', receipt_refs: [readId] }],
    clarification: null,
    answer: `Dated release evidence: ${source.url}`,
  };
  const foreignCall = call(research, { sources: [foreign] });
  const duplicateCall = call(research, { sources: [source.source_id, source.source_id] });
  const readCall = call(research, { sources: [source.source_id] });
  const proposals = [foreignCall, duplicateCall, ordinaryCall, readCall, call('finish_goal', goal)];
  const resumed = await run(restored, (request) => {
    switch (request.type) {
      case 'pause_probe':
        return { value: { pending: false } };
      case 'measure_context':
        return measure;
      case 'model':
        expect(request.messages.some((message) => message.content.includes(source.source_id))).toBe(
          true,
        );
        return model(proposals.shift()!);
      case 'reserve':
        expect(request).toMatchObject({
          tool_id: research,
          call_key: 'harness/2',
          args: { sources: [source.source_id] },
        });
        return { value: { invocation_id: readId } };
      case 'invoke':
        return { value: { ...readResult, invocationId: readId, replayed: false } };
      case 'finish_goal':
        return { value: { accepted: true } };
      default:
        throw new Error(`Unexpected resumed request ${request.type}`);
    }
  });
  expect(resumed.filter((request) => request.type === 'invoke')).toHaveLength(1);
  expect(resumed.at(-1)).toMatchObject({
    type: 'finish_goal',
    goal_result: goal,
    usage: { iterations: 7, tokens: 35 },
  });
}, 30_000);

test('only v8 restores successful Docx bodies from saved units without bootstrap duplicates', async () => {
  const inputId = randomUUID();
  const context = {
    manifest: { message_ids: [] },
    summary: null,
    messages: [],
    input: { type: 'user', message_id: inputId, content: 'Use the retained receipts.' },
  };
  const trusted_context = {
    version: 1,
    authorization_revision: 'delegation/1',
    execution_lifecycle: 'request-bound',
    input_message_id: inputId,
    received_at_utc: '2026-11-02T12:00:00Z',
    request_anchor_utc: '2026-11-02T12:00:00Z',
    continuation: null,
    timezone: { timezone_id: 'America/New_York', source: 'preference', reference: inputId },
    time_capabilities: { elapsed_revision: null, wall_rules: null },
    workspaces: [],
  };
  const docx = Array.from({ length: 3 }, (_, i) => ({
    view: 'full',
    invocation_id: randomUUID(),
    tool_id: 'feishu_docx_read',
    result: {
      status: 'ok',
      result: {
        kind: 'feishu_docx_read',
        source: {
          type: 'feishu_docx',
          identity: 'bot',
          url: `https://fixture.feishu.cn/docx/${String(i).repeat(27)}`,
          title: `Fixture ${i}`,
        },
        revision: { before: 1, after: 1 },
        fetched_at: '2026-11-02T12:00:00.000Z',
        content_hash: 'a'.repeat(64),
        representation: 'plain_text',
        completeness: 'complete_plain_text',
        content: `DOCX_${i}_START${'&'.repeat(180_000)}DOCX_${i}_TAIL`,
      },
    },
  }));
  const other = {
    view: 'full',
    invocation_id: randomUUID(),
    tool_id: 'set_user_timezone',
    result: {
      status: 'ok',
      result: {
        kind: 'timezone_setting',
        timezone_id: 'UTC',
        previous_timezone_id: null,
        alias_version: 'fixture',
      },
    },
  };
  const full = [docx[0]!, other, ...docx.slice(1)];
  const state = {
    protected_messages: [{ role: 'user', content: context.input.content }],
    units: full.map((observation) => ({
      entries: [
        { role: 'user', content: 'Reconstruct Docx disclosure from the immutable result.' },
      ],
      observation,
      seen: true,
      projected: false,
    })),
    hard_denied: '',
    closing_goal: false,
    pending_model: null,
  };
  const snapshot = {
    version: 4,
    original_manifest: context.manifest,
    original_summary: null,
    context,
    tool_refs: full.map((observation) => observation.invocation_id),
    next_call_no: full.length + 1,
    usage: { iterations: 1, tokens: 5 },
    waiting: null,
    native_state: { ...state, history_index: 0 },
  };
  const start = {
    ...base,
    protocol: 'harness/v8',
    trusted_context,
    r3_context: context,
    tools: ['feishu_docx_read', 'set_user_timezone'].map((name) => ({
      name,
      description: 'Fixture',
      parameters: {},
      risk: 'low',
    })),
    snapshot,
    observations: [other],
  };
  expect(Buffer.byteLength(JSON.stringify(start))).toBeLessThan(1_048_576);
  expect(Buffer.byteLength(JSON.stringify({ ...start, observations: full }))).toBeGreaterThan(
    1_048_576,
  );
  const resumed = await run(start, (r) => {
    if (r.type === 'pause_probe') return { value: { pending: true } };
    if (r.type === 'pause_point') {
      expect(r.context).toMatchObject({
        tool_refs: snapshot.tool_refs,
        native_state: { units: state.units.map(({ observation }) => ({ observation })) },
      });
      return { value: { paused: true } };
    }
    throw new Error(`unexpected request ${r.type}`);
  });
  expect(resumed.map((r) => r.type)).toEqual(['pause_probe', 'pause_point']);
  const [preview] = await run({ ...start, mode: 'measure_only' }, () => ({
    value: { accepted: true },
  }));
  if (preview?.type !== 'context_preview') throw new Error('missing preview');
  for (let i = 0; i < docx.length; i++) {
    expect(JSON.stringify(preview.messages)).toContain(`DOCX_${i}_START`);
    expect(JSON.stringify(preview.messages)).not.toContain(`DOCX_${i}_TAIL`);
  }

  const missingBody = structuredClone(start);
  Object.assign(missingBody.snapshot.native_state.units[0]!.observation.result.result, {
    content: undefined,
  });
  for (const invalid of [missingBody, { ...start, observations: [] }])
    expect(await run(invalid, () => ({}), 2)).toEqual([]);

  const v7 = {
    ...base,
    protocol: 'harness/v7',
    trusted_context,
    messages: [{ message_id: inputId, role: 'user', content: context.input.content }],
    tools: start.tools,
    snapshot: {
      version: 3,
      message_refs: [inputId],
      tool_refs: [docx[0]!.invocation_id],
      next_call_no: 2,
      usage: snapshot.usage,
      waiting: null,
      native_state: { ...state, units: state.units.slice(0, 1) },
    },
    observations: docx.slice(0, 1),
  };
  expect(await run({ ...v7, observations: [] }, () => ({}), 2)).toEqual([]);
  const old = await run(v7, (r) => ({
    value: r.type === 'pause_probe' ? { pending: true } : { paused: true },
  }));
  expect(old.map((r) => r.type)).toEqual(['pause_probe', 'pause_point']);
}, 30_000);

test('v8 compact resume replaces only history and retains protected state and unknown usage', async () => {
  const id = randomUUID(),
    inputId = randomUUID();
  const context = {
    manifest: { message_ids: [id] },
    summary: null,
    messages: [{ message_id: id, role: 'user', content: 'old historical fact' }],
    input: { type: 'user', message_id: inputId, content: 'complete current input' },
  };
  const first = await run({ ...base, protocol: 'harness/v8', r3_context: context }, (r) => ({
    value: r.type === 'pause_probe' ? { pending: true } : { paused: true },
  }));
  const pause = first.find((r) => r.type === 'pause_point');
  if (!pause || pause.context.version !== 4) throw new Error('missing v4 pause');
  const snapshot = HarnessR3SnapshotSchema.parse(pause.context);
  snapshot.native_state.protected_messages.push({
    role: 'system',
    content: 'protected later feedback',
  });
  snapshot.usage = { iterations: 1, tokens: null };
  const next = {
    ...context,
    summary: { id: randomUUID(), revision: '1', text: 'new summary', message_ids: [id] },
    messages: [],
  };
  const pausedAgain = await run(
    { ...base, protocol: 'harness/v8', r3_context: next, snapshot },
    (r) => ({ value: r.type === 'pause_probe' ? { pending: true } : { paused: true } }),
  );
  const secondPause = pausedAgain.find((r) => r.type === 'pause_point');
  if (!secondPause || secondPause.context.version !== 4)
    throw new Error('missing repeated v4 pause');
  const secondSnapshot = HarnessR3SnapshotSchema.parse(secondPause.context);
  expect(secondSnapshot.context.summary?.text).toBe('new summary');
  const previewOnly = await run(
    {
      ...base,
      protocol: 'harness/v8',
      mode: 'measure_only',
      r3_context: next,
      snapshot: secondSnapshot,
    },
    (r) => {
      if (r.type !== 'context_preview') throw new Error(`unexpected dry-run request ${r.type}`);
      return { value: { accepted: true } };
    },
  );
  expect(previewOnly.map((r) => r.type)).toEqual(['context_preview']);
  const preview = previewOnly[0];
  if (!preview || preview.type !== 'context_preview') throw new Error('missing preview');
  expect(preview.pending_model).toBe(false);
  expect(preview.remaining_tokens).toBeNull();
  expect(JSON.stringify(preview.messages)).toContain('protected later feedback');
  expect(JSON.stringify(preview.messages)).toContain('new summary');
  const pendingSnapshot = HarnessR3SnapshotSchema.parse(secondSnapshot);
  pendingSnapshot.native_state.pending_model = { content: 'pending response', tool_calls: [] };
  pendingSnapshot.usage = { iterations: 1, tokens: 990 };
  const pendingPreview = await run(
    {
      ...base,
      protocol: 'harness/v8',
      mode: 'measure_only',
      r3_context: next,
      snapshot: pendingSnapshot,
    },
    () => ({ value: { accepted: true } }),
  );
  expect(pendingPreview[0]).toMatchObject({
    type: 'context_preview',
    pending_model: true,
    remaining_tokens: 10,
    max_output_tokens: 10,
  });
  if (pendingPreview[0]?.type !== 'context_preview') throw new Error('missing pending preview');
  expect(pendingPreview[0].messages.at(-1)).toEqual({
    role: 'assistant',
    content: 'pending response',
  });
  pendingSnapshot.native_state.pending_model = {
    content: null,
    tool_calls: [
      {
        id: 'pending-call',
        type: 'function',
        function: { name: 'get_user_prefs', arguments: '{}' },
      },
    ],
  };
  const toolPreview = await run(
    {
      ...base,
      protocol: 'harness/v8',
      mode: 'measure_only',
      r3_context: next,
      snapshot: pendingSnapshot,
    },
    () => ({ value: { accepted: true } }),
  );
  if (toolPreview[0]?.type !== 'context_preview') throw new Error('missing tool preview');
  expect(toolPreview[0].messages.at(-1)).toEqual({
    role: 'assistant',
    content: '',
    tool_calls: pendingSnapshot.native_state.pending_model.tool_calls,
  });
  const resumed = await run(
    { ...base, protocol: 'harness/v8', r3_context: next, snapshot: secondSnapshot },
    (r) => {
      if (r.type === 'pause_probe') return { value: { pending: false } };
      if (r.type === 'measure_context')
        return {
          value: {
            wire_bytes: 1,
            http_bytes: 1,
            input_meter: {
              quality: 'unavailable',
              input_tokens: null,
              meter_revision: 'fixture/1',
            },
            output_ceiling: 37,
            limit_reason: null,
          },
        };
      if (r.type === 'model')
        return {
          value: { type: 'failed', error: { code: 'FIXTURE', message: 'stop' }, usage: null },
        };
      return { value: { accepted: true } };
    },
  );
  const model = resumed.find((r) => r.type === 'model');
  if (!model || model.type !== 'model') throw new Error('missing model request');
  expect(preview.messages).toEqual(model.messages);
  expect(preview.remaining_tokens).toBe(model.remaining_tokens);
  expect(preview.max_output_tokens).toBe(model.max_output_tokens);
  const text = JSON.stringify(model.messages);
  expect(text).toContain('new summary');
  expect(text).not.toContain('old historical fact');
  expect(text).toContain('complete current input');
  expect(text).toContain('protected later feedback');
  expect(model.remaining_tokens).toBeNull();
  const finish = resumed.at(-1);
  expect(finish?.type === 'finish' ? finish.usage.tokens : 'missing').toBeNull();
}, 30000);

for (const protocol of ['harness/v7', 'harness/v8'])
  test(`${protocol} probes pause before routing on fresh runs`, async () => {
    const id = randomUUID();
    const input =
      protocol === 'harness/v7'
        ? { messages: [{ message_id: id, role: 'user', content: 'route' }] }
        : {
            r3_context: {
              manifest: { message_ids: [] },
              summary: null,
              messages: [],
              input: { type: 'user', message_id: id, content: 'route' },
            },
          };
    const requests = await run(
      { ...base, ...input, protocol, routing_policy: routing, eligible_phase: 'fresh_first_step' },
      (r) => {
        if (r.type === 'pause_probe') return { value: { pending: false } };
        if (r.type === 'route_probe')
          return { error: { code: 'FIXTURE', message: 'stop at routing' } };
        return { value: { accepted: true } };
      },
    );
    expect(requests.map((r) => r.type)).toEqual(['pause_probe', 'route_probe', 'finish']);
  }, 30000);

for (const protocol of ['harness/v7', 'harness/v8'])
  test(`${protocol} completes a direct route when pause arrives inside its bounded unit`, async () => {
    const inputId = randomUUID(),
      factsId = randomUUID(),
      decisionId = randomUUID(),
      invocationId = randomUUID();
    const input =
      protocol === 'harness/v7'
        ? { messages: [{ message_id: inputId, role: 'user', content: 'route' }] }
        : {
            r3_context: {
              manifest: { message_ids: [] },
              summary: null,
              messages: [],
              input: { type: 'user', message_id: inputId, content: 'route' },
            },
          };
    let pausePending = false;
    const requests = await run(
      {
        ...base,
        ...input,
        protocol,
        routing_policy: { ...routing, mode: 'enforce', direct_intents: intents },
        eligible_phase: 'fresh_first_step',
        tools: [{ name: 'get_user_prefs', description: 'read', parameters: {}, risk: 'low' }],
      },
      (r) => {
        if (r.type === 'pause_probe') return { value: { pending: pausePending } };
        if (r.type === 'route_probe') {
          return {
            value: {
              facts_ref: factsId,
              input_sha256: 'c'.repeat(64),
              bundle_sha256: 'a'.repeat(64),
              eligible: true,
              reason: null,
              rule_intent: 'prefs_timezone_read',
              candidates: [
                { intent: 'prefs_timezone_read', tool_id: 'get_user_prefs', args: {}, sources: [] },
              ],
            },
          };
        }
        if (r.type === 'route_decide') {
          pausePending = true;
          return {
            value: {
              decision_ref: decisionId,
              decision: 'direct',
              intent: 'prefs_timezone_read',
              tool_id: 'get_user_prefs',
              args: {},
            },
          };
        }
        if (r.type === 'reserve') return { value: { invocation_id: invocationId } };
        if (r.type === 'invoke')
          return {
            value: {
              status: 'ok',
              invocationId,
              replayed: false,
              result: {
                kind: 'prefs',
                timezone_id: null,
                alias_version: 'fixture',
                quiet_hours: null,
                locale: null,
              },
            },
          };
        if (r.type === 'snapshot') return { value: { checkpoint_ref: randomUUID() } };
        if (r.type === 'render_route_result') return { value: { rendered: true } };
        return { value: { accepted: true } };
      },
    );
    expect(requests.map((r) => r.type)).toEqual([
      'pause_probe',
      'route_probe',
      'route_decide',
      'reserve',
      'invoke',
      'snapshot',
      'render_route_result',
      'finish',
    ]);
    const finish = requests.at(-1);
    expect(finish?.type === 'finish' ? finish.outcome : null).toBe('done');
  }, 30000);

for (const protocol of ['harness/v7', 'harness/v8'])
  test(`${protocol} pauses before an unaccepted direct decision and safely resumes without it`, async () => {
    const inputId = randomUUID(),
      factsId = randomUUID();
    const input =
      protocol === 'harness/v7'
        ? { messages: [{ message_id: inputId, role: 'user', content: 'route' }] }
        : {
            r3_context: {
              manifest: { message_ids: [] },
              summary: null,
              messages: [],
              input: { type: 'user', message_id: inputId, content: 'route' },
            },
          };
    const start = {
      ...base,
      ...input,
      protocol,
      routing_policy: { ...routing, mode: 'enforce', direct_intents: intents },
      eligible_phase: 'fresh_first_step',
      tools: [{ name: 'get_user_prefs', description: 'read', parameters: {}, risk: 'low' }],
    };
    let pending = false;
    const first = await run(start, (r) => {
      if (r.type === 'pause_probe') return { value: { pending } };
      if (r.type === 'pause_point') return { value: { paused: true } };
      if (r.type === 'route_probe')
        return {
          value: {
            facts_ref: factsId,
            input_sha256: 'c'.repeat(64),
            bundle_sha256: 'a'.repeat(64),
            eligible: true,
            reason: null,
            rule_intent: 'prefs_timezone_read',
            candidates: [
              { intent: 'prefs_timezone_read', tool_id: 'get_user_prefs', args: {}, sources: [] },
            ],
          },
        };
      if (r.type === 'route_decide') {
        pending = true;
        return { value: { pause_requested: true } };
      }
      throw new Error(`unexpected pre-pause request ${r.type}`);
    });
    expect(first.map((r) => r.type)).toEqual([
      'pause_probe',
      'route_probe',
      'route_decide',
      'pause_probe',
      'pause_point',
    ]);
    const point = first.find((r) => r.type === 'pause_point');
    if (!point) throw new Error('missing pause');
    expect(point.context.tool_refs).toEqual([]);
    expect(point.context.usage).toEqual({ iterations: 0, tokens: 0 });
    const resumed = await run(
      { ...start, eligible_phase: 'disabled', snapshot: point.context },
      (r) => {
        if (r.type === 'pause_probe') return { value: { pending: false } };
        if (r.type === 'measure_context')
          return {
            value: {
              wire_bytes: 1,
              http_bytes: 1,
              input_meter: {
                quality: 'unavailable',
                input_tokens: null,
                meter_revision: 'fixture/1',
              },
              output_ceiling: 37,
              limit_reason: null,
            },
          };
        if (r.type === 'model')
          return {
            value: {
              type: 'failed',
              error: { code: 'FIXTURE', message: 'stop' },
              usage: { total_tokens: 3 },
            },
          };
        if (r.type === 'finish') return { value: { accepted: true } };
        throw new Error(`unexpected post-pause request ${r.type}`);
      },
    );
    expect(
      resumed.some((r) => ['route_decide', 'route_probe', 'reserve', 'invoke'].includes(r.type)),
    ).toBe(false);
    expect(resumed.find((r) => r.type === 'finish')?.usage).toEqual({ iterations: 1, tokens: 3 });
  }, 30000);

for (const protocol of ['harness/v7', 'harness/v8'])
  test(`${protocol} pauses after route fallback before model work`, async () => {
    const id = randomUUID(),
      factsId = randomUUID();
    const input =
      protocol === 'harness/v7'
        ? { messages: [{ message_id: id, role: 'user', content: 'route' }] }
        : {
            r3_context: {
              manifest: { message_ids: [] },
              summary: null,
              messages: [],
              input: { type: 'user', message_id: id, content: 'route' },
            },
          };
    let pending = false;
    const requests = await run(
      { ...base, ...input, protocol, routing_policy: routing, eligible_phase: 'fresh_first_step' },
      (r) => {
        if (r.type === 'pause_probe') return { value: { pending } };
        if (r.type === 'route_probe') {
          pending = true;
          return {
            value: {
              facts_ref: factsId,
              input_sha256: 'c'.repeat(64),
              bundle_sha256: 'a'.repeat(64),
              eligible: false,
              reason: 'CONTEXT_UNKNOWN',
              rule_intent: null,
              candidates: [],
            },
          };
        }
        if (r.type === 'route_decide')
          return {
            value: {
              decision_ref: randomUUID(),
              decision: 'fallback',
              intent: null,
              tool_id: null,
              args: null,
            },
          };
        if (r.type === 'pause_point') return { value: { paused: true } };
        throw new Error(`unexpected ${r.type}`);
      },
    );
    expect(requests.map((r) => r.type)).toEqual([
      'pause_probe',
      'route_probe',
      'route_decide',
      'pause_probe',
      'pause_point',
    ]);
  }, 30000);

test('compact control pauses without inventing a user message or executing business work, then terminates after published resume', async () => {
  const id = randomUUID();
  const context = {
    manifest: { message_ids: [id] },
    summary: null,
    messages: [{ message_id: id, role: 'user', content: 'historical fact' }],
    input: { type: 'compact_control' },
  };
  const initial = await run({ ...base, protocol: 'harness/v8', r3_context: context }, (r) => {
    if (r.type === 'pause_probe') return { value: { pending: true } };
    if (r.type === 'pause_point') return { value: { paused: true } };
    throw new Error(`unexpected control request ${r.type}`);
  });
  expect(initial.map((r) => r.type)).toEqual(['pause_probe', 'pause_point']);
  const point = initial.find((r) => r.type === 'pause_point');
  if (!point || point.context.version !== 4) throw new Error('missing control snapshot');
  const snapshot = HarnessR3SnapshotSchema.parse(point.context);
  expect(snapshot.context.input).toEqual({ type: 'compact_control' });
  snapshot.usage = { iterations: 1, tokens: 19 };
  const compacted = {
    ...context,
    summary: { id: randomUUID(), revision: '1', text: 'published summary', message_ids: [id] },
    messages: [],
  };
  const preview = await run(
    { ...base, protocol: 'harness/v8', mode: 'measure_only', r3_context: compacted, snapshot },
    (r) => {
      if (r.type !== 'context_preview')
        throw new Error(`unexpected control preview request ${r.type}`);
      return { value: { accepted: true } };
    },
  );
  expect(preview.map((r) => r.type)).toEqual(['context_preview']);
  expect(preview[0]).toMatchObject({ pending_model: false, remaining_tokens: 981 });
  const resumed = await run(
    { ...base, protocol: 'harness/v8', r3_context: compacted, snapshot },
    (r) => {
      if (r.type !== 'finish') throw new Error(`unexpected resumed control request ${r.type}`);
      return { value: { accepted: true } };
    },
  );
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({
    type: 'finish',
    outcome: 'done',
    usage: { iterations: 1, tokens: 19 },
  });
}, 30000);

test('compact control fails if no safe-point pause was accepted', async () => {
  const context = {
    manifest: { message_ids: [] },
    summary: null,
    messages: [],
    input: { type: 'compact_control' },
  };
  const requests = await run({ ...base, protocol: 'harness/v8', r3_context: context }, (r) => {
    if (r.type === 'pause_probe') return { value: { pending: false } };
    if (r.type === 'finish') return { value: { accepted: true } };
    throw new Error(`unexpected control request ${r.type}`);
  });
  expect(requests.map((r) => r.type)).toEqual(['pause_probe', 'finish']);
  expect(requests[1]).toMatchObject({
    outcome: 'failed',
    error: { code: 'COMPACT_PAUSE_UNAVAILABLE' },
  });
}, 30000);

for (const pendingAfterMeasure of [false, true])
  test(`v8 ${pendingAfterMeasure ? 'pauses' : 'continues'} at the post-measure safe point`, async () => {
    const context = {
      manifest: { message_ids: [] },
      summary: null,
      messages: [],
      input: { type: 'user', message_id: randomUUID(), content: 'complete input' },
    };
    let measured = false;
    const requests = await run({ ...base, protocol: 'harness/v8', r3_context: context }, (r) => {
      if (r.type === 'pause_probe')
        return {
          value: { pending: measured && pendingAfterMeasure },
        };
      if (r.type === 'pause_point') return { value: { paused: true } };
      if (r.type === 'measure_context') {
        measured = true;
        return {
          value: {
            wire_bytes: 1,
            http_bytes: 1,
            input_meter: {
              quality: 'unavailable',
              input_tokens: null,
              meter_revision: 'fixture/1',
            },
            output_ceiling: 10,
            limit_reason: null,
          },
        };
      }
      if (r.type === 'model')
        return {
          value: {
            type: 'failed',
            error: { code: 'FIXTURE', message: 'stop' },
            usage: { total_tokens: 7 },
          },
        };
      if (r.type === 'finish') return { value: { accepted: true } };
      throw new Error(`unexpected post-measure request ${r.type}`);
    });
    const types = requests.map((r) => r.type);
    expect(types).toEqual(
      pendingAfterMeasure
        ? [
            'pause_probe',
            'pause_probe',
            'measure_context',
            'measure_context',
            'pause_probe',
            'pause_point',
          ]
        : [
            'pause_probe',
            'pause_probe',
            'measure_context',
            'measure_context',
            'pause_probe',
            'model',
            'finish',
          ],
    );
    const probes = requests.filter((r) => r.type === 'pause_probe');
    expect(probes.every((r) => r.auto_compact === undefined)).toBe(true);
    if (pendingAfterMeasure) {
      const point = requests.find((r) => r.type === 'pause_point');
      expect(point?.context).toMatchObject({ version: 4, usage: { iterations: 0, tokens: 0 } });
    } else {
      const finish = requests.find((r) => r.type === 'finish');
      expect(finish?.usage).toEqual({ iterations: 1, tokens: 7 });
    }
  }, 30000);

test('v8 passes bounded recalled source observations to the model as untrusted data', async () => {
  const [inputId, recallId, memoryId, sourceId, conversationId, invocationId] = Array.from(
    { length: 6 },
    () => randomUUID(),
  );
  const args = {
    recall_invocation_id: recallId,
    memory_id: memoryId,
    message_id: sourceId,
    offset: 0,
    limit: 4096,
  };
  const context = {
    manifest: { message_ids: [] },
    summary: null,
    messages: [],
    input: { type: 'user', message_id: inputId, content: 'verify a historical fact' },
  };
  let modelCount = 0;
  const requests = await run(
    {
      ...base,
      protocol: 'harness/v8',
      r3_context: context,
      tools: [
        { name: 'read_memory_source', description: 'read source', parameters: {}, risk: 'low' },
      ],
    },
    (r) => {
      if (r.type === 'pause_probe') return { value: { pending: false } };
      if (r.type === 'measure_context')
        return {
          value: {
            wire_bytes: 1,
            http_bytes: 1,
            input_meter: {
              quality: 'unavailable',
              input_tokens: null,
              meter_revision: 'fixture/1',
            },
            output_ceiling: 37,
            limit_reason: null,
          },
        };
      if (r.type === 'model') {
        modelCount++;
        if (modelCount === 1)
          return {
            value: {
              type: 'complete',
              reply: {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'source-call',
                      type: 'function',
                      function: { name: 'read_memory_source', arguments: JSON.stringify(args) },
                    },
                  ],
                },
                usage: { total_tokens: 1 },
              },
            },
          };
        return {
          value: { type: 'failed', error: { code: 'FIXTURE', message: 'stop' }, usage: null },
        };
      }
      if (r.type === 'reserve') return { value: { invocation_id: invocationId } };
      if (r.type === 'invoke')
        return {
          value: {
            status: 'ok',
            invocationId,
            replayed: false,
            result: {
              kind: 'memory_source',
              ...args,
              conversation_id: conversationId,
              role: 'user',
              content: 'A😀',
              end: 2,
              total: 2,
              has_more: false,
              limit: undefined,
            },
          },
        };
      if (r.type === 'finish') return { value: { accepted: true } };
      throw new Error(`unexpected source request ${r.type}`);
    },
  );
  const models = requests.filter((r) => r.type === 'model');
  expect(models).toHaveLength(2);
  const source = models[1].messages.find((message) => message.role === 'tool');
  expect(source).toMatchObject({
    tool_call_id: 'source-call',
    content: expect.stringContaining('A😀'),
  });
  expect(
    models[1].messages.some(
      (message) => message.role === 'system' && message.content.includes('A😀'),
    ),
  ).toBe(false);
}, 30000);

for (const protocol of ['harness/v7', 'harness/v8'] as const) {
  for (const deferred of ['model', 'reserve'] as const) {
    test(`${protocol} resumes a deferred ${deferred} without replaying accepted tools or resetting usage`, async () => {
      const inputId = randomUUID();
      const firstId = randomUUID();
      const secondId = randomUUID();
      const input =
        protocol === 'harness/v7'
          ? { messages: [{ message_id: inputId, role: 'user', content: 'read preferences twice' }] }
          : {
              r3_context: {
                manifest: { message_ids: [] },
                summary: null,
                messages: [],
                input: { type: 'user', message_id: inputId, content: 'read preferences twice' },
              },
            };
      const start = {
        ...base,
        ...input,
        protocol,
        tools: [{ name: 'get_user_prefs', description: 'read', parameters: {}, risk: 'low' }],
      };
      const measurement = {
        wire_bytes: 1,
        http_bytes: 1,
        input_meter: { quality: 'unavailable', input_tokens: null, meter_revision: 'fixture/1' },
        output_ceiling: 37,
        limit_reason: null,
      };
      const modelTool = (callId: string, tokens: number) => ({
        type: 'complete',
        reply: {
          message: {
            content: null,
            tool_calls: [
              {
                id: callId,
                type: 'function',
                function: { name: 'get_user_prefs', arguments: '{}' },
              },
            ],
          },
          usage: { total_tokens: tokens },
        },
      });
      const toolResult = (invocationId: string) => ({
        status: 'ok',
        invocationId,
        replayed: false,
        result: {
          kind: 'prefs',
          timezone_id: null,
          alias_version: 'fixture',
          quiet_hours: null,
          locale: null,
        },
      });
      let pending = false;
      let models = 0;
      const before = await run(start, (r) => {
        if (r.type === 'pause_probe') return { value: { pending } };
        if (r.type === 'pause_point') return { value: { paused: true } };
        if (r.type === 'measure_context') return { value: measurement };
        if (r.type === 'model') {
          models++;
          if (models === 1) return { value: modelTool('first-call', 5) };
          if (deferred === 'model') {
            pending = true;
            return { value: { type: 'pause_requested' } };
          }
          return { value: modelTool('second-call', 7) };
        }
        if (r.type === 'reserve') {
          if (r.call_key === 'harness/1') return { value: { invocation_id: firstId } };
          if (deferred !== 'reserve') throw new Error('unexpected second reservation');
          pending = true;
          return { value: { pause_requested: true } };
        }
        if (r.type === 'invoke') {
          expect(r.invocation_id).toBe(firstId);
          return { value: toolResult(firstId) };
        }
        throw new Error(`unexpected pre-pause request ${r.type}`);
      });
      const pause = before.find((r) => r.type === 'pause_point');
      if (!pause) throw new Error('missing deferred safe point');
      const snapshot = pause.context;
      expect(snapshot.tool_refs).toEqual([firstId]);
      expect(snapshot.next_call_no).toBe(2);
      expect(snapshot.usage).toEqual(
        deferred === 'model' ? { iterations: 1, tokens: 5 } : { iterations: 2, tokens: 12 },
      );
      expect(snapshot.native_state.pending_model).toEqual(
        deferred === 'model' ? null : modelTool('second-call', 7).reply.message,
      );
      expect(before.filter((r) => r.type === 'invoke')).toHaveLength(1);

      let resumedModels = 0;
      const after = await run(
        {
          ...start,
          snapshot,
          observations: snapshot.native_state.units.map((unit) => unit.observation),
        },
        (r) => {
          if (r.type === 'pause_probe') return { value: { pending: false } };
          if (r.type === 'measure_context') return { value: measurement };
          if (r.type === 'model') {
            resumedModels++;
            if (deferred === 'model' && resumedModels === 1)
              return { value: modelTool('second-call', 7) };
            return {
              value: {
                type: 'failed',
                error: { code: 'FIXTURE', message: 'stop' },
                usage: { total_tokens: 3 },
              },
            };
          }
          if (r.type === 'reserve') {
            expect(r.call_key).toBe('harness/2');
            return { value: { invocation_id: secondId } };
          }
          if (r.type === 'invoke') {
            expect(r.invocation_id).toBe(secondId);
            return { value: toolResult(secondId) };
          }
          if (r.type === 'finish') return { value: { accepted: true } };
          throw new Error(`unexpected post-pause request ${r.type}`);
        },
      );
      expect(after.filter((r) => r.type === 'reserve')).toHaveLength(1);
      expect(after.filter((r) => r.type === 'invoke')).toHaveLength(1);
      expect(after.filter((r) => r.type === 'model')).toHaveLength(deferred === 'model' ? 2 : 1);
      const finish = after.find((r) => r.type === 'finish');
      expect(finish?.usage).toEqual({ iterations: 3, tokens: 15 });
    }, 30000);
  }
}

for (const protocol of ['harness/v7', 'harness/v8'] as const) {
  test(`${protocol} accepts 1..128 distinct memory source references and rejects invalid sources`, async () => {
    const inputId = randomUUID();
    const input =
      protocol === 'harness/v7'
        ? { messages: [{ message_id: inputId, role: 'user', content: 'recall' }] }
        : {
            r3_context: {
              manifest: { message_ids: [] },
              summary: null,
              messages: [],
              input: { type: 'user', message_id: inputId, content: 'recall' },
            },
          };
    const ids = Array.from({ length: 129 }, () => randomUUID());
    const cases: Array<{
      ids: string[];
      accepted: boolean;
      content?: string;
      match?: string;
      count?: number;
    }> = [
      { ids: ids.slice(0, 1), accepted: true },
      { ids: ids.slice(0, 65), accepted: true },
      { ids: ids.slice(0, 128), accepted: true },
      { ids, accepted: false },
      { ids: [], accepted: false },
      { ids: [ids[0], ids[0]], accepted: false },
      { ids: ['not-a-uuid'], accepted: false },
      { ids: ids.slice(0, 1), content: 'x'.repeat(12000), accepted: true },
      { ids: ids.slice(0, 1), content: 'x'.repeat(12001), accepted: false },
      { ids: ids.slice(0, 1), count: 50, accepted: true },
      { ids: ids.slice(0, 1), count: 51, accepted: false },
      { ids: ids.slice(0, 1), match: 'semantic', accepted: protocol === 'harness/v8' },
    ];
    for (const example of cases) {
      let models = 0;
      const requests = await run(
        {
          ...base,
          ...input,
          protocol,
          tools: [{ name: 'recall_memories', description: 'recall', parameters: {}, risk: 'low' }],
        },
        (r) => {
          if (r.type === 'pause_probe') return { value: { pending: false } };
          if (r.type === 'measure_context')
            return {
              value: {
                wire_bytes: 1,
                http_bytes: 1,
                input_meter: {
                  quality: 'unavailable',
                  input_tokens: null,
                  meter_revision: 'fixture/1',
                },
                output_ceiling: 37,
                limit_reason: null,
              },
            };
          if (r.type === 'model') {
            models++;
            if (models > 1)
              return {
                value: { type: 'failed', error: { code: 'FIXTURE', message: 'stop' }, usage: null },
              };
            return {
              value: {
                type: 'complete',
                reply: {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'recall',
                        type: 'function',
                        function: { name: 'recall_memories', arguments: '{}' },
                      },
                    ],
                  },
                  usage: { total_tokens: 1 },
                },
              },
            };
          }
          if (r.type === 'reserve') return { value: { invocation_id: randomUUID() } };
          if (r.type === 'invoke')
            return {
              value: {
                status: 'ok',
                invocationId: r.invocation_id,
                replayed: false,
                result: {
                  kind: 'memory_recall',
                  completeness: 'complete',
                  items: Array.from({ length: example.count ?? 1 }, () => ({
                    memory_id: randomUUID(),
                    content: example.content ?? 'remembered fact',
                    conversation_id: randomUUID(),
                    message_ids: example.ids,
                    created_at: '2026-11-01T00:00:00Z',
                    updated_at: '2026-11-01T00:00:00Z',
                    ...(example.match ? { match: example.match } : {}),
                  })),
                },
              },
            };
          if (r.type === 'finish') return { value: { accepted: true } };
          throw new Error(`unexpected request ${r.type}`);
        },
        example.accepted ? 0 : 2,
      );
      const observed = requests.filter((r) => r.type === 'model');
      expect(observed).toHaveLength(example.accepted ? 2 : 1);
      if (example.accepted) {
        expect(JSON.stringify(observed[1].messages)).toContain(example.ids[example.ids.length - 1]);
      }
    }
  }, 30000);
}

test('v6 snapshot message references retain their 64-entry boundary', async () => {
  const ids = Array.from({ length: 65 }, () => randomUUID());
  const messages = ids
    .slice(0, 64)
    .map((message_id) => ({ message_id, role: 'user', content: 'history' }));
  for (const count of [64, 65]) {
    const requests = await run(
      {
        ...base,
        protocol: 'harness/v6',
        messages,
        snapshot: {
          version: 2,
          message_refs: ids.slice(0, count),
          tool_refs: [],
          next_call_no: 1,
          usage: { iterations: 4, tokens: 0 },
          waiting: null,
        },
      },
      (r) => {
        if (r.type === 'finish') return { value: { accepted: true } };
        throw new Error(`unexpected request ${r.type}`);
      },
      count === 64 ? 0 : 2,
    );
    expect(requests.some((r) => r.type === 'finish')).toBe(count === 64);
  }
}, 30000);
