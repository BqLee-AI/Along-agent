import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createServer, type Server, type RequestListener, type ServerResponse } from 'node:http';
import { type HarnessTool } from '../src/platform/harness-contracts';
import { allowsParallelReads } from '../src/agent/tools/parallel-reads.js';
import { createContextPolicy } from '../src/features/conversations/public.js';
import { closeHarnessServer } from './helpers/harness-consumer.js';
import { createLocalFixtureModelTransport } from './helpers/local-fixture-model.js';
import { loadHarnessServices } from '../src/bootstrap/harness-services.js';
import {
  createConfiguredSdkStep,
  measureSdkContext,
  serializeSdkRequest,
  type SdkStepNetwork,
} from '../src/features/model-providers/public.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeHarnessServer));
});

async function provider(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing provider port');
  return `http://127.0.0.1:${address.port}/v1`;
}

function request(baseUrl: string, signal = new AbortController().signal, network?: SdkStepNetwork) {
  const config = { baseUrl, model: 'contract-model' };
  const model = network
    ? createConfiguredSdkStep(config, network)
    : createLocalFixtureModelTransport(config);
  return model(
    {
      type: 'model',
      messages: [{ role: 'user', content: 'hello' }],
      remaining_tokens: 8000,
      max_output_tokens: 512,
    },
    [],
    signal,
  );
}

function chunk(delta: unknown, finish_reason: string | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
}

function complete(res: ServerResponse, reason = 'stop'): void {
  res.write(chunk({}, reason));
  res.write(`data: ${JSON.stringify({ choices: [], usage: { total_tokens: 7 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

describe('harness incremental model HTTP transport', () => {
  test.each([
    [['finish_goal', 'workspace_replace', 'read_run_observation'], false],
    [['finish_goal', 'workspace_read', 'workspace_read'], false],
    [['workspace_read', 'get_user_prefs', 'finish_goal'], true],
  ] as const)('meters and dispatches the same body for catalog %j', async (names, expected) => {
    const captured = Promise.withResolvers<string>();
    const baseUrl = await provider((req, res) => {
      void (async () => {
        const parts: Buffer[] = [];
        for await (const bytes of req) parts.push(Buffer.from(bytes));
        captured.resolve(Buffer.concat(parts).toString());
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ content: 'ok' }));
        complete(res);
      })();
    });
    const tools: HarnessTool[] = [...new Set(names)].map((name) => ({
      name,
      description: name,
      risk: 'low',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    }));
    const parallel_tool_calls = allowsParallelReads(names);
    expect(parallel_tool_calls).toBe(expected);
    const input = {
      messages: [{ role: 'user' as const, content: 'hello' }],
      remaining_tokens: 8000,
      max_output_tokens: 512,
      parallel_tool_calls,
    };
    const model = 'contract-model';
    const measurement = { ...input, type: 'measure_context' as const };
    const body = await serializeSdkRequest(model, measurement, tools);
    const measured = await measureSdkContext(
      measurement,
      tools,
      createContextPolicy({ model, completionCap: 512 }),
    );
    const steps = await Array.fromAsync(
      createLocalFixtureModelTransport({ baseUrl, model })(
        { ...input, type: 'model' },
        tools,
        new AbortController().signal,
      ),
    );
    expect(steps.at(-1)).toMatchObject({ type: 'complete' });
    expect(await captured.promise).toBe(body);
    expect(JSON.parse(body).parallel_tool_calls).toBe(expected);
    expect(measured.http_bytes).toBe(Buffer.byteLength(body, 'utf8'));
  });

  test('streams deltas incrementally and rejects non-SSE responses', async () => {
    const gate = Promise.withResolvers<void>();
    const baseUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ content: 'hello' }));
      void gate.promise.then(() => complete(res));
    });
    const stream = request(baseUrl);
    const first = await stream.next();
    expect(first.value).toEqual({ type: 'delta', delta: 'hello' });
    gate.resolve();
    const rest = await Array.fromAsync(stream);
    expect(rest.at(-1)).toEqual({
      type: 'complete',
      reply: { message: { content: 'hello', tool_calls: [] }, usage: { total_tokens: 7 } },
    });

    const jsonUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'not sse' } }] }));
    });
    const failed = (await Array.fromAsync(request(jsonUrl))).at(-1);
    expect(failed).toMatchObject({ type: 'failed', error: { code: 'HARNESS_PROTOCOL_ERROR' } });
  });

  test('assembles tool calls cleanly and aborts stalled streams on idle timeout', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ content: '先读取。' }));
      res.write(
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call-1',
              type: 'function',
              function: { name: 'get_user_prefs', arguments: '{"note":"中😀文"}' },
            },
          ],
        }),
      );
      complete(res, 'tool_calls');
    });
    expect(await Array.fromAsync(request(baseUrl))).toEqual([
      { type: 'delta', delta: '先读取。' },
      {
        type: 'complete',
        reply: {
          message: {
            content: '先读取。',
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'get_user_prefs', arguments: '{"note":"中😀文"}' },
              },
            ],
          },
          usage: { total_tokens: 7 },
        },
      },
    ]);

    const stalledUrl = await provider((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ content: 'partial' }));
    });
    const timedOut = createConfiguredSdkStep(
      { baseUrl: stalledUrl, model: 'contract-model', idleTimeoutMs: 40 },
      (url, init) => fetch(url, init),
    );
    const steps = await Array.fromAsync(
      timedOut(
        {
          type: 'model',
          messages: [{ role: 'user', content: 'hello' }],
          remaining_tokens: 8000,
          max_output_tokens: 512,
        },
        [],
        new AbortController().signal,
      ),
    );
    expect(steps[0]).toEqual({ type: 'delta', delta: 'partial' });
    expect(steps.at(-1)).toMatchObject({
      type: 'failed',
      error: { code: 'HARNESS_UNAVAILABLE' },
    });
  });
});

describe('harness deployment-only cumulative budgets', () => {
  const environment = { HARNESS_COMPLETION_CAP: '512' };

  test('loads defaults and fails closed on invalid budgets', () => {
    expect(loadHarnessServices(environment)).toMatchObject({
      maxIterations: 24,
      maxTokens: 512000,
    });
    expect(loadHarnessServices({ HARNESS_COMPLETION_CAP: undefined })).toBeNull();
    for (const value of ['', '0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992']) {
      expect(loadHarnessServices({ ...environment, HARNESS_MAX_ITERATIONS: value })).toBeNull();
      expect(loadHarnessServices({ ...environment, HARNESS_MAX_TOKENS: value })).toBeNull();
      expect(loadHarnessServices({ ...environment, HARNESS_COMPLETION_CAP: value })).toBeNull();
    }
    expect(loadHarnessServices({ ...environment, HARNESS_MAX_TOKENS: '8000' })).toMatchObject({
      maxTokens: 8000,
      contextPolicy: { completion_cap: 512 },
    });
  });
});

describe('harness R2-A model failure accounting', () => {
  test('records output length termination without exposing content', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const baseUrl = await provider((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ content: 'private text' }));
        res.write(chunk({}, 'length'));
        res.write(`data: ${JSON.stringify({ choices: [], usage: { total_tokens: 73 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
      const steps = await Array.fromAsync(request(baseUrl));
      expect(steps.at(-1)).toMatchObject({
        type: 'failed',
        error: { code: 'HARNESS_CONTEXT_LIMIT' },
        usage: { total_tokens: 73 },
      });
      expect(warn.mock.calls.map((args) => JSON.parse(String(args[0])))).toContainEqual({
        event: 'MODEL_OUTPUT_LIMIT',
        max_output_tokens: 512,
        usage_tokens: 73,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private text');
    } finally {
      warn.mockRestore();
    }
  });

  test('structured provider window rejection is a capacity failure without diagnostic leakage', async () => {
    const baseUrl = await provider((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { code: 'context_length_exceeded', message: 'private prompt diagnostic' },
        }),
      );
    });
    const steps = await Array.fromAsync(request(baseUrl));
    expect(steps).toEqual([
      {
        type: 'failed',
        error: {
          code: 'HARNESS_CONTEXT_LIMIT',
          message: 'harness model context capacity exceeded',
        },
        usage: null,
      },
    ]);
    expect(JSON.stringify(steps)).not.toContain('private prompt diagnostic');
  });
});
