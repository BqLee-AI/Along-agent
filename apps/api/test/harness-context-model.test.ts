import { afterEach, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { createLocalFixtureModelTransport } from './helpers/local-fixture-model.js';
import { createContextPolicy } from '../src/features/conversations/public.js';
import { serializeSdkRequest, measureSdkContext } from '../src/features/model-providers/public.js';
import { HARNESS_MAX_FRAME_BYTES, type HarnessModelInput } from '../src/platform/harness-contracts';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

test('R2-A sends the independent completion cap rather than the cumulative balance to the provider', async () => {
  const captured = Promise.withResolvers<Record<string, unknown>>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    captured.resolve(body);
    if (body.stream !== true) {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 8 } }),
      );
      return;
    }
    res.setHeader('content-type', 'text/event-stream');
    res.end(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"total_tokens":8}}\n\ndata: [DONE]\n\n',
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const model = createLocalFixtureModelTransport({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: 'bounded',
  });
  const response = model(
    {
      type: 'model',
      messages: [{ role: 'user', content: 'hello' }],
      remaining_tokens: 64000,
      max_output_tokens: 37,
    },
    [],
    new AbortController().signal,
  );
  const collected = (async () => {
    const steps = [];
    for await (const step of response) steps.push(step);
    return steps;
  })();
  const body = await captured.promise;
  expect(body.max_tokens).toBe(37);
  expect(body.stream).toBe(true);
  expect((await collected).at(-1)).toMatchObject({
    type: 'complete',
    reply: { message: { content: 'ok' } },
  });
});

test('verified complete input enforces both window reserve and cumulative balance before a request', async () => {
  const policy = createContextPolicy({
    completionCap: 37,
    model: 'bounded',
    modelWindowTokens: 121,
    reserveTokens: 20,
    inputMeter: 'verified',
    meterRevision: 'complete-fixture/1',
  });
  const candidate: HarnessModelInput & { type: 'measure_context' } = {
    type: 'measure_context',
    messages: [{ role: 'user', content: 'hello' }],
    remaining_tokens: 1000,
    max_output_tokens: 37,
  };
  const meter = () => ({
    quality: 'verified' as const,
    input_tokens: 100,
    meter_revision: 'complete-fixture/1',
  });
  expect(await measureSdkContext(candidate, [], policy, meter)).toMatchObject({
    output_ceiling: 1,
    limit_reason: null,
  });
  expect(
    await measureSdkContext({ ...candidate, remaining_tokens: 100 }, [], policy, meter),
  ).toMatchObject({ output_ceiling: 0, limit_reason: 'budget' });
  expect(
    await measureSdkContext({ ...candidate, remaining_tokens: 101 }, [], policy, meter),
  ).toMatchObject({ output_ceiling: 1, limit_reason: null });
  expect(
    await measureSdkContext(candidate, [], { ...policy, model_window_tokens: 120 }, meter),
  ).toMatchObject({ output_ceiling: 0, limit_reason: 'context' });
  expect(
    await measureSdkContext(
      { ...candidate, remaining_tokens: 0 },
      [],
      { ...policy, model_window_tokens: 120 },
      meter,
    ),
  ).toMatchObject({ limit_reason: 'budget' });
});

test('missing current meter and missing provider usage remain unknown rather than inventing capacity', async () => {
  const policy = createContextPolicy({
    completionCap: 37,
    model: 'bounded',
    modelWindowTokens: 1,
    inputMeter: 'verified',
    meterRevision: 'temporarily-offline/1',
  });
  const candidate: HarnessModelInput & { type: 'measure_context' } = {
    type: 'measure_context',
    messages: [{ role: 'user', content: 'hello' }],
    remaining_tokens: null,
    max_output_tokens: 37,
  };
  expect(await measureSdkContext(candidate, [], policy)).toMatchObject({
    output_ceiling: 37,
    limit_reason: null,
    input_meter: { quality: 'unavailable', input_tokens: null, meter_revision: 'unavailable/1' },
  });
});

test('SDK preview serializes an accepted unanswered tool call without inventing a result', async () => {
  const candidate: HarnessModelInput & { type: 'measure_context' } = {
    type: 'measure_context',
    messages: [
      { role: 'user', content: 'read preferences' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'pending-call',
            type: 'function',
            function: { name: 'get_user_prefs', arguments: '{}' },
          },
        ],
      },
    ],
    remaining_tokens: 1000,
    max_output_tokens: 37,
  };
  const body = JSON.parse(await serializeSdkRequest('bounded', candidate, []));
  expect(body.messages.at(-1)).toMatchObject({
    role: 'assistant',
    tool_calls: [
      {
        id: 'pending-call',
        type: 'function',
        function: { name: 'get_user_prefs', arguments: '{}' },
      },
    ],
  });
  expect(body.messages.some((message: { role: string }) => message.role === 'tool')).toBe(false);
});

test('browser screenshots are images only for an image-enabled provider', async () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRhwAAAAASUVORK5CYII=';
  const candidate: HarnessModelInput & { type: 'measure_context' } = {
    type: 'measure_context',
    remaining_tokens: null,
    max_output_tokens: 37,
    messages: [
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'observe',
            type: 'function',
            function: { name: 'browser_use', arguments: '{"type":"observe","screenshot":true}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'observe',
        content: JSON.stringify({
          view: 'full',
          invocation_id: 'd4470ade-c10e-45f4-aaf5-2f6ec2b5f365',
          tool_id: 'browser_use',
          result: {
            status: 'ok',
            result: {
              kind: 'browser_use',
              result: {
                kind: 'snapshot',
                url: 'https://example.com/',
                title: 'Page',
                text: 'Visible',
                elements: [],
                screenshot: png,
              },
            },
          },
        }),
      },
    ],
  };
  const image = JSON.parse(await serializeSdkRequest('bounded', candidate, [], true));
  expect(image.messages.at(-1)).toMatchObject({
    role: 'user',
    content: [
      expect.anything(),
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
    ],
  });
  for (const body of [
    image.messages.at(-2),
    JSON.parse(await serializeSdkRequest('bounded', candidate, [])).messages.at(-1),
  ]) {
    expect(body).toMatchObject({ role: 'tool', tool_call_id: 'observe' });
    expect(body.content).toContain('Visible');
    expect(body.content).not.toContain(png);
  }
});

test('SDK preflight meters the exact body later sent without contacting the provider', async () => {
  let requests = 0;
  let sent = '';
  const server = createServer(async (req, res) => {
    requests++;
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    sent = Buffer.concat(parts).toString('utf8');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const policy = createContextPolicy({
    completionCap: 37,
    model: 'opaque/model',
    inputMeter: 'verified',
    meterRevision: 'capture/1',
  });
  const candidate: HarnessModelInput & { type: 'model' } = {
    type: 'model',
    messages: [
      { role: 'system', content: '系统' },
      { role: 'user', content: '你好😀' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'lookup', arguments: '{malformed' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content: '结果' },
    ],
    remaining_tokens: 1000,
    max_output_tokens: 37,
  };
  let measured = '';
  const measurement = await measureSdkContext(candidate, [], policy, (body) => {
    measured = body;
    return { quality: 'verified', input_tokens: 10, meter_revision: 'capture/1' };
  });
  expect(requests).toBe(0);
  const transport = createLocalFixtureModelTransport({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: 'opaque/model',
  });
  expect(
    (await Array.fromAsync(transport(candidate, [], new AbortController().signal))).at(-1),
  ).toMatchObject({ type: 'complete' });
  expect(requests).toBe(1);
  expect(sent).toBe(measured);
  expect(JSON.parse(sent).messages[2].tool_calls[0].function.arguments).toBe('{malformed');
  expect(measurement.http_bytes).toBe(Buffer.byteLength(sent, 'utf8'));
});

test('SDK context measurement enforces independent 1 MiB logical and HTTP byte caps and the 256-message limit', async () => {
  const policy = createContextPolicy({
    completionCap: 37,
    model: 'm',
    inputMeter: 'unavailable',
    meterRevision: 'unavailable/1',
  });
  const baseCandidate = (content: string): HarnessModelInput & { type: 'measure_context' } => ({
    type: 'measure_context',
    messages: [{ role: 'user', content }],
    remaining_tokens: null,
    max_output_tokens: 37,
  });

  // 1. Provider HTTP body boundary: exact 1 MiB passes, +1 byte and multi-byte UTF-8 fail.
  const emptyHttpBytes = Buffer.byteLength(
    await serializeSdkRequest('m', baseCandidate(''), []),
    'utf8',
  );
  const exactHttpAsciiLen = HARNESS_MAX_FRAME_BYTES - emptyHttpBytes;
  const httpAtLimit = await measureSdkContext(
    baseCandidate('a'.repeat(exactHttpAsciiLen)),
    [],
    policy,
  );
  expect(httpAtLimit.http_bytes).toBe(HARNESS_MAX_FRAME_BYTES);
  expect(httpAtLimit.wire_bytes).toBe(
    Buffer.byteLength(
      JSON.stringify({
        type: 'model',
        messages: [{ role: 'user', content: 'a'.repeat(exactHttpAsciiLen) }],
        remaining_tokens: null,
        max_output_tokens: 37,
      }),
      'utf8',
    ),
  );
  expect(httpAtLimit.wire_bytes).toBeLessThan(HARNESS_MAX_FRAME_BYTES);
  expect(httpAtLimit.limit_reason).toBeNull();

  const httpOverByOne = await measureSdkContext(
    baseCandidate('a'.repeat(exactHttpAsciiLen + 1)),
    [],
    policy,
  );
  expect(httpOverByOne.http_bytes).toBe(HARNESS_MAX_FRAME_BYTES + 1);
  expect(httpOverByOne.wire_bytes).toBeLessThanOrEqual(HARNESS_MAX_FRAME_BYTES);
  expect(httpOverByOne.limit_reason).toBe('context');

  // Multi-byte UTF-8: replacing 1 ASCII byte with a 4-byte emoji pushes UTF-8 bytes past 1 MiB.
  const httpUtf8Over = await measureSdkContext(
    baseCandidate('a'.repeat(exactHttpAsciiLen - 1) + '😀'),
    [],
    policy,
  );
  expect(httpUtf8Over.http_bytes).toBe(HARNESS_MAX_FRAME_BYTES + 3);
  expect(httpUtf8Over.limit_reason).toBe('context');

  // 2. Logical wire_bytes boundary independent of HTTP body: stripped browser screenshots keep
  // http_bytes small while pushing logical wire_bytes to exact 1 MiB / 1 MiB + 1 / UTF-8 over.
  const shot = 'iVBORw0KGgo' + 'A'.repeat(148_000);
  const screenshotMessages = Array.from({ length: 7 }, (_, i) => [
    {
      role: 'assistant' as const,
      content: '',
      tool_calls: [
        {
          id: `obs-${i}`,
          type: 'function' as const,
          function: { name: 'browser_use', arguments: '{"type":"observe","screenshot":true}' },
        },
      ],
    },
    {
      role: 'tool' as const,
      tool_call_id: `obs-${i}`,
      content: JSON.stringify({
        view: 'full',
        invocation_id: `00000000-0000-4000-8000-00000000000${i + 1}`,
        tool_id: 'browser_use',
        result: {
          status: 'ok',
          result: {
            kind: 'browser_use',
            result: {
              kind: 'snapshot',
              url: 'https://example.com/',
              title: 'T',
              text: 'x',
              elements: [],
              screenshot: shot,
            },
          },
        },
      }),
    },
  ]).flat();
  const wireCandidate = (tail: string): HarnessModelInput & { type: 'measure_context' } => ({
    type: 'measure_context',
    messages: [...screenshotMessages, { role: 'user', content: tail }],
    remaining_tokens: null,
    max_output_tokens: 37,
  });
  const emptyWireBytes = Buffer.byteLength(
    JSON.stringify({ ...wireCandidate(''), type: 'model' }),
    'utf8',
  );
  const exactWireAsciiLen = HARNESS_MAX_FRAME_BYTES - emptyWireBytes;
  expect(exactWireAsciiLen).toBeGreaterThan(100);
  const wireAtLimit = await measureSdkContext(
    wireCandidate('A'.repeat(exactWireAsciiLen)),
    [],
    policy,
  );
  expect(wireAtLimit.wire_bytes).toBe(HARNESS_MAX_FRAME_BYTES);
  expect(wireAtLimit.http_bytes).toBeLessThan(20_000);
  expect(wireAtLimit.limit_reason).toBeNull();

  const wireOverByOne = await measureSdkContext(
    wireCandidate('A'.repeat(exactWireAsciiLen + 1)),
    [],
    policy,
  );
  expect(wireOverByOne.wire_bytes).toBe(HARNESS_MAX_FRAME_BYTES + 1);
  expect(wireOverByOne.http_bytes).toBeLessThan(20_000);
  expect(wireOverByOne.limit_reason).toBe('context');

  const wireUtf8Over = await measureSdkContext(
    wireCandidate('A'.repeat(exactWireAsciiLen - 1) + '中'),
    [],
    policy,
  );
  expect(wireUtf8Over.wire_bytes).toBe(HARNESS_MAX_FRAME_BYTES + 2);
  expect(wireUtf8Over.http_bytes).toBeLessThan(20_000);
  expect(wireUtf8Over.limit_reason).toBe('context');

  // 3. 256 messages accepted; 257th rejected with limit_reason='context' without truncation.
  const exact256 = Array.from({ length: 256 }, () => ({ role: 'user' as const, content: 'ok' }));
  expect(
    (
      await measureSdkContext(
        {
          type: 'measure_context',
          messages: exact256,
          remaining_tokens: null,
          max_output_tokens: 37,
        },
        [],
        policy,
      )
    ).limit_reason,
  ).toBeNull();
  expect(
    (
      await measureSdkContext(
        {
          type: 'measure_context',
          messages: [...exact256, { role: 'user', content: '257' }],
          remaining_tokens: null,
          max_output_tokens: 37,
        },
        [],
        policy,
      )
    ).limit_reason,
  ).toBe('context');
});
