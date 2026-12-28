import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expect, it } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { z } from 'zod';
import { ConversationRunHistoryItemSchema } from '@along/contracts';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { ThreadEventSchema, type ThreadEvent } from '@along/stream-protocol';
import { dispatchBrowserRelease } from '../../src/features/conversations/public.js';
import { findModelObservation, frames, started, pending } from '../helpers/harness-consumer.js';
import {
  browserDownloadObservation,
  browserObservation,
  browserUrl,
  defineNativeSuite,
  downloadCutoff,
  downloadLabel,
  downloadTool,
  longAnswers,
  parseR3Visible,
  Run,
} from './harness-native-helpers.js';

defineNativeSuite('production native streaming, turns, and browser boundaries', (ctx) => {
  const { modelCalls, modelRequests, streams, downloadCompletionGates, actor, post, view, input } =
    ctx;

  for (const kind of ['stream', 'streamerror', 'streamcancel'] as const) {
    it(`native accepts and persists content before provider completion: ${kind}`, async () => {
      const { headers, conversationId } = await actor();
      const id = randomUUID();
      const gate = {
        release: Promise.withResolvers<void>(),
        ended: false,
        closed: Promise.withResolvers<boolean>(),
      };
      streams.set(id, gate);
      const body = input(conversationId, id, kind === 'streamcancel' ? 'stream' : kind);
      const response = await post('/api/v1/conversations/messages', body, headers);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let events: ThreadEvent[] = [];
      try {
        // Gate ordering, not a delay: provider cannot send finish/usage/DONE
        // until an accepted public delta has crossed native and the authority.
        while (!events.some((event) => event.type === 'message.delta')) {
          const next = await reader.read();
          if (next.done) throw new Error('native ended before first incremental delta');
          text += decoder.decode(next.value, { stream: true });
          events = frames(text.slice(0, text.lastIndexOf('\n') + 1));
        }
        const run = started(events);
        expect(
          events.flatMap((event) => (event.type === 'message.delta' ? [event.payload.delta] : [])),
        ).toEqual(['先回答😀']);
        expect(gate.ended).toBe(false);
        expect((await view(run.conversation_id, run.run_id, headers)).status).toBe('running');
        expect(
          (
            await ctx.database.pool.query(
              `SELECT c.payload->'payload'->>'delta' AS delta FROM run_checkpoints c
           JOIN run_attempts a ON a.id=c.attempt_id WHERE a.run_id=$1 AND c.kind='message.delta' ORDER BY c.event_seq`,
              [run.run_id],
            )
          ).rows,
        ).toEqual([{ delta: '先回答😀' }]);
        expect(
          (
            await ctx.database.pool.query(
              `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'`,
              [run.conversation_id],
            )
          ).rows,
        ).toEqual([]);
        if (kind === 'streamcancel') {
          const cancelled = await post(
            `/api/v1/conversations/${run.conversation_id}/runs/${run.run_id}/actions/cancel`,
            { idempotency_key: randomUUID() },
            headers,
          );
          expect(cancelled.status).toBe(200);
          expect(await gate.closed.promise).toBe(true);
          expect(gate.ended).toBe(false);
        } else gate.release.resolve();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          text += decoder.decode(next.value, { stream: true });
        }
        text += decoder.decode();
        const finalEvents = frames(text);
        const expected = kind === 'stream' ? '先回答😀，再完成。' : '先回答😀';
        expect(
          finalEvents
            .flatMap((event) => (event.type === 'message.delta' ? [event.payload.delta] : []))
            .join(''),
        ).toBe(expected);
        expect(finalEvents.at(-1)?.type).toBe(
          kind === 'stream'
            ? 'thread.completed'
            : kind === 'streamerror'
              ? 'thread.failed'
              : 'thread.cancelled',
        );
        if (kind === 'stream') {
          expect(
            (
              await ctx.database.pool.query(
                `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'`,
                [run.conversation_id],
              )
            ).rows,
          ).toEqual([{ content: expected }]);
        } else {
          expect(
            (
              await ctx.database.pool.query(
                `SELECT c.payload->'payload'->>'delta' AS delta FROM run_checkpoints c
                 JOIN run_attempts a ON a.id=c.attempt_id WHERE a.run_id=$1 AND c.kind='message.delta' ORDER BY c.event_seq`,
                [run.run_id],
              )
            ).rows,
          ).toEqual([{ delta: '先回答😀' }]);
        }
        expect(modelCalls.get(id)).toBe(1);
        expect(text).not.toContain('private fixture failure');
      } finally {
        gate.release.resolve();
        await reader.cancel();
        streams.delete(id);
      }
    });
  }

  for (const answer of longAnswers) {
    it(`native ${answer.kind} final answer survives public chunking and durable replay exactly`, async () => {
      const { headers, conversationId } = await actor();
      const id = randomUUID();
      const body = input(conversationId, id, answer.kind);
      const response = await post('/api/v1/conversations/messages', body, headers);
      expect(response.status).toBe(200);
      const text = await response.text();
      const events = frames(text);
      const run = started(events);
      const deltas = events.flatMap((event) =>
        event.type === 'message.delta' ? [event.payload.delta] : [],
      );
      expect(deltas.join('')).toBe(answer.content);
      expect(deltas.length).toBeGreaterThan(1);
      for (const delta of deltas) {
        expect(delta.length).toBeLessThanOrEqual(4000);
        expect(Buffer.from(delta, 'utf8').toString('utf8')).toBe(delta);
      }
      expect(events.filter((event) => event.type === 'thread.completed')).toHaveLength(1);
      expect(
        events.some((event) => event.type === 'thread.failed' || event.type === 'thread.cancelled'),
      ).toBe(false);
      expect((await view(run.conversation_id, run.run_id, headers)).status).toBe('done');
      expect(
        (
          await ctx.database.pool.query(
            `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'`,
            [run.conversation_id],
          )
        ).rows,
      ).toEqual([{ content: answer.content }]);
      const replay = await post('/api/v1/conversations/messages', body, headers);
      expect(replay.status).toBe(200);
      expect(await replay.text()).toBe(text);
      expect(modelCalls.get(id)).toBe(1);
    });
  }

  it('native observes the real owner preference and reread/repeated POST never execute again', async () => {
    const { session, headers, conversationId } = await actor();
    const id = randomUUID();
    const body = input(conversationId, id, 'read');
    const response = await post('/api/v1/conversations/messages', body, headers);
    expect(response.status).toBe(200);
    const text = await response.text();
    const events = frames(text);
    const run = started(events);
    expect(
      events
        .filter((event) => event.type === 'message.delta')
        .map((event) => event.payload.delta)
        .join(''),
    ).toBe('prefs:Europe/London');
    expect(events.at(-1)?.type).toBe('thread.completed');
    expect((await view(run.conversation_id, run.run_id, headers)).status).toBe('done');
    expect((await post('/api/v1/conversations/messages', body, headers)).status).toBe(200);
    const history = await fetch(`${ctx.base}/api/v1/conversations/${run.conversation_id}`, {
      headers,
    });
    const stored = z
      .object({ data: z.object({ events: z.array(ThreadEventSchema) }) })
      .parse(await history.json()).data.events;
    expect(stored).toEqual(events);
    expect(modelCalls.get(id)).toBe(2);
    const effects = await ctx.database.pool.query(
      'SELECT tool_id,call_key,state FROM tool_invocations WHERE owner_id=$1',
      [session.userId],
    );
    expect(effects.rows).toEqual([
      { tool_id: 'get_user_prefs', call_key: 'harness/1', state: 'completed' },
    ]);
  });

  it('new native Runs see prior visible turns, not another conversation, owner, system message or old tool calls', async () => {
    const { session, headers, conversationId } = await actor();
    const other = await actor();
    const firstId = randomUUID();
    const firstBody = input(conversationId, firstId, 'read');
    const first = frames(
      await (await post('/api/v1/conversations/messages', firstBody, headers)).text(),
    );
    const run = started(first);
    await ctx.database.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content)
       VALUES (gen_random_uuid(),$1,$3,'system','private system context'),
         (gen_random_uuid(),$2,$3,'assistant','foreign owner context')`,
      [session.userId, other.session.userId, run.conversation_id],
    );
    const secondId = randomUUID();
    const secondBody = input(run.conversation_id, secondId, 'read');
    const second = frames(
      await (await post('/api/v1/conversations/messages', secondBody, headers)).text(),
    );
    expect(second.at(-1)?.type).toBe('thread.completed');
    const secondRequest = modelRequests.get(secondId)?.[0];
    if (!secondRequest) throw new Error('missing second-turn native model request');
    expect(parseR3Visible(secondRequest.messages)).toEqual({
      summary: null,
      history: [
        { role: 'user', content: firstBody.raw_text },
        { role: 'assistant', content: 'prefs:Europe/London' },
      ],
      tail: [{ role: 'user', content: secondBody.raw_text }],
    });
    expect(JSON.stringify(secondRequest)).not.toContain('private system context');
    expect(JSON.stringify(secondRequest)).not.toContain('foreign owner context');
    const isolatedId = randomUUID();
    const isolatedBody = input(
      await createFixtureConversation(ctx.database.pool, session.userId),
      isolatedId,
      'read',
    );
    const isolated = frames(
      await (await post('/api/v1/conversations/messages', isolatedBody, headers)).text(),
    );
    expect(isolated.at(-1)?.type).toBe('thread.completed');
    expect(parseR3Visible(modelRequests.get(isolatedId)?.[0]?.messages ?? [])).toEqual({
      summary: null,
      history: [],
      tail: [{ role: 'user', content: isolatedBody.raw_text }],
    });
    const otherId = randomUUID();
    const otherBody = input(other.conversationId, otherId, 'read');
    const otherEvents = frames(
      await (await post('/api/v1/conversations/messages', otherBody, other.headers)).text(),
    );
    expect(otherEvents.at(-1)?.type).toBe('thread.completed');
    expect(parseR3Visible(modelRequests.get(otherId)?.[0]?.messages ?? [])).toEqual({
      summary: null,
      history: [],
      tail: [{ role: 'user', content: otherBody.raw_text }],
    });
    expect(
      (
        await post(
          '/api/v1/conversations/messages',
          input(run.conversation_id, randomUUID(), 'read'),
          other.headers,
        )
      ).status,
    ).toBe(403);
  });

  it('keeps granted original URLs after private reads but rejects page links and model-added parameters', async () => {
    const socketRoot = await mkdtemp(join(tmpdir(), 'along-browser-'));
    const path = join(socketRoot, 'runner.sock');
    const dispatched: unknown[] = [];
    const original = process.env.BROWSER_RUNNER_SOCKET;
    const runner = Bun.serve({
      unix: path,
      async fetch(request) {
        dispatched.push(await request.json());
        return Response.json({
          kind: 'browser_read_public_page',
          url: 'https://example.com/final',
          title: 'Example page',
          text: 'https://example.com/only-in-page',
          truncated: false,
        });
      },
    });
    process.env.BROWSER_RUNNER_SOCKET = path;
    ctx.browserRunDriver = createRunDriver(ctx.database.pool);
    try {
      for (const kind of [
        'browser',
        'browserinvented',
        'browserembedded',
        'browserdisabled',
      ] as const) {
        dispatched.length = 0;
        const { headers, conversationId } = await actor();
        if (kind !== 'browserdisabled') {
          await ctx.database.pool.query(
            `UPDATE personal_bots
             SET config = jsonb_set(config, '{tool_ids}', config->'tool_ids' || '"browser_read_public_page"'::jsonb)
             WHERE id = (SELECT bot_id FROM conversations WHERE id = $1)`,
            [conversationId],
          );
        }
        const id = randomUUID();
        const response = await post(
          '/api/v1/conversations/messages',
          {
            ...input(conversationId, id, kind),
            authorization_revision: 'delegation/1',
            raw_text: `Along chat with files v1\nnativeCase:${id}:${kind} 请读取\n${browserUrl}`,
          },
          headers,
        );
        expect(response.status).toBe(200);
        const terminal = frames(await response.text()).at(-1);
        expect(terminal).toMatchObject({
          type: 'thread.completed',
          payload: { goal_result: { status: kind === 'browser' ? 'completed' : 'blocked' } },
        });
        const calls = modelRequests.get(id) ?? [];
        expect(
          calls[0]?.tools?.some((tool) => tool.function.name === 'browser_read_public_page'),
        ).toBe(kind !== 'browserdisabled');
        if (kind !== 'browserdisabled') {
          expect(calls[1]?.tools?.map((tool) => tool.function.name)).toContain(
            'browser_read_public_page',
          );
          expect(
            calls[1]?.messages.some(
              (message) => message.role === 'tool' && message.content.includes('get_user_prefs'),
            ),
          ).toBe(true);
        }
        if (kind === 'browser' || kind === 'browserembedded') {
          expect(
            findModelObservation(calls[2]!.messages, browserObservation)?.result,
          ).toMatchObject({
            status: 'ok',
            result: { url: 'https://example.com/final' },
          });
        }
        if (kind === 'browserinvented' || kind === 'browserembedded') {
          expect(
            findModelObservation(calls.at(-1)!.messages.slice().reverse(), browserObservation)
              ?.result,
          ).toMatchObject({
            status: 'denied',
            error: { code: 'TOOL_INPUT_INVALID' },
          });
        }
        expect(dispatched).toEqual(
          kind === 'browser' || kind === 'browserembedded' ? [{ url: browserUrl }] : [],
        );
      }
    } finally {
      await ctx.browserRunDriver.shutdown();
      ctx.browserRunDriver = undefined;
      if (original === undefined) delete process.env.BROWSER_RUNNER_SOCKET;
      else process.env.BROWSER_RUNNER_SOCKET = original;
      await runner.stop(true);
      await rm(socketRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('disconnects the private release socket when its own PostgreSQL session dies before send', async () => {
    const root = await mkdtemp(join(tmpdir(), 'along-private-release-'));
    const path = join(root, 'runner.sock');
    const original = process.env.BROWSER_RUNNER_SOCKET;
    const client = await ctx.database.pool.connect();
    const arrived = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const server = createServer((_req, res) => {
      res.on('close', () => disconnected.resolve());
      arrived.resolve();
    });
    try {
      server.listen(path);
      await once(server, 'listening');
      process.env.BROWSER_RUNNER_SOCKET = path;
      await client.query('BEGIN');
      const {
        rows: [session],
      } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const release = dispatchBrowserRelease(
        client,
        { ownerId: randomUUID(), runId: randomUUID() },
        {
          op: 'release',
          human: true,
          requestId: randomUUID(),
          digest: 'c'.repeat(64),
        },
      );
      await arrived.promise;
      // Only this disposable test connection; the real server must notify pg.
      await ctx.database.pool.query('SELECT pg_terminate_backend($1)', [session!.pid]);
      const result = await release;
      await disconnected.promise;
      expect(await result.response).toEqual({ error: 'browser_runner_unavailable' });
    } finally {
      client.release(true);
      server.closeAllConnections();
      server.close();
      if (original === undefined) delete process.env.BROWSER_RUNNER_SOCKET;
      else process.env.BROWSER_RUNNER_SOCKET = original;
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    'accepted',
    'missing receipt',
    'rejected',
    'cancelled before release',
    'private cancellation',
    'Bot permission revoked before release',
    'attempt authority lost before release',
  ] as const)(
    'handles the original held browser request: %s',
    async (scenario) => {
      // Real signed API, Run lease, Harness wire and PostgreSQL; the runner's
      // Chromium and public HTTPS dispatch are exercised separately.
      const root = await mkdtemp(join(tmpdir(), 'along-interactive-'));
      const path = join(root, 'runner.sock');
      const original = process.env.BROWSER_RUNNER_SOCKET;
      const url = 'https://example.com/form';
      const origin = new URL(url).origin;
      const request = {
        requestId: randomUUID(),
        digest: 'b'.repeat(64),
        method: 'POST',
        url,
        body: 'quantity=2',
      };
      const ref = randomUUID();
      const bytes = Buffer.from('receipt for quantity=2\n');
      let held = false;
      let starts = 0;
      let releases = 0;
      let releaseCalls = 0;
      let dispatchLock: string | undefined;
      let privateView = false;
      let confirmRetirement = false;
      const releaseReceived = Promise.withResolvers<void>();
      const continueSend = Promise.withResolvers<void>();
      const siteVerdict = Promise.withResolvers<{ outcome: string; sends: number }>();
      let site: ChildProcessWithoutNullStreams | undefined;
      let lines: AsyncIterator<string> | undefined;
      async function siteReply(command?: string) {
        if (command) site!.stdin.write(command + '\n');
        const line = await lines!.next();
        if (line.done) throw new Error('TLS fixture exited before replying');
        return JSON.parse(line.value);
      }
      let handback: 'private' | 'waiting' | 'same-document' | 'needs-navigation' | 'returned' =
        'private';
      let qualified = false;
      const runner = Bun.serve({
        unix: path,
        async fetch(incoming) {
          expect(new URL(incoming.url).pathname).toBe('/interactive');
          const raw = await incoming.json();
          if (
            z
              .object({ op: z.literal('qualify') })
              .strict()
              .safeParse(raw).success
          )
            return Response.json({ qualified });
          const input = z
            .object({ op: z.string(), sessionId: z.string().uuid() })
            .passthrough()
            .parse(raw);
          const state = { state: 'model', origin };
          switch (input.op) {
            case 'start':
              starts++;
              expect(input.url).toBe(url);
              return Response.json({ ...state, result: { kind: 'action' } });
            case 'act':
              if (scenario === 'accepted' && handback !== 'returned') {
                const { type } = z.object({ type: z.string() }).parse(input.action);
                if (handback === 'private') {
                  expect(type).toBe('observe');
                  handback = 'waiting';
                  return Response.json({ error: 'human_control_active' }, { status: 409 });
                }
                if (handback === 'same-document') {
                  expect(type).toBe('observe');
                  handback = 'needs-navigation';
                  return Response.json({ error: 'private_view_active' }, { status: 409 });
                }
                expect(type).toBe('wait_for_user');
                handback = handback === 'waiting' ? 'same-document' : 'returned';
                return Response.json({ ...state, result: { kind: 'action' } });
              }
              if (held) return Response.json({ error: 'request_pending' }, { status: 409 });
              if (
                input.action &&
                typeof input.action === 'object' &&
                'type' in input.action &&
                input.action.type === 'observe'
              )
                return Response.json({
                  ...state,
                  result: {
                    kind: 'snapshot',
                    url,
                    title: 'Form',
                    text: 'Quantity 2',
                    elements: [{ ref, role: 'button', name: 'Submit' }],
                  },
                });
              // Only the observed element reference can trigger the held request.
              expect(input.action).toEqual({ type: 'click', ref });
              held = true;
              return Response.json({ ...state, pending: request });
            case 'state':
              if (privateView)
                return Response.json({ state: 'human', generation: 1, origin, pending: request });
              return Response.json({ ...state, ...(held ? { pending: request } : {}) });
            case 'release':
              releaseCalls++;
              expect(held).toBe(true);
              expect(input.requestId).toBe(request.requestId);
              expect(input.digest).toBe(request.digest);
              if (privateView) {
                expect(await siteReply('release')).toEqual({ paused: true });
                releaseReceived.resolve();
                await continueSend.promise;
                const result = await siteReply('continue');
                siteVerdict.resolve(result);
                releases += result.sends;
                return Response.json({ error: 'dispatch_unknown' }, { status: 502 });
              }
              // A cancelling transaction on a different connection must not be
              // able to retire the Run while the runner can still send bytes.
              // NOWAIT makes an early unlock observable without a sleep/race.
              if (Number(input.dispatchDeadline) > Date.now()) {
                dispatchLock = await ctx.database.pool
                  .query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE NOWAIT', [
                    input.sessionId,
                  ])
                  .then(
                    () => 'unlocked',
                    (error: { code: string }) => error.code,
                  );
              }
              releases++;
              held = false;
              // The site has already seen the original write, but its receipt was lost.
              if (scenario === 'missing receipt')
                return Response.json({ error: 'upstream_failed' }, { status: 502 });
              return Response.json({
                ...state,
                result: { kind: 'released', status: 200 },
                artifact: { name: 'receipt.txt', bytesBase64: bytes.toString('base64') },
              });
            case 'retire':
              if (!confirmRetirement) return Response.json({ error: 'busy' }, { status: 503 });
              return Response.json({
                ...state,
                result: site ? await siteReply('retire') : { retired: input.sessionId },
              });
            case 'close':
              return Response.json({ state: 'model', origin: null });
            default:
              return Response.json({ error: 'unexpected_op' }, { status: 422 });
          }
        },
      });
      process.env.BROWSER_RUNNER_SOCKET = path;
      ctx.browserRunDriver = createRunDriver(ctx.database.pool);
      const marker = randomUUID();
      const triggerTag = marker.replace(/-/gu, '_');
      const revokesDuringRelease =
        scenario === 'Bot permission revoked before release' ||
        scenario === 'attempt authority lost before release';
      try {
        const owner = await actor();
        const foreign = await actor();
        const { conversationId, headers } = owner;
        const body = {
          ...input(conversationId, marker, 'interactive'),
          authorization_revision: 'delegation/1',
          browser_use: { url },
        };
        expect((await post('/api/v1/conversations/messages', body, headers)).status).toBe(403);
        expect(starts).toBe(0);
        await ctx.database.pool.query(
          `UPDATE personal_bots SET config=jsonb_set(config,'{tool_ids}','["browser_use"]')
          WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
          [conversationId],
        );
        const capability = async () => {
          const me = await fetch(`${ctx.base}/api/v1/me`, { headers });
          expect(me.status).toBe(200);
          return z
            .object({ data: z.object({ interactive_browser_enabled: z.literal(true).optional() }) })
            .parse(await me.json()).data.interactive_browser_enabled;
        };
        expect(await capability()).toBeUndefined();
        expect((await post('/api/v1/conversations/messages', body, headers)).status).toBe(503);
        expect(starts).toBe(0);
        qualified = true;
        expect(await capability()).toBe(true);
        const initial = await post('/api/v1/conversations/messages', body, headers);
        expect(initial.status).toBe(200);
        const events = frames(await initial.text());
        const { run_id: runId } = started(events);
        expect(pending(events)).toBe(request.requestId);
        const waiting = await view(conversationId, runId, headers);
        expect(waiting).toMatchObject({
          browser_use: true,
          status: 'suspended_approval',
          waiting: { approval_id: request.requestId, approval_kind: 'browser' },
        });
        expect(
          modelRequests
            .get(marker)?.[0]
            ?.tools?.map(({ function: tool }) => tool.name)
            .sort(),
        ).toEqual(['browser_use', 'finish_goal']);
        const browserPath = `/api/v1/conversations/runs/${runId}/browser`;
        const resumePath = `/api/v1/conversations/${conversationId}/runs/${runId}/actions/resume`;
        const resume = {
          checkpoint_id: waiting.waiting!.checkpoint_id,
          idempotency_key: randomUUID(),
        };
        expect((await post(resumePath, resume, headers)).status).toBe(409);
        const decision = {
          op: 'decide',
          requestId: request.requestId,
          digest: request.digest,
          decision: 'approve',
        };
        if (scenario === 'private cancellation') {
          privateView = true;
          const script = fileURLToPath(
            new URL('../../../browser-runner/test/retirement-site.mjs', import.meta.url),
          );
          site = spawn('node', [script, root, runId], { stdio: 'pipe' });
          lines = createInterface({ input: site.stdout })[Symbol.asyncIterator]();
          expect(await siteReply()).toEqual({ ready: true });
          const cancelPath = `/api/v1/conversations/${conversationId}/runs/${runId}/actions/cancel`;
          const cancel = { idempotency_key: randomUUID() };
          expect((await post(cancelPath, cancel, headers)).status).toBe(409);
          expect((await view(conversationId, runId, headers)).status).toBe('suspended_approval');
          const releasing = post(browserPath, decision, headers);
          try {
            await releaseReceived.promise;
            // Only the live private-release transaction in this isolated database
            // holds the Run table's row-share lock. Kill exactly its backend.
            const { rows } = await ctx.database.pool.query<{ pid: number }>(
              `SELECT DISTINCT pid FROM pg_locks
                WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
                  AND relation = 'agent_runs'::regclass
                  AND mode = 'RowShareLock' AND granted AND pid <> pg_backend_pid()`,
            );
            expect(rows).toHaveLength(1);
            await ctx.database.pool.query('SELECT pg_terminate_backend($1)', [rows[0]!.pid]);
            confirmRetirement = true;
            expect((await post(cancelPath, cancel, headers)).status).toBe(200);
          } finally {
            continueSend.resolve();
          }
          expect(await siteVerdict.promise).toEqual({ outcome: 'retired', sends: 0 });
          expect((await releasing).ok).toBe(false);
          expect(releases).toBe(0);
          expect(await view(conversationId, runId, headers)).toMatchObject({
            status: 'cancelled',
            goal_result: {
              status: 'cancelled',
              outcomes: [{ status: 'unknown', receipt_refs: [] }],
            },
          });
          return;
        }
        const tampered = await post(browserPath, { ...decision, digest: 'c'.repeat(64) }, headers);
        expect(tampered.ok).toBe(false);
        expect((await post(browserPath, decision, foreign.headers)).ok).toBe(false);
        expect(releases).toBe(0);
        const callsBeforeResume = modelCalls.get(marker) ?? 0;
        if (scenario === 'rejected') {
          expect((await post(browserPath, { ...decision, decision: 'deny' }, headers)).ok).toBe(
            true,
          );
          const resumed = await post(resumePath, resume, headers);
          expect(resumed.status).toBe(200);
          const terminal = frames(await resumed.text()).at(-1);
          expect(terminal).toMatchObject({
            type: 'thread.failed',
            payload: { error: { code: 'APPROVAL_rejected' } },
          });
          expect(modelCalls.get(marker)).toBe(callsBeforeResume);
          expect(releaseCalls).toBe(0);
          expect(releases).toBe(0);
          const { rows: facts } = await ctx.database.pool.query(
            'SELECT release_invocation_id FROM browser_use_approvals WHERE approval_id=$1',
            [request.requestId],
          );
          expect(facts).toEqual([{ release_invocation_id: null }]);
          return;
        }
        // Concurrent duplicate approve clicks on the same pending request: only one succeeds.
        const approvals = await Promise.all([
          post(browserPath, decision, headers),
          post(browserPath, decision, headers),
        ]);
        expect(approvals.map(({ ok }) => ok).sort()).toEqual([false, true]);
        expect(releases).toBe(0);
        if (scenario === 'cancelled before release') {
          confirmRetirement = true;
          const cancelPath = `/api/v1/conversations/${conversationId}/runs/${runId}/actions/cancel`;
          expect((await post(cancelPath, { idempotency_key: randomUUID() }, headers)).status).toBe(
            200,
          );
          expect((await post(resumePath, resume, headers)).status).toBe(409);
          expect(releaseCalls).toBe(0);
          expect(releases).toBe(0);
          const { rows: facts } = await ctx.database.pool.query(
            'SELECT release_invocation_id FROM browser_use_approvals WHERE approval_id=$1',
            [request.requestId],
          );
          expect(facts).toEqual([{ release_invocation_id: null }]);
          return;
        }
        if (revokesDuringRelease) {
          // Runtime dispatches direct release without a prior model turn; trigger
          // revocation or lease fencing immediately after the release invocation is
          // reserved, before invokeBrowserUse/claimBrowserRelease executes.
          const waitingAttemptId = waiting.attempt_id;
          const mutationSql =
            scenario === 'Bot permission revoked before release'
              ? `UPDATE personal_bots
                   SET config = jsonb_set(config, '{tool_ids}', (config->'tool_ids') - 'browser_use')
                 WHERE id = (SELECT bot_id FROM conversations WHERE id = NEW.conversation_id)
                   AND config->'tool_ids' ? 'browser_use';`
              : `UPDATE run_attempts
                   SET lease_token = gen_random_uuid()
                 WHERE id = NEW.first_attempt_id AND status = 'running';`;
          await ctx.database.pool.query(`
            CREATE FUNCTION revoke_before_release_${triggerTag}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              ${mutationSql}
              RETURN NEW;
            END $$;
            CREATE TRIGGER revoke_before_release_${triggerTag}
            AFTER INSERT ON tool_invocations
            FOR EACH ROW WHEN (
              NEW.run_id = '${runId}'::uuid
              AND NEW.tool_id = 'browser_use'
              AND NEW.first_attempt_id <> '${waitingAttemptId}'::uuid
            ) EXECUTE FUNCTION revoke_before_release_${triggerTag}();
          `);
          const resumed = await post(resumePath, resume, headers);
          expect(resumed.status).toBe(200);
          const resumedEvents = frames(await resumed.text());
          const terminal = resumedEvents.at(-1);
          const detail = await view(conversationId, runId, headers);
          if (scenario === 'attempt authority lost before release') {
            expect(terminal).toMatchObject({
              type: 'thread.failed',
              payload: { error: { code: 'HARNESS_UNAVAILABLE' } },
            });
            expect(detail.status).toBe('failed');
            const { rows } = await ctx.database.pool.query<{ status: string }>(
              `SELECT a.status FROM run_attempts a
               JOIN idempotency_keys r ON r.scope='harness_resume' AND (r.payload->>'attempt_id')=a.id::text
               WHERE (r.payload->>'run_id')=$1::text AND (r.payload->>'checkpoint_id')=$2::text`,
              [runId, resume.checkpoint_id],
            );
            expect(rows).toEqual([{ status: 'fenced_out' }]);
          } else {
            expect(terminal).toMatchObject({
              type: 'thread.failed',
              payload: { error: { code: 'TOOL_DENIED' } },
            });
            expect(detail.goal_result?.status).toBe('blocked');
          }
          expect(modelCalls.get(marker)).toBe(callsBeforeResume);
          expect(releaseCalls).toBe(0);

          // The old key can only replay committed events, never rerun the model
          // or consume the held request. A fresh key cannot reuse the checkpoint.
          const replay = await post(resumePath, resume, headers);
          expect(replay.status).toBe(200);
          expect(frames(await replay.text())).toEqual(resumedEvents);
          expect(
            (await post(resumePath, { ...resume, idempotency_key: randomUUID() }, headers)).status,
          ).toBe(409);
          expect(modelCalls.get(marker)).toBe(callsBeforeResume);
          expect(releaseCalls).toBe(0);
          expect(releases).toBe(0);
          const state = await fetch(`${ctx.base}${browserPath}`, { headers });
          expect(state.status).toBe(200);
          expect(await state.json()).toMatchObject({ data: { files: [] } });
          const { rows: facts } = await ctx.database.pool.query(
            `SELECT a.release_invocation_id, (
               SELECT count(*)::int FROM browser_use_artifacts f
               JOIN tool_invocations i ON i.invocation_id=f.invocation_id WHERE i.run_id=$1
             ) AS files
             FROM browser_use_approvals a WHERE a.approval_id=$2`,
            [runId, request.requestId],
          );
          expect(facts).toEqual([{ release_invocation_id: null, files: 0 }]);
          return;
        }
        const attempts = await Promise.all([
          post(resumePath, resume, headers),
          post(resumePath, { ...resume, idempotency_key: randomUUID() }, headers),
        ]);
        expect(attempts.map(({ status }) => status).sort()).toEqual([200, 409]);
        const terminal = frames(await attempts.find(({ ok }) => ok)!.text()).at(-1);
        expect(starts).toBe(1);
        expect(releaseCalls).toBe(1);
        expect(releases).toBe(1);
        expect(dispatchLock).toBe('55P03');
        if (scenario === 'missing receipt') {
          expect(modelCalls.get(marker)).toBe(callsBeforeResume);
          expect(terminal).toMatchObject({ type: 'thread.failed' });
          expect(await view(conversationId, runId, headers)).toMatchObject({
            status: 'failed',
            goal_result: { status: 'unknown' },
          });
          const state = await fetch(`${ctx.base}${browserPath}`, { headers });
          expect(((await state.json()) as { data: { files: unknown[] } }).data.files).toEqual([]);
          expect(
            (await post(resumePath, { ...resume, idempotency_key: randomUUID() }, headers)).status,
          ).toBe(409);
          expect(releases).toBe(1);
          return;
        }
        // Only 1 post-resume model call (finish_goal after runtime's direct release): 0 turns spent generating release.
        expect(modelCalls.get(marker)).toBe(callsBeforeResume + 1);
        expect(terminal).toMatchObject({
          type: 'thread.completed',
          payload: { goal_result: { status: 'completed' } },
        });
        expect<string>(handback).toBe('returned');
        const finished = await fetch(`${ctx.base}${browserPath}`, { headers });
        const { data } = z
          .object({
            data: z.object({
              files: z
                .array(z.object({ id: z.string().uuid(), name: z.literal('receipt.txt') }))
                .length(1),
            }),
          })
          .parse(await finished.json());
        const artifactPath = `${ctx.base}${browserPath}/files/${data.files[0]!.id}`;
        for (let retrieval = 0; retrieval < 2; retrieval++) {
          const attachment = await fetch(artifactPath, { headers });
          expect(attachment.headers.get('content-disposition')).toMatch(/^attachment;/u);
          expect(Buffer.from(await attachment.arrayBuffer())).toEqual(bytes);
        }
        expect((await fetch(artifactPath, { headers: foreign.headers })).ok).toBe(false);
        expect(releases).toBe(1);
      } finally {
        if (revokesDuringRelease) {
          await ctx.database.pool
            .query(
              `DROP TRIGGER IF EXISTS revoke_before_release_${triggerTag} ON tool_invocations;
               DROP FUNCTION IF EXISTS revoke_before_release_${triggerTag}();`,
            )
            .catch(() => undefined);
        }
        site?.stdin.end();
        await ctx.browserRunDriver.shutdown();
        ctx.browserRunDriver = undefined;
        if (original === undefined) delete process.env.BROWSER_RUNNER_SOCKET;
        else process.env.BROWSER_RUNNER_SOCKET = original;
        await runner.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('accepts a bounded CSV report once and serves it only to its owner', async () => {
    const socketRoot = await mkdtemp(join(tmpdir(), 'along-download-'));
    const path = join(socketRoot, 'runner.sock');
    const original = process.env.BROWSER_RUNNER_SOCKET;
    const source_url = 'https://example.com/weekly';
    const csv =
      'task_id,title,owner,due_date,status\n1,Private report item,Li,2026-11-28,todo\n2,Done,Li,2026-11-28,done\n';
    let dispatched = 0;
    let scenario = '';
    let requestedUrl = '';
    let entered = Promise.withResolvers<void>();
    let release = Promise.withResolvers<void>();
    const runner = Bun.serve({
      unix: path,
      async fetch(request) {
        expect(new URL(request.url).pathname).toBe('/download');
        expect(await request.json()).toEqual({ url: requestedUrl, label: downloadLabel });
        dispatched++;
        if (scenario === 'downloadambiguous')
          return Response.json({ error: 'download_link_ambiguous' }, { status: 422 });
        if (scenario === 'downloadtimeout')
          return Response.json({ error: 'timed_out' }, { status: 504 });
        if (['downloadrevoked', 'downloadcancelled', 'downloadlostlease'].includes(scenario)) {
          entered.resolve();
          await release.promise;
        }
        const payload =
          scenario === 'downloadinvalid'
            ? 'not tasks\n'
            : scenario === 'downloadlarge'
              ? 'x'.repeat(1024 * 1024 + 1)
              : csv;
        return new Response(payload, {
          headers: {
            'content-type': 'text/csv',
            'x-page-url': source_url,
            'x-download-url': `${source_url}/tasks.csv`,
          },
        });
      },
    });
    process.env.BROWSER_RUNNER_SOCKET = path;
    ctx.browserRunDriver = createRunDriver(ctx.database.pool);
    try {
      const foreign = await actor();
      for (const test of [
        { kind: 'downloadok', code: null, request: true },
        { kind: 'downloadwrong', code: 'TOOL_INPUT_INVALID', request: false },
        { kind: 'downloadwrongurl', code: 'TOOL_INPUT_INVALID', request: false },
        { kind: 'downloadmissing', code: null, request: false },
        { kind: 'downloadnegative', code: null, request: false },
        { kind: 'downloadquoted', code: null, request: false },
        { kind: 'downloadexample', code: null, request: false },
        { kind: 'downloadquotedurl', code: null, request: false },
        { kind: 'downloadconflict', code: null, request: false },
        { kind: 'downloadreadgrant', code: null, request: false },
        { kind: 'downloadambiguous', code: 'DOWNLOAD_LINK_AMBIGUOUS', request: true },
        { kind: 'downloadinvalid', code: 'DOWNLOAD_INVALID_CSV', request: true },
        { kind: 'downloadlarge', code: 'DOWNLOAD_TOO_LARGE', request: true },
        { kind: 'downloadtimeout', code: 'DOWNLOAD_TIMEOUT', request: true },
        { kind: 'downloadrevoked', code: 'TOOL_FORBIDDEN', request: true },
        { kind: 'downloadcancelled', code: null, request: true },
        { kind: 'downloadlostlease', code: null, request: true },
        { kind: 'downloadacceptedfirst', code: null, request: true },
        { kind: 'downloadreceiptfailure', code: null, request: true },
      ]) {
        scenario = test.kind;
        entered = Promise.withResolvers<void>();
        release = Promise.withResolvers<void>();
        const { conversationId, headers, session } = await actor();
        const grant = test.kind === 'downloadreadgrant' ? 'browser_read_public_page' : downloadTool;
        await ctx.database.pool.query(
          `UPDATE personal_bots SET config=jsonb_set(config, '{tool_ids}', config->'tool_ids' || to_jsonb($2::text))
            WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
          [conversationId, grant],
        );
        if (test.kind === 'downloadreceiptfailure') {
          // nextval survives rollback, proving the receipt write saw the pending report.
          await ctx.database.pool.query(`
            CREATE SEQUENCE browser_receipt_failure_hits;
            CREATE FUNCTION fail_browser_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF EXISTS (
                SELECT 1 FROM browser_reports
                WHERE run_id=NEW.run_id AND invocation_id=NEW.invocation_id
                  AND markdown IS NOT NULL AND metadata IS NOT NULL
              ) THEN
                PERFORM nextval('browser_receipt_failure_hits');
              END IF;
              RAISE EXCEPTION 'injected browser receipt write failure';
            END $$;
            CREATE TRIGGER fail_browser_receipt BEFORE UPDATE OF accepted_result ON tool_invocations
            FOR EACH ROW WHEN (
              NEW.conversation_id='${conversationId}'::uuid AND NEW.tool_id='${downloadTool}'
              AND NEW.accepted_result->>'status'='ok'
            ) EXECUTE FUNCTION fail_browser_receipt();
          `);
        }
        const id = randomUUID();
        requestedUrl = `${browserUrl}/nativeCase:${id}:${test.kind}`;
        const direct =
          test.kind === 'downloadacceptedfirst'
            ? `打开 ${requestedUrl}，点击『${downloadLabel}』，截至 ${downloadCutoff} 统计逾期`
            : `请打开 <${requestedUrl}>，点击「${downloadLabel}」，按 ${downloadCutoff} 统计逾期，给我一份报告。`;
        const prompt =
          test.kind === 'downloadnegative'
            ? `请打开 <${requestedUrl}>，不要点击「${downloadLabel}」，按 ${downloadCutoff} 统计逾期。`
            : test.kind === 'downloadquoted'
              ? `请翻译“${direct}”`
              : test.kind === 'downloadexample'
                ? `例如：${direct}`
                : test.kind === 'downloadquotedurl'
                  ? `请打开 “${requestedUrl}”，点击「${downloadLabel}」，按 ${downloadCutoff} 统计逾期。`
                  : test.kind === 'downloadconflict'
                    ? `${direct} 或改按 2026-12-02。`
                    : test.kind === 'downloadmissing'
                      ? `请打开 <${requestedUrl}>，点击「${downloadLabel}」，统计逾期。`
                      : direct;
        const acceptFirst =
          test.kind === 'downloadacceptedfirst'
            ? { observed: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
            : undefined;
        if (acceptFirst) downloadCompletionGates.set(id, acceptFirst);
        const message = {
          ...input(conversationId, id, test.kind),
          authorization_revision: 'delegation/1',
          raw_text: prompt,
        };
        const before = dispatched;
        const response = await post('/api/v1/conversations/messages', message, headers);
        expect(response.status).toBe(200);
        const completed = response.text();
        if (test.kind === 'downloadlostlease') {
          await entered.promise;
          await ctx.database.pool.query(
            `UPDATE run_attempts SET lease_token=$2
              WHERE run_id=(SELECT id FROM agent_runs WHERE conversation_id=$1)`,
            [conversationId, randomUUID()],
          );
          release.resolve();
        }
        if (test.kind === 'downloadrevoked') {
          await entered.promise;
          await ctx.database.pool.query(
            `UPDATE personal_bots SET config=jsonb_set(config, '{tool_ids}', (config->'tool_ids') - $2::text)
              WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
            [conversationId, downloadTool],
          );
          release.resolve();
        }
        if (test.kind === 'downloadcancelled' || acceptFirst) {
          await (acceptFirst?.observed.promise ?? entered.promise);
          const { rows } = await ctx.database.pool.query<{ id: string }>(
            'SELECT id FROM agent_runs WHERE conversation_id=$1',
            [conversationId],
          );
          const cancelled = await post(
            `/api/v1/conversations/${conversationId}/runs/${rows[0]!.id}/actions/cancel`,
            { idempotency_key: randomUUID() },
            headers,
          );
          const cancelledRun = Run.parse(await cancelled.json()).data;
          expect(cancelledRun.status).toBe('cancelled');
          if (acceptFirst) {
            expect(cancelledRun.browser_report).toEqual({
              source_url,
              cutoff: downloadCutoff,
              total: 2,
              overdue: 1,
            });
          } else expect(cancelledRun.browser_report).toBeUndefined();
          release.resolve();
          acceptFirst?.release.resolve();
          downloadCompletionGates.delete(id);
        }
        const events = frames(await completed);
        const runId = started(events).run_id;
        const requests = modelRequests.get(id)!;
        const toolNames = requests[0]?.tools?.map((tool) => tool.function.name) ?? [];
        expect(toolNames.includes(downloadTool)).toBe(
          test.request || test.kind === 'downloadwrong' || test.kind === 'downloadwrongurl',
        );
        expect(toolNames.filter((name) => name !== 'finish_goal' && name !== downloadTool)).toEqual(
          [],
        );
        expect(dispatched - before).toBe(Number(test.request));
        if (test.code && test.kind !== 'downloadrevoked') {
          expect(
            findModelObservation(requests[1]!.messages, browserDownloadObservation)?.result,
          ).toMatchObject({ error: { code: test.code } });
        }
        const attachmentPath = `${ctx.base}/api/v1/conversations/runs/${runId}/browser-report`;
        const currentPath = `${ctx.base}/api/v1/conversations/${conversationId}/runs/${runId}`;
        const historyPath = `${ctx.base}/api/v1/conversations/${conversationId}/runs?run_id=${runId}`;
        const attachment = await fetch(attachmentPath, { headers });
        const detail = await view(conversationId, runId, headers);
        const history = await fetch(historyPath, { headers });
        const parsedHistory = z
          .object({ data: z.object({ items: z.array(ConversationRunHistoryItemSchema) }) })
          .parse(await history.json());
        // A report and successful receipt are one committed fact, even when
        // cancellation or Bot revocation denies the in-flight invocation.
        const { rows: facts } = await ctx.database.pool.query<{
          metadata: unknown;
          receipt: unknown;
          markdown: string | null;
          invocation_id: string;
        }>(
          `SELECT report.metadata, report.markdown, i.accepted_result AS receipt, i.invocation_id
             FROM tool_invocations i LEFT JOIN browser_reports report
               ON report.run_id=i.run_id AND report.invocation_id=i.invocation_id
             WHERE i.run_id=$1 AND i.tool_id=$2`,
          [runId, downloadTool],
        );
        if (test.kind !== 'downloadok' && !acceptFirst) {
          expect(attachment.status).toBe(404);
          expect(detail.browser_report).toBeUndefined();
          expect(parsedHistory.data.items[0]?.browser_report).toBeUndefined();
          if (test.kind === 'downloadreceiptfailure') {
            expect(events.at(-1)?.type).toBe('thread.failed');
            expect(detail.status).toBe('failed');
            expect(facts).toEqual([
              { metadata: null, receipt: null, markdown: null, invocation_id: expect.any(String) },
            ]);
            expect(
              (
                await ctx.database.pool.query(
                  'SELECT last_value, is_called FROM browser_receipt_failure_hits',
                )
              ).rows,
            ).toEqual([{ last_value: '1', is_called: true }]);
            const replay = frames(
              await (await post('/api/v1/conversations/messages', message, headers)).text(),
            );
            expect(replay).toEqual(events);
            expect(dispatched - before).toBe(1);
          }
          expect(facts.every((fact) => fact.markdown === null && fact.metadata === null)).toBe(
            true,
          );
          expect(
            facts.some(
              (fact) =>
                browserDownloadObservation.shape.result.safeParse(fact.receipt).data?.status ===
                'ok',
            ),
          ).toBe(false);
          if (test.request) {
            const permit = await ctx.database.pool.query(
              'SELECT invocation_id FROM browser_reports WHERE run_id=$1 AND markdown IS NULL',
              [runId],
            );
            expect(permit.rowCount).toBe(1);
          }
          if (['downloadrevoked', 'downloadcancelled', 'downloadlostlease'].includes(test.kind)) {
            await (await post('/api/v1/conversations/messages', message, headers)).text();
            expect(dispatched - before).toBe(1);
          }
          continue;
        }
        const observation = findModelObservation(requests[1]!.messages, browserDownloadObservation);
        if (!observation) throw new Error('expected accepted browser report observation');
        const metadata = { source_url, cutoff: downloadCutoff, total: 2, overdue: 1 };
        expect(observation.result).toEqual({
          status: 'ok',
          result: { kind: downloadTool, run_id: runId, ...metadata },
        });
        expect(JSON.stringify(requests[1]!.messages)).not.toContain('Private report item');
        expect(detail.browser_report).toEqual(metadata);
        expect(facts).toEqual([
          {
            metadata,
            markdown: expect.any(String),
            receipt: observation.result,
            invocation_id: observation.invocation_id,
          },
        ]);
        const { rows: bindings } = await ctx.database.pool.query(
          `SELECT input_message_id, frozen_context->'browserDownload' AS grant
             FROM agent_runs WHERE id=$1`,
          [runId],
        );
        expect(bindings[0]?.grant).toEqual({
          input_message_id: bindings[0]?.input_message_id,
          args: { url: requestedUrl, label: downloadLabel, cutoff: downloadCutoff },
        });
        expect(parsedHistory.data.items[0]?.browser_report).toEqual(metadata);
        expect(attachment.status).toBe(200);
        expect(attachment.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
        expect(attachment.headers.get('content-disposition')).toBe(
          `attachment; filename="task-report-${runId}.md"`,
        );
        const markdown = await attachment.text();
        expect(markdown).toContain(source_url);
        expect(markdown).toContain(downloadCutoff);
        expect(facts[0]?.markdown).toBe(markdown);
        expect(markdown).toContain('共 2 条任务，其中 1 条逾期');
        expect(markdown).toContain('Private report item');
        expect((await fetch(attachmentPath, { headers: foreign.headers })).status).toBe(404);
        for (const url of [currentPath, historyPath]) {
          expect([403, 404]).toContain((await fetch(url, { headers: foreign.headers })).status);
        }
        await ctx.database.pool.query(
          `UPDATE personal_bots SET config=jsonb_set(config, '{tool_ids}', (config->'tool_ids') - $2::text)
            WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
          [conversationId, downloadTool],
        );
        await (await post('/api/v1/conversations/messages', message, headers)).text();
        expect(dispatched - before).toBe(1);
        expect(await (await fetch(attachmentPath, { headers })).text()).toBe(markdown);
        expect((await view(conversationId, runId, headers)).browser_report).toEqual(metadata);
        await ctx.database.pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [
          session.sessionId,
        ]);
        for (const url of [attachmentPath, currentPath, historyPath]) {
          expect((await fetch(url, { headers })).status).toBe(401);
        }
      }
    } finally {
      release.resolve();
      for (const gate of downloadCompletionGates.values()) gate.release.resolve();
      downloadCompletionGates.clear();
      await ctx.browserRunDriver.shutdown();
      ctx.browserRunDriver = undefined;
      if (original === undefined) delete process.env.BROWSER_RUNNER_SOCKET;
      else process.env.BROWSER_RUNNER_SOCKET = original;
      await runner.stop(true);
      await rm(socketRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
