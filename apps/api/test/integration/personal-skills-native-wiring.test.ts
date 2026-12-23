import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { ConversationMessagePageSchema, SkillDetailSchema } from '@along/contracts';
import { z } from 'zod';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { measureSdkContext } from '../../src/features/model-providers/public.js';
import { createApp } from '../../src/http/app.js';
import { fixtureBotConfig } from '../helpers/bot-conversation.js';
import { frames, jsonBody, listen, sendModelSse } from '../helpers/harness-consumer.js';
import { createLocalFixtureModelTransport } from '../helpers/local-fixture-model.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const modelId = 'fixture-transport-only';
const firstBody = 'first-skill-body-marker';
const secondBody = 'second-skill-body-marker';

maybe('personal skills through native Harness and model transport', () => {
  let db: Awaited<ReturnType<typeof createIntegrationDatabase>>;
  let owner: Awaited<ReturnType<typeof seedAdmittedSession>>;
  let provider: Server;
  let request: (method: string, path: string, body?: unknown, key?: string) => Promise<Response>;
  const received: {
    messages: { role: string; content: string }[];
    tools: { function: { name: string; parameters: { properties?: Record<string, unknown> } } }[];
  }[] = [];
  let beforeModel: (() => Promise<void>) | undefined;
  const plannedCalls: { name: string; args: Record<string, unknown> }[] = [];

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    owner = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, owner.userId, modelId);
    provider = createServer((req, res) => {
      void (async () => {
        received.push((await jsonBody(req)) as (typeof received)[number]);
        const planned = plannedCalls.shift();
        sendModelSse(res, {
          message: {
            content: null,
            tool_calls: [
              {
                id: `finish-${randomUUID()}`,
                type: 'function',
                function: {
                  name: planned?.name ?? 'finish_goal',
                  arguments: JSON.stringify(
                    planned?.args ?? {
                      status: 'completed',
                      outcomes: [{ description: '整理周报', status: 'achieved', receipt_refs: [] }],
                      clarification: null,
                      answer: '完成',
                    },
                  ),
                },
              },
            ],
          },
          usage: { total_tokens: 5 },
        });
      })().catch(() => res.destroy());
    });
    const upstream = createLocalFixtureModelTransport({
      baseUrl: `${await listen(provider)}/v1`,
      model: modelId,
    });
    const app = createApp({
      pool: db.pool,
      tzdbVersion: 'fixture-v1',
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 1024, model: modelId }),
      },
      modelTransport: async () => ({
        measure: measureSdkContext,
        model: async function* (...args: Parameters<typeof upstream>) {
          const hook = beforeModel;
          beforeModel = undefined;
          await hook?.();
          yield* upstream(...args);
        },
      }),
    });
    request = (method, path, body, key) =>
      app.handle(
        new Request(`http://localhost/api/v1${path}`, {
          method,
          headers: {
            cookie: `better-auth.session_token=${owner.token}`,
            'x-csrf-token': owner.csrfToken,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(key ? { 'Idempotency-Key': key } : {}),
          },
          body: JSON.stringify(body),
        }),
      );
  });

  afterAll(async () => {
    if (provider) {
      const { promise, resolve } = Promise.withResolvers<void>();
      provider.close(() => resolve());
      provider.closeAllConnections();
      await promise;
    }
    await db?.close();
  });

  it('freezes selection and history, and enforces live revocation at actual dispatch', async () => {
    const createInput = { name: 'weekly-report', description: '写周报', body: firstBody };
    const created = await request('POST', '/skills', createInput, randomUUID());
    const createdBody = await created.json();
    expect({ status: created.status, body: created.ok ? undefined : createdBody }).toMatchObject({
      status: 200,
    });
    const { data: initial } = z.object({ data: SkillDetailSchema }).parse(createdBody);
    const config = { ...fixtureBotConfig(owner.userId), tool_ids: [], skill_ids: [initial.id] };
    const { data: bot } = z
      .object({ data: z.object({ id: z.string() }) })
      .parse(await (await request('POST', '/bots', config)).json());
    const botSkills = await request('GET', `/bots/${bot.id}/skills`);
    expect(await botSkills.json()).toMatchObject({
      data: { items: [{ id: initial.id, revision: 1 }] },
    });
    const { data: conversation } = z
      .object({ data: z.object({ conversation_id: z.string() }) })
      .parse(
        await (await request('POST', `/bots/${bot.id}/conversations`, {}, randomUUID())).json(),
      );
    const sequence = {
      ...conversation,
      raw_text: '整理周报',
      execution: 'harness',
      authorization_revision: 'delegation/1',
      skill: { id: initial.id, revision: 1 },
    };
    const key = randomUUID();
    const first = await request('POST', '/conversations/messages', sequence, key);
    expect(first.ok).toBe(true);
    expect(frames(await first.text()).filter((event) => event.type === 'thread.failed')).toEqual(
      [],
    );
    expect(JSON.stringify(received.at(-1)?.messages)).toContain(firstBody);
    expect(received.at(-1)?.tools.map((tool) => tool.function.name)).not.toContain(
      'create_reminder',
    );

    const updated = await request('PATCH', `/skills/${initial.id}`, {
      ...createInput,
      body: secondBody,
      expected_revision: 1,
    });
    expect(updated.ok).toBe(true);
    const sendCount = received.length;
    const replay = await request('POST', '/conversations/messages', sequence, key);
    expect(replay.ok).toBe(true);
    await replay.text();
    expect(received).toHaveLength(sendCount);
    expect((await request('POST', '/conversations/messages', sequence, randomUUID())).status).toBe(
      409,
    );

    const second = await request('POST', '/conversations/messages', {
      ...sequence,
      skill: { id: initial.id, revision: 2 },
    });
    expect(second.ok).toBe(true);
    await second.text();
    expect(JSON.stringify(received.at(-1)?.messages)).toContain(secondBody);
    expect(JSON.stringify(received.at(-1)?.messages)).not.toContain(firstBody);
    const plain = await request('POST', '/conversations/messages', {
      ...sequence,
      skill: undefined,
    });
    expect(plain.ok).toBe(true);
    await plain.text();
    expect(JSON.stringify(received.at(-1)?.messages)).not.toContain(secondBody);
    // Automatic discovery exposes only the frozen name and description.
    expect(JSON.stringify(received.at(-1)?.messages)).toContain('weekly-report');
    expect(received.at(-1)?.tools.map((tool) => tool.function.name)).toContain('load_skill');
    expect(received.at(-2)?.tools.map((tool) => tool.function.name)).not.toContain('load_skill');
    const history = await request('GET', `/conversations/${conversation.conversation_id}/messages`);
    const { data: page } = z
      .object({ data: ConversationMessagePageSchema })
      .parse(await history.json());
    expect(page.items.filter((m) => m.role === 'user').map((m) => m.skill?.revision)).toEqual([
      1,
      2,
      undefined,
    ]);

    const beforeRevoke = received.length;
    beforeModel = async () => {
      const disabled = await request('POST', `/skills/${initial.id}/actions/disable`, {
        expected_revision: 2,
      });
      expect(disabled.ok).toBe(true);
    };
    const racing = await request('POST', '/conversations/messages', {
      ...sequence,
      skill: { id: initial.id, revision: 2 },
    });
    expect(racing.ok).toBe(true);
    expect(frames(await racing.text()).some((event) => event.type === 'thread.failed')).toBe(true);
    expect(received).toHaveLength(beforeRevoke);
    expect(
      (
        await request('POST', '/conversations/messages', {
          ...sequence,
          skill: { id: initial.id, revision: 2 },
        })
      ).status,
    ).toBe(409);
    const unassigned = await request('POST', `/bots/${bot.id}`, {
      ...config,
      revision: 1,
      skill_ids: [],
    });
    expect(unassigned.ok).toBe(true);
    const rejected = await request('POST', '/conversations/messages', sequence);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      error: { details: { reason: 'SKILL_NOT_ASSIGNED' } },
    });
  }, 30000);

  it('corrects invalid discovery, activates the frozen restriction, and narrows pagination and later model tools', async () => {
    const skillResponse = await request(
      'POST',
      '/skills?format=tools-v1',
      {
        name: 'bounded-report',
        description: 'Read task summaries',
        body: 'bounded-report-body with literal \\u0000',
        allowed_tools: ['list_tasks'],
      },
      randomUUID(),
    );
    const { data: skill } = z
      .object({ data: z.object({ id: z.string(), revision: z.number() }) })
      .parse(await skillResponse.json());
    const config = {
      ...fixtureBotConfig(owner.userId),
      tool_ids: ['list_tasks', 'get_task', 'cancel_reminder'],
      skill_ids: [skill.id],
    };
    const { data: bot } = z
      .object({ data: z.object({ id: z.string() }) })
      .parse(await (await request('POST', '/bots', config)).json());
    const { data: conversation } = z
      .object({ data: z.object({ conversation_id: z.string() }) })
      .parse(
        await (await request('POST', `/bots/${bot.id}/conversations`, {}, randomUUID())).json(),
      );
    plannedCalls.push(
      { name: 'load_skill', args: { name: 'not-in-catalog' } },
      { name: 'load_skill', args: { name: 'bounded-report' } },
    );
    const offset = received.length;
    const response = await request(
      'POST',
      '/conversations/messages',
      {
        ...conversation,
        raw_text: '整理周报',
        execution: 'harness',
        authorization_revision: 'delegation/1',
      },
      randomUUID(),
    );
    expect(response.ok).toBe(true);
    const events = frames(await response.text());
    expect(events.filter((event) => event.type === 'thread.failed')).toEqual([]);
    const requests = received.slice(offset);
    expect(requests.length).toBe(3);
    expect(requests[0]?.tools.map(({ function: tool }) => tool.name)).toContain('load_skill');
    expect(JSON.stringify(requests[0]?.messages)).not.toContain('bounded-report-body');
    expect(JSON.stringify(requests[1]?.messages)).toContain('TOOL_INPUT_INVALID');
    expect(JSON.stringify(requests[2]?.messages)).toContain('bounded-report-body');
    expect(
      requests[2]?.messages.some(({ content }) =>
        content.includes('bounded-report-body with literal \\\\u0000'),
      ),
    ).toBe(true);
    expect(requests[2]?.tools.map(({ function: tool }) => tool.name)).toEqual([
      'list_tasks',
      'finish_goal',
    ]);
    expect(requests[2]?.tools[0]?.function.parameters.properties).not.toHaveProperty(
      'after_task_id',
    );
    const { rows } = await db.pool.query<{
      state: string;
      outcome_kind: string;
      kind: string | null;
      body: string | null;
    }>(
      `SELECT i.state, i.outcome_kind, i.accepted_result->'result'->>'kind' AS kind,
         i.accepted_result->'result'->'skill'->>'body' AS body
       FROM tool_invocations i JOIN agent_runs r ON r.id=i.run_id
       WHERE r.conversation_id=$1 AND i.tool_id='load_skill' ORDER BY i.call_key`,
      [conversation.conversation_id],
    );
    expect(rows).toEqual([
      { state: 'completed', outcome_kind: 'denied', kind: null, body: null },
      {
        state: 'completed',
        outcome_kind: 'success',
        kind: 'skill_loaded',
        body: 'bounded-report-body with literal \\u0000',
      },
    ]);
  }, 30000);
});
