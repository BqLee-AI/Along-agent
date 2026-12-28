import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { allowsParallelReads } from '../../src/agent/tools/parallel-reads.js';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import { HarnessModelMessageSchema } from '../../src/platform/harness-contracts';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import {
  createUserModelTransport,
  listProviders,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import {
  closeHarnessServer,
  createHarnessConsumer,
  findModelObservation,
  frames,
  jsonBody,
  listen,
  started,
  type HarnessConsumer,
} from '../helpers/harness-consumer.js';

// The shared fixture isolates the database schema. All provider traffic stays local.
const ModelBody = z.object({
  model: z.literal('sdk-stream-fixture'),
  stream: z.literal(true),
  parallel_tool_calls: z.boolean(),
  messages: z.array(HarnessModelMessageSchema),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
});
const Observation = z.object({
  view: z.literal('full'),
  invocation_id: z.string().uuid(),
  tool_id: z.literal('get_user_prefs'),
  result: z.object({
    status: z.literal('ok'),
    result: z.object({ kind: z.literal('prefs'), timezone_id: z.literal('Europe/London') }),
  }),
});

let fixture: HarnessConsumer | undefined;
let provider: Server | undefined;
const providerErrors: unknown[] = [];
const requests: z.infer<typeof ModelBody>[] = [];
const release = Promise.withResolvers<void>();
let originalAllowedOrigins: string | undefined;
let allowedOriginSet = false;
const prefix = 'Controlled stream: ';
const suffix = 'Europe/London.';
let providerBase = '';

beforeAll(async () => {
  fixture = await createHarnessConsumer();
  provider = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
        throw new Error('unexpected provider endpoint');
      const body = ModelBody.parse(await jsonBody(req));
      expect(body.parallel_tool_calls).toBe(
        allowsParallelReads(body.tools.map((tool) => tool.function.name)),
      );
      requests.push(body);
      if (requests.length === 1) {
        expect(body.tools.some((tool) => tool.function.name === 'get_user_prefs')).toBe(true);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
        chunk({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'synthetic-provider-call',
                    type: 'function',
                    function: { name: 'get_user_prefs', arguments: '{}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        chunk({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } });
        res.end('data: [DONE]\n\n');
        return;
      }
      if (requests.length !== 2) throw new Error('unexpected additional model request');
      const observation = findModelObservation(body.messages, Observation);
      expect(observation).toMatchObject({
        tool_id: 'get_user_prefs',
        result: { status: 'ok', result: { kind: 'prefs', timezone_id: 'Europe/London' } },
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
      chunk({ choices: [{ index: 0, delta: { content: prefix }, finish_reason: null }] });
      await release.promise;
      chunk({ choices: [{ index: 0, delta: { content: suffix }, finish_reason: null }] });
      chunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'finish-sdk-stream',
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'completed',
                      outcomes: [
                        {
                          description: 'Reported frozen timezone preference',
                          status: 'achieved',
                          receipt_refs: [],
                        },
                      ],
                      clarification: null,
                      answer: prefix + suffix,
                    }),
                  },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      chunk({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } });
      res.end('data: [DONE]\n\n');
    })().catch((error: unknown) => {
      providerErrors.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  providerBase = await listen(provider);
  originalAllowedOrigins = process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS;
  process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = new URL(providerBase).origin;
  allowedOriginSet = true;
  if (!fixture.deps.harness) throw new Error('harness unavailable');
  fixture.deps.harness = {
    ...fixture.deps.harness,
    contextPolicy: createContextPolicy({ completionCap: 1024, model: 'sdk-stream-fixture' }),
  };
  fixture.deps.modelTransport = createUserModelTransport;
}, 30_000);

afterAll(async () => {
  release.resolve();
  try {
    await fixture?.close();
  } finally {
    if (provider) await closeHarnessServer(provider);
    if (allowedOriginSet) {
      if (originalAllowedOrigins === undefined)
        delete process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS;
      else process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = originalAllowedOrigins;
    }
  }
}, 30_000);

test('SDK stream crosses the runtime loop, executes one authorized tool, and sends its real result back to the model', async () => {
  if (!fixture) throw new Error('fixture unavailable');
  const actor = await fixture.actor('http');
  const configured = await listProviders(fixture.database.pool, actor.ownerId);
  await updateProvider(fixture.database.pool, actor.ownerId, configured.items[0]!.id, {
    base_url: `${providerBase}/v1`,
  });
  const response = await fixture.request(actor, '/api/v1/conversations/messages', {
    conversation_id: await actor.createConversation(),
    execution: 'harness',
    raw_text: 'Read my timezone and report it.',
    idempotency_key: randomUUID(),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  if (!response.body) throw new Error('missing event stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let wire = '';
  try {
    // The provider cannot send its finish, usage, DONE, or EOF until we have
    // observed the first persisted API delta. This tests actual streaming.
    const deadline = AbortSignal.timeout(15_000);
    const timedOut = Promise.withResolvers<never>();
    deadline.addEventListener(
      'abort',
      () => timedOut.reject(new Error('first delta did not arrive before provider completion')),
      { once: true },
    );
    while (
      !frames(wire.slice(0, wire.lastIndexOf('\n') + 1))
        .filter((event) => event.type === 'message.delta')
        .map((event) => event.payload.delta)
        .join('')
        .includes(prefix)
    ) {
      const part = await Promise.race([reader.read(), timedOut.promise]);
      if (part.done) throw new Error('API stream ended before the first delta');
      wire += decoder.decode(part.value, { stream: true });
    }
    expect(requests).toHaveLength(2);
    release.resolve();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      wire += decoder.decode(part.value, { stream: true });
    }
    wire += decoder.decode();
  } finally {
    release.resolve();
    reader.releaseLock();
  }
  const events = frames(wire);
  const run = started(events);
  expect(
    events
      .filter((event) => event.type === 'message.delta')
      .map((event) => event.payload.delta)
      .join(''),
  ).toBe(prefix + suffix);
  expect(events.filter((event) => event.type === 'thread.completed')).toHaveLength(1);
  expect(events.some((event) => event.type === 'thread.failed')).toBe(false);
  expect(requests).toHaveLength(2);
  expect(providerErrors).toEqual([]);
  const observation = findModelObservation(requests[1]!.messages, Observation);
  expect(observation).toBeDefined();
  const rows = await fixture.database.pool.query(
    'SELECT invocation_id,tool_id,state,outcome_kind,accepted_result FROM tool_invocations WHERE run_id=$1',
    [run.run_id],
  );
  expect(rows.rows).toHaveLength(1);
  expect(rows.rows[0]).toMatchObject({
    invocation_id: observation!.invocation_id,
    tool_id: 'get_user_prefs',
    state: 'completed',
    outcome_kind: 'success',
    accepted_result: { status: 'ok', result: { kind: 'prefs', timezone_id: 'Europe/London' } },
  });
  expect(await actor.view(run.conversation_id, run.run_id)).toMatchObject({ status: 'done' });
}, 30_000);
