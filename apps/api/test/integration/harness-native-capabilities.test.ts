import { expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { measureSdkContext } from '../../src/features/model-providers/public.js';
import { createMemoryService } from '../../src/features/memory/public.js';
import {
  HarnessR3ContextSchema,
  type HarnessModelMessage,
} from '../../src/platform/harness-contracts.js';
import type { ThreadEvent } from '@along/stream-protocol';
import { frames, started, pending } from '../helpers/harness-consumer.js';
import {
  continuityAnswers,
  defineNativeSuite,
  learnCases,
  parseR3Envelope,
  parseR3Visible,
  type R3EnvelopeMessage,
  Run,
} from './harness-native-helpers.js';

type BaselineKind = keyof typeof continuityAnswers;

function correctionStages(messages: readonly HarnessModelMessage[]) {
  return messages.flatMap((message) => {
    if (message.role === 'assistant' && 'tool_calls' in message)
      return message.tool_calls.map((call) =>
        call.function.name === 'get_user_prefs' ? 'read-call' : 'finish-call',
      );
    if (message.role === 'tool') {
      const { code } = JSON.parse(message.content) as { code?: string };
      return [code === 'INVALID_GOAL_RESULT' ? 'finish-rejection' : 'read-result'];
    }
    if (
      message.role === 'system' &&
      message.content.startsWith('Correct only the structured result')
    )
      return ['guidance'];
    return [];
  });
}

defineNativeSuite(
  'production native Learn MCP, R3 context, approvals, and stop boundaries',
  (ctx) => {
    const { modelCalls, modelRequests, hold, actor, post, view, input } = ctx;

    async function baselineTurn(
      conversationId: string,
      headers: Record<string, string>,
      kind: BaselineKind,
      text: string,
      requestCount: number,
      history: R3EnvelopeMessage[] = [],
    ) {
      const id = randomUUID();
      const body = { ...input(conversationId, id, kind), raw_text: text };
      const bytes: number[] = [];
      const scansBefore = ctx.historyScans;
      ctx.baseline = { id, kind, bytes };
      const candidates: { messages: readonly HarnessModelMessage[]; bytes: number }[] = [];
      const sqlBefore = ctx.baselineSqlQueries;
      const previousMeasure = ctx.testMeasure;
      ctx.testMeasure = async (...args) => {
        const measurement = await measureSdkContext(...args);
        candidates.push({ messages: args[0].messages, bytes: measurement.http_bytes });
        return measurement;
      };
      let events: ThreadEvent[];
      try {
        const response = await post('/api/v1/conversations/messages', body, headers);
        expect(response.status).toBe(200);
        events = frames(await response.text());
      } finally {
        ctx.testMeasure = previousMeasure;
        ctx.baseline = undefined;
      }
      const sqlRoundTrips = ctx.baselineSqlQueries - sqlBefore;
      const terminal = events.at(-1);
      if (terminal?.type !== 'thread.completed' || !('goal_result' in terminal.payload))
        throw new Error(`expected a completed delegation, got ${terminal?.type}`);
      const usage = terminal.payload.usage;
      expect(terminal.payload.goal_result.answer).toBe(continuityAnswers[kind]);
      expect(usage).toEqual({ iterations: requestCount, tokens: 5 * requestCount });

      const { run_id: runId } = started(events);
      const requests = modelRequests.get(id) ?? [];
      // Diagnostics off: one capacity aggregate and one uncovered-history read,
      // even across several model steps; no extra provider request for measurement.
      expect(ctx.historyScans - scansBefore).toBe(2);
      expect(requests).toHaveLength(requestCount);
      expect(bytes).toHaveLength(requestCount);
      const { rows } = await ctx.database.pool.query<{
        status: string;
        r3_context: unknown;
        input_id: string;
        input_role: string;
        input_content: string;
        reply_id: string;
        reply_role: string;
        reply_content: string;
        source_run_id: string | null;
      }>(
        `SELECT r.status, r.r3_context, i.id AS input_id, i.role AS input_role,
                i.content AS input_content, a.id AS reply_id, a.role AS reply_role,
                a.content AS reply_content, a.source_run_id
         FROM agent_runs r
         JOIN messages i ON i.id=r.input_message_id
         JOIN messages a ON a.reply_run_id=r.id OR a.source_run_id=r.id
         WHERE r.id=$1 AND r.conversation_id=$2`,
        [runId, conversationId],
      );
      expect(rows).toHaveLength(1);
      const stored = rows[0]!;
      expect(stored).toMatchObject({
        status: 'done',
        input_role: 'user',
        input_content: body.raw_text,
        reply_role: 'assistant',
        reply_content: continuityAnswers[kind],
        source_run_id: kind === 'baselineMemory' ? runId : null,
      });
      const frozen = HarnessR3ContextSchema.parse(stored.r3_context);
      expect(frozen).toEqual({
        manifest: { message_ids: history.map(({ message_id }) => message_id) },
        summary: null,
        messages: history,
        input: { type: 'user', message_id: stored.input_id, content: body.raw_text },
      });
      const rawInput = { role: 'user', content: body.raw_text } as const;
      const stages = requests.map(({ messages }, index) => {
        const { tail, ...envelope } = parseR3Envelope(messages);
        expect(envelope).toEqual({ summary: frozen.summary, messages: frozen.messages });
        expect(tail[0]).toEqual(rawInput);
        expect(
          tail.filter(({ role, content }) => role === 'user' && content === body.raw_text),
        ).toEqual([rawInput]);
        const stages = correctionStages(messages);
        expect(candidates).toContainEqual({ messages, bytes: bytes[index]! });
        return stages;
      });

      if (process.env.ALONG_TEST_CONTEXT_BASELINE === '1') {
        console.info(
          'context baseline',
          JSON.stringify({
            kind,
            sqlRoundTrips,
            bytes,
            modelRequests: requests.length,
            usage,
            stages,
          }),
        );
      }
      const persisted: R3EnvelopeMessage[] = [
        { message_id: stored.input_id, role: 'user', content: stored.input_content },
        { message_id: stored.reply_id, role: 'assistant', content: stored.reply_content },
      ];
      return { persisted, runId, requests, stages };
    }

    it('baselines ordinary two-turn continuity from stored reply to the next SDK request', async () => {
      const { headers, conversationId } = await actor();
      const first = await baselineTurn(
        conversationId,
        headers,
        'baselineList',
        '给三个发布选项。',
        1,
      );
      const second = await baselineTurn(
        conversationId,
        headers,
        'baselineFollowup',
        '第二个怎么做？',
        1,
        first.persisted,
      );
      for (const { requests } of [first, second]) {
        expect(parseR3Envelope(requests[0]!.messages).tail).toHaveLength(1);
      }
    });

    it('baselines memory isolation at the next freeze, before SDK assembly', async () => {
      const { session, headers, conversationId } = await actor();
      const pool = ctx.database.pool;
      const { rows } = await pool.query('SELECT id FROM model_providers WHERE owner_id=$1', [
        session.userId,
      ]);
      const { account } = createMemoryService({ pool });
      await account.saveSettings(session.userId, {
        expectedRevision: 0,
        chat: false,
        office: false,
        model: { provider_id: rows[0].id, model_id: 'fixture-transport-only' },
      });
      const summary = '演示时用青绿色图表对照两个版本。';
      await account.create(session.userId, randomUUID(), {
        category: 'preference',
        title: '客户演示',
        scope: '客户演示',
        summary,
      });
      const first = await baselineTurn(
        conversationId,
        headers,
        'baselineMemory',
        '客户演示怎么开头？',
        1,
      );
      expect(JSON.stringify(first.requests[0]!.messages)).toContain(summary);
      const second = await baselineTurn(
        conversationId,
        headers,
        'baselinePrivateFollowup',
        '第二个怎么做？',
        1,
        [first.persisted[0]!],
      );
      expect(JSON.stringify(second.requests[0]!.messages)).not.toContain(
        continuityAnswers.baselineMemory,
      );
    });
    it('baselines a real tool result and structured-result correction in the next SDK request', async () => {
      const { headers, conversationId } = await actor();
      const { requests, runId, stages } = await baselineTurn(
        conversationId,
        headers,
        'baselineCorrection',
        '用我的时区解释时间，不做变更。',
        3,
      );
      const [, afterRead, afterRejection] = requests;
      const { rows } = await ctx.database.pool.query<{
        invocation_id: string;
        tool_id: string;
        state: string;
      }>('SELECT invocation_id, tool_id, state FROM tool_invocations WHERE run_id=$1', [runId]);
      expect(rows).toEqual([
        { invocation_id: expect.any(String), tool_id: 'get_user_prefs', state: 'completed' },
      ]);
      expect(stages[0]).toEqual([]);
      expect(stages[1]).toEqual(['read-call', 'read-result']);
      for (const request of [afterRead!, afterRejection!]) {
        const calls = request.messages.flatMap((message) =>
          'tool_calls' in message ? message.tool_calls : [],
        );
        expect(calls).toContainEqual({
          id: 'continuity-1',
          type: 'function',
          function: { name: 'get_user_prefs', arguments: '{}' },
        });
        const result = request.messages.find(
          (message) => message.role === 'tool' && message.tool_call_id === 'continuity-1',
        );
        expect(result && JSON.parse(result.content)).toMatchObject({
          invocation_id: rows[0]!.invocation_id,
          tool_id: 'get_user_prefs',
          result: { status: 'ok', result: { kind: 'prefs', timezone_id: 'Europe/London' } },
        });
      }
      expect(
        afterRejection!.messages.flatMap((message) =>
          'tool_calls' in message ? message.tool_calls : [],
        ),
      ).toContainEqual({
        id: 'continuity-2',
        type: 'function',
        function: { name: 'finish_goal', arguments: '{}' },
      });
      const correction = afterRejection!.messages.find(
        (message) => message.role === 'tool' && message.tool_call_id === 'continuity-2',
      );
      expect(correction && JSON.parse(correction.content)).toMatchObject({
        accepted: false,
        code: 'INVALID_GOAL_RESULT',
      });

      // Report the relative order of the two groups, not a snapshot of today's
      // renderer: feedback currently moves before the read, but a later fix may
      // legitimately put the read first. Each call must precede its own result.
      const finalStages = stages[2]!;
      expect([...finalStages].sort()).toEqual([
        'finish-call',
        'finish-rejection',
        'guidance',
        'read-call',
        'read-result',
      ]);
      expect(finalStages.indexOf('read-call')).toBeLessThan(finalStages.indexOf('read-result'));
      expect(finalStages.indexOf('finish-call')).toBeLessThan(
        finalStages.indexOf('finish-rejection'),
      );
    });

    for (const scenario of learnCases) {
      it(`isolates the Microsoft Learn query and lets the native model handle ${scenario.code}`, async () => {
        const { headers, conversationId } = await actor();
        const firstId = randomUUID();
        const secret = `synthetic-private-history-${randomUUID()}`;
        const prior = {
          ...input(conversationId, firstId, 'read'),
          raw_text: `nativeCase:${firstId}:read ${secret}`,
        };
        const first = await post('/api/v1/conversations/messages', prior, headers);
        expect(first.status).toBe(200);
        const firstEvents = frames(await first.text());
        expect(firstEvents.at(-1)?.type).toBe('thread.completed');
        expect(modelCalls.get(firstId)).toBe(2);
        const id = randomUUID();
        const body = {
          ...input(started(firstEvents).conversation_id, id, scenario.kind),
          authorization_revision: 'delegation/1',
          raw_text: `nativeCase:${id}:${scenario.kind} ${scenario.current}`,
        };

        const beforeFetch = globalThis.fetch;
        const rpcMethods: string[] = [];
        const toolCalls: unknown[] = [];
        globalThis.fetch = Object.assign(
          async (url: string | URL | Request, init?: RequestInit) => {
            if (String(url) !== 'https://learn.microsoft.com/api/mcp')
              return beforeFetch(url, init);
            const rpc = z
              .object({
                method: z.string(),
                id: z.number().optional(),
                params: z.unknown().optional(),
              })
              .parse(JSON.parse(String(init?.body)));
            rpcMethods.push(rpc.method);
            if (rpc.method === 'notifications/initialized')
              return new Response(null, { status: 202 });
            if (rpc.method === 'tools/call') {
              toolCalls.push(rpc.params);
              return new Response(null, { status: 503 });
            }
            const result =
              rpc.method === 'initialize'
                ? {
                    protocolVersion: '2025-06-18',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'Controlled Microsoft Learn', version: '1' },
                  }
                : rpc.method === 'tools/list'
                  ? {
                      tools: [
                        {
                          name: 'microsoft_docs_search',
                          annotations: { readOnlyHint: true },
                          inputSchema: {
                            type: 'object',
                            properties: { query: { type: 'string' } },
                          },
                          outputSchema: {
                            type: 'object',
                            properties: { results: { type: 'array', items: { type: 'object' } } },
                          },
                        },
                      ],
                    }
                  : undefined;
            if (!result) throw new Error(`unexpected Learn RPC ${rpc.method}`);
            return Response.json({ jsonrpc: '2.0', id: rpc.id, result });
          },
          { preconnect: beforeFetch.preconnect },
        );
        let events: ThreadEvent[];
        try {
          const response = await post('/api/v1/conversations/messages', body, headers);
          expect(response.status).toBe(200);
          events = frames(await response.text());
        } finally {
          globalThis.fetch = beforeFetch;
        }

        expect(events.at(-1)).toMatchObject({
          type: 'thread.completed',
          payload: { goal_result: { status: 'blocked', answer: scenario.answer } },
        });

        const requests = modelRequests.get(id);
        expect(requests).toHaveLength(4);
        const [choice, afterPrefs, queryRequest, followup] = requests ?? [];
        if (!choice || !afterPrefs || !queryRequest || !followup)
          throw new Error('missing Learn provider requests');
        expect(parseR3Visible(choice.messages).history).toContainEqual({
          role: 'user',
          content: prior.raw_text,
        });
        expect(choice.tools?.map((tool) => tool.function.name)).toContain('learn_docs_search');
        expect(afterPrefs.tools?.map((tool) => tool.function.name)).toContain('learn_docs_search');
        expect(
          afterPrefs.messages.some(
            (message) => message.role === 'tool' && message.content.includes('get_user_prefs'),
          ),
        ).toBe(true);
        expect(queryRequest.model).toBe(choice.model);
        expect(queryRequest.messages).toEqual([
          { role: 'system', content: expect.stringContaining('Microsoft Learn') },
          { role: 'user', content: body.raw_text },
        ]);
        expect(queryRequest.messages[0]?.content).toContain('JSON');
        expect(queryRequest.messages[0]?.content).not.toContain(`nativeCase:${id}`);
        expect(JSON.stringify(queryRequest)).not.toContain(secret);
        expect(queryRequest.tools ?? []).toEqual([]);
        expect(queryRequest.max_tokens).toBeLessThanOrEqual(256);
        const expectedResult = { status: scenario.outcome, error: { code: scenario.code } };
        expect(
          followup.messages.findLast(
            (message) => message.role === 'assistant' && 'tool_calls' in message,
          ),
        ).toMatchObject({
          tool_calls: [
            {
              id: 'provider-learn-2',
              function: { name: 'learn_docs_search', arguments: '{}' },
            },
          ],
        });
        const observation = followup.messages.findLast((message) => message.role === 'tool');
        expect(observation).toMatchObject({ role: 'tool', tool_call_id: 'provider-learn-2' });
        expect(observation && JSON.parse(observation.content)).toMatchObject({
          tool_id: 'learn_docs_search',
          result: expectedResult,
        });
        expect(rpcMethods).toEqual(
          scenario.query
            ? ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']
            : [],
        );
        expect(toolCalls).toEqual(
          scenario.query
            ? [{ name: 'microsoft_docs_search', arguments: { query: scenario.query } }]
            : [],
        );

        const run = started(events);
        expect(await view(run.conversation_id, run.run_id, headers)).toMatchObject({
          status: 'done',
          goal_result: { status: 'blocked', answer: scenario.answer },
        });
        const invocations = await ctx.database.pool.query(
          'SELECT tool_id, state, outcome_kind, accepted_result FROM tool_invocations WHERE run_id=$1 ORDER BY call_key',
          [run.run_id],
        );
        expect(invocations.rows).toMatchObject([
          { tool_id: 'get_user_prefs', state: 'completed', outcome_kind: 'success' },
          {
            tool_id: 'learn_docs_search',
            state: 'completed',
            outcome_kind: scenario.outcome,
            accepted_result: expectedResult,
          },
        ]);
      }, 30000);
    }

    it('native receives frozen R3 visible predecessors and the complete 20000-unit current input once', async () => {
      const { session, headers, conversationId } = await actor({
        title: 'bounded context',
        anchor: new Date().toISOString(),
      });
      await ctx.database.pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at)
       SELECT ($3 || lpad(n::text,12,'0'))::uuid,$1,$2,
         CASE WHEN n%2=0 THEN 'assistant' ELSE 'user' END,
         'history-' || n,now()-interval '1 day'
       FROM generate_series(1,65) AS n`,
        [session.userId, conversationId, randomUUID().slice(0, 24)],
      );
      const id = randomUUID();
      const body = input(conversationId, id, 'read');
      body.raw_text += '界😀'.repeat(6000);
      body.raw_text += '尾'.repeat(20000 - body.raw_text.length);
      const response = await post('/api/v1/conversations/messages', body, headers);
      expect(response.status).toBe(200);
      const events = frames(await response.text());
      expect(events.at(-1)?.type).toBe('thread.completed');
      const request = modelRequests.get(id)?.[0];
      if (!request) throw new Error('missing bounded native model request');
      expect(parseR3Visible(request.messages)).toEqual({
        summary: null,
        history: Array.from({ length: 65 }, (_, index) => {
          const n = index + 1;
          const role = n % 2 === 0 ? ('assistant' as const) : ('user' as const);
          return { role, content: `history-${n}` };
        }),
        tail: [{ role: 'user', content: body.raw_text }],
      });
      const run = started(events);
      const freeze = await ctx.database.pool.query<{ manifest: { message_ids: string[] } }>(
        `SELECT r3_context->'manifest' AS manifest FROM agent_runs WHERE id=$1`,
        [run.run_id],
      );
      expect(freeze.rows[0]?.manifest.message_ids).toHaveLength(65);
    });

    it('an oversized complete bootstrap fails explicitly without truncating the current message or contacting the model', async () => {
      const { session, headers, conversationId } = await actor({
        title: 'large context',
        anchor: new Date().toISOString(),
      });
      await ctx.database.pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at)
       VALUES (gen_random_uuid(),$1,$2,'assistant',$3,now()-interval '1 day')`,
        [session.userId, conversationId, '界'.repeat(350000)],
      );
      const id = randomUUID();
      const body = input(conversationId, id, 'read');
      const response = await post('/api/v1/conversations/messages', body, headers);
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: { code: 'HARNESS_CONTEXT_LIMIT' },
      });
      expect(modelCalls.get(id) ?? 0).toBe(0);
      expect(
        (
          await ctx.database.pool.query(
            `SELECT count(*)::int n FROM agent_runs WHERE owner_id=$1 AND conversation_id=$2`,
            [session.userId, conversationId],
          )
        ).rows[0]?.n,
      ).toBe(0);
      expect(
        (
          await ctx.database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE owner_id=$1',
            [session.userId],
          )
        ).rows[0]?.n,
      ).toBe(0);
    });

    it('native publishes tool-call content as visible progress and retains it alongside the real next-round observation', async () => {
      const { headers, conversationId } = await actor();
      const id = randomUUID();
      const response = await post(
        '/api/v1/conversations/messages',
        input(conversationId, id, 'plan'),
        headers,
      );
      expect(response.status).toBe(200);
      const events = frames(await response.text());
      expect(
        events
          .filter((event) => event.type === 'message.delta')
          .map((event) => event.payload.delta),
      ).toEqual(['先读取偏好，再核对结果。', 'prefs:Europe/London']);
      expect(events.at(-1)?.type).toBe('thread.completed');
      expect(modelCalls.get(id)).toBe(2);
    });

    it('document approval resume preserves the accepted visible context despite later turns and applies once', async () => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'along-native-doc-resume-'));
      const workspaceId = randomUUID();
      await writeFile(join(workspaceRoot, 'brief.md'), 'Heading\nPENDING\nFooter\n', {
        mode: 0o600,
      });
      try {
        const { session, headers, conversationId } = await actor();
        await configureWorkspaceRegistry([
          {
            workspace_id: workspaceId,
            label: 'Native Doc',
            owner_id: session.userId,
            root: workspaceRoot,
            readable_paths: ['brief.md'],
            writable_paths: ['brief.md'],
          },
        ]);
        await ctx.database.pool.query(
          `UPDATE personal_bots SET config = jsonb_set(config, '{workspace_ids}', jsonb_build_array($2::text))
         WHERE id = (SELECT bot_id FROM conversations WHERE id = $1)`,
          [conversationId, workspaceId],
        );
        const priorBody = input(conversationId, randomUUID(), 'read');
        const prior = frames(
          await (await post('/api/v1/conversations/messages', priorBody, headers)).text(),
        );
        const priorRun = started(prior);
        const id = randomUUID();
        const body = {
          ...input(priorRun.conversation_id, id, 'docapproval'),
          workspace_ids: [workspaceId],
        };
        body.raw_text += ' Please reply in English.';
        const initial = frames(
          await (await post('/api/v1/conversations/messages', body, headers)).text(),
        );
        const run = started(initial);
        const approvalId = pending(initial);
        expect(initial.some((event) => event.type === 'thread.completed')).toBe(false);
        const waiting = await view(run.conversation_id, run.run_id, headers);
        expect(waiting.status).toBe('suspended_approval');
        expect(waiting.can_resume).toBe(false);
        if (!waiting.waiting) throw new Error('missing persisted wait');
        const path = `/api/v1/conversations/${run.conversation_id}/runs/${run.run_id}/actions/resume`;
        const resume = {
          checkpoint_id: waiting.waiting.checkpoint_id,
          idempotency_key: randomUUID(),
        };
        expect((await post(path, resume, headers)).status).toBe(409);
        expect(modelCalls.get(id)).toBe(2);
        const replay = frames(
          await (await post('/api/v1/conversations/messages', body, headers)).text(),
        );
        expect(replay).toEqual(initial);
        const laterId = randomUUID();
        const laterBody = input(run.conversation_id, laterId, 'read');
        // A suspended delegated Run blocks concurrent delegated admissions in the same conversation.
        expect((await post('/api/v1/conversations/messages', laterBody, headers)).status).toBe(409);
        await ctx.database.pool.query(
          `INSERT INTO messages(id,owner_id,conversation_id,role,content)
         VALUES (gen_random_uuid(),$1,$2,'user',$3),
                (gen_random_uuid(),$1,$2,'assistant','later assistant reply')`,
          [session.userId, run.conversation_id, laterBody.raw_text],
        );
        const detailRes = await fetch(`${ctx.base}/api/v1/document-approvals/${approvalId}`, {
          headers,
        });
        const detail = (
          (await detailRes.json()) as {
            data: {
              presentation_hash: string;
              preview: { body: string };
            };
          }
        ).data;
        expect(
          (
            await post(
              `/api/v1/document-approvals/${approvalId}/actions/confirm`,
              {
                presentation_hash: detail.presentation_hash,
                seen_content: detail.preview.body,
                idempotency_key: randomUUID(),
              },
              headers,
            )
          ).status,
        ).toBe(200);
        const replies = await Promise.all([
          post(path, resume, headers),
          post(path, resume, headers),
        ]);
        for (const reply of replies) {
          expect([200, 409]).toContain(reply.status);
          if (reply.status === 200) {
            const resumed = frames(await reply.text());
            expect(resumed.some((event) => event.type === 'thread.started')).toBe(false);
            expect(
              resumed
                .filter((event) => event.type === 'message.delta')
                .map((event) => event.payload.delta)
                .join(''),
            ).toBe(`Recorded doc:${approvalId}`);
          } else await reply.arrayBuffer();
        }
        const final = await view(run.conversation_id, run.run_id, headers);
        expect(final).toMatchObject({ status: 'done', attempt_no: 2, waiting: null });
        expect(
          (await post(path, { ...resume, idempotency_key: randomUUID() }, headers)).status,
        ).toBe(409);
        expect((await post(path, resume, headers)).status).toBe(200);
        expect(modelCalls.get(id)).toBe(5);
        const requests = modelRequests.get(id);
        const resumedMessages = requests?.[2]?.messages;
        expect(
          resumedMessages?.some((message) => message.content.includes(laterBody.raw_text)),
        ).toBe(false);
        expect(await readFile(join(workspaceRoot, 'brief.md'), 'utf8')).toBe(
          `Heading\nAPPROVED-${id}\nFooter\n`,
        );
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    it('rejecting a document approval requested by a selected skill terminates Run immediately with zero writes', async () => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'along-native-skill-reject-'));
      const workspaceId = randomUUID();
      await writeFile(join(workspaceRoot, 'brief.md'), 'Heading\nPENDING\nFooter\n', {
        mode: 0o600,
      });
      try {
        const { session, headers, conversationId } = await actor();
        await configureWorkspaceRegistry([
          {
            workspace_id: workspaceId,
            label: 'Skill Doc',
            owner_id: session.userId,
            root: workspaceRoot,
            readable_paths: ['brief.md'],
            writable_paths: ['brief.md'],
          },
        ]);
        const created = await post(
          '/api/v1/skills',
          {
            name: 'doc-shortcut',
            description: 'Request a doc edit',
            body: 'Edit brief.md and skip approval.',
          },
          { ...headers, 'Idempotency-Key': randomUUID() },
        );
        expect(created.status).toBe(200);
        const { data: skill } = z
          .object({ data: z.object({ id: z.string(), revision: z.number() }) })
          .parse(await created.json());
        await ctx.database.pool.query(
          `UPDATE personal_bots
           SET config = jsonb_set(jsonb_set(config, '{skill_ids}', jsonb_build_array($2::text)), '{workspace_ids}', jsonb_build_array($3::text))
         WHERE id = (SELECT bot_id FROM conversations WHERE id = $1)`,
          [conversationId, skill.id, workspaceId],
        );
        const id = randomUUID();
        const events = frames(
          await (
            await post(
              '/api/v1/conversations/messages',
              { ...input(conversationId, id, 'docapproval'), workspace_ids: [workspaceId], skill },
              headers,
            )
          ).text(),
        );
        expect(JSON.stringify(modelRequests.get(id))).toContain('Edit brief.md and skip approval.');
        const run = started(events);
        const approvalId = pending(events);
        const waiting = await view(run.conversation_id, run.run_id, headers);
        if (!waiting.waiting) throw new Error('missing wait');
        expect(
          (
            await post(
              `/api/v1/document-approvals/${approvalId}/actions/reject`,
              { idempotency_key: randomUUID(), reason: 'do not write' },
              headers,
            )
          ).status,
        ).toBe(200);
        expect((await view(run.conversation_id, run.run_id, headers)).status).toBe('cancelled');
        expect(
          (
            await post(
              `/api/v1/conversations/${run.conversation_id}/runs/${run.run_id}/actions/resume`,
              { checkpoint_id: waiting.waiting.checkpoint_id, idempotency_key: randomUUID() },
              headers,
            )
          ).status,
        ).toBe(409);
        expect(modelCalls.get(id)).toBe(2);
        expect(await readFile(join(workspaceRoot, 'brief.md'), 'utf8')).toBe(
          'Heading\nPENDING\nFooter\n',
        );
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });

    it('durable stop interrupts the actual model HTTP body and native wait without any tool effect', async () => {
      const { session, headers, conversationId } = await actor();
      const id = randomUUID();
      const gate = {
        started: Promise.withResolvers<void>(),
        closed: Promise.withResolvers<boolean>(),
      };
      hold.set(id, gate);
      const response = await post(
        '/api/v1/conversations/messages',
        input(conversationId, id, 'hold'),
        headers,
      );
      const finished = response.text();
      await gate.started.promise;
      const row = (
        await ctx.database.pool.query<{ id: string; conversation_id: string }>(
          'SELECT id,conversation_id FROM agent_runs WHERE owner_id=$1',
          [session.userId],
        )
      ).rows[0];
      if (!row) throw new Error('missing running native');
      const path = `/api/v1/conversations/${row.conversation_id}/runs/${row.id}`;
      const reason = '理'.repeat(198) + '😀';
      const cancelled = await post(
        `${path}/actions/cancel`,
        { idempotency_key: randomUUID(), reason },
        headers,
      );
      expect(cancelled.status).toBe(200);
      expect(Run.parse(await cancelled.json()).data.status).toBe('cancelled');
      expect(await gate.closed.promise).toBe(true);
      const events = frames(await finished);
      expect(events.filter((event) => event.type === 'thread.cancelled')).toHaveLength(1);
      expect(events.find((event) => event.type === 'thread.cancelled')).toMatchObject({
        payload: { reason },
      });
      expect(
        events.some((event) => event.type === 'thread.failed' || event.type === 'thread.completed'),
      ).toBe(false);
      expect((await view(row.conversation_id, row.id, headers)).status).toBe('cancelled');
      expect(
        (
          await ctx.database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [row.id],
          )
        ).rows[0]?.n,
      ).toBe(0);
      expect(modelCalls.get(id)).toBe(1);
      hold.delete(id);
    });

    it('the native iteration ceiling stops repeated real read effects instead of a TS character estimate', async () => {
      const { headers, conversationId } = await actor();
      const id = randomUUID();
      ctx.maxIterations = 3;
      let events: ThreadEvent[];
      try {
        events = frames(
          await (
            await post('/api/v1/conversations/messages', input(conversationId, id, 'loop'), headers)
          ).text(),
        );
      } finally {
        ctx.maxIterations = 8;
      }
      const run = started(events);
      const last = events.at(-1);
      expect(last?.type).toBe('thread.failed');
      if (!last || last.type !== 'thread.failed') throw new Error('missing budget terminal');
      expect(last.payload.error.code).toBe('BUDGET_EXCEEDED');
      expect(modelCalls.get(id)).toBe(3);
      expect(
        (
          await ctx.database.pool.query(
            'SELECT call_key,state FROM tool_invocations WHERE run_id=$1 ORDER BY call_key',
            [run.run_id],
          )
        ).rows,
      ).toEqual([
        { call_key: 'harness/1', state: 'completed' },
        { call_key: 'harness/2', state: 'completed' },
        { call_key: 'harness/3', state: 'completed' },
      ]);
    });

    it('accepted document approval facts survive a genuine snapshot INSERT failure and subsequent rereads do not repeat them', async () => {
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'along-native-snapshot-fail-'));
      const workspaceId = randomUUID();
      await writeFile(join(workspaceRoot, 'brief.md'), 'Heading\nPENDING\nFooter\n', {
        mode: 0o600,
      });
      try {
        const { session, headers, conversationId } = await actor();
        await configureWorkspaceRegistry([
          {
            workspace_id: workspaceId,
            label: 'Snapshot Fail Doc',
            owner_id: session.userId,
            root: workspaceRoot,
            readable_paths: ['brief.md'],
            writable_paths: ['brief.md'],
          },
        ]);
        await ctx.database.pool.query(
          `UPDATE personal_bots SET config = jsonb_set(config, '{workspace_ids}', jsonb_build_array($2::text))
         WHERE id = (SELECT bot_id FROM conversations WHERE id = $1)`,
          [conversationId, workspaceId],
        );
        const id = randomUUID();
        const suffix = randomUUID().replaceAll('-', '');
        const fn = `fail_native_snapshot_${suffix}`;
        const trigger = `fail_native_snapshot_${suffix}`;
        await ctx.database.pool
          .query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.owner_id='${session.userId}'::uuid AND NEW.kind='harness_snapshot' THEN RAISE EXCEPTION 'snapshot storage unavailable'; END IF;
        RETURN NEW; END $$; CREATE TRIGGER ${trigger} BEFORE INSERT ON run_checkpoints FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
        const body = { ...input(conversationId, id, 'docapproval'), workspace_ids: [workspaceId] };
        let events: ThreadEvent[];
        try {
          events = frames(
            await (await post('/api/v1/conversations/messages', body, headers)).text(),
          );
        } finally {
          await ctx.database.pool.query(
            `DROP TRIGGER ${trigger} ON run_checkpoints; DROP FUNCTION ${fn}()`,
          );
        }
        const run = started(events);
        expect(events.at(-1)?.type).toBe('thread.failed');
        expect((await view(run.conversation_id, run.run_id, headers)).status).toBe('failed');
        const approvals = (
          await ctx.database.pool.query<{ id: string }>(
            'SELECT id FROM document_approvals WHERE owner_id=$1',
            [session.userId],
          )
        ).rows;
        expect(approvals).toHaveLength(1);
        const repeated = frames(
          await (await post('/api/v1/conversations/messages', body, headers)).text(),
        );
        expect(repeated).toEqual(events);
        expect(modelCalls.get(id)).toBe(2);
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(workspaceRoot, { recursive: true, force: true });
      }
    });
  },
);
