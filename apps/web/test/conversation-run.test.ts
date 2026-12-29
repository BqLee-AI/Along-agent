import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { ThreadEventSchema, type ThreadEvent } from '@along/stream-protocol';
import type { GoalResult, RunView } from '@along/contracts';
import { NextRequest } from 'next/server';
import {
  collectRunTranscripts,
  consumeThreadStream,
  followRunEvents,
  mergeThreadEvents,
  postCompact,
  postRunStream,
  requestUserPause,
  userPauseCanContinue,
} from '../src/features/conversations/model/conversation-run';
import { readEnvelope } from '../src/shared/http/client';
import type { GET as ProxyGet } from '../src/app/api/[...path]/route';
import { MeSchema } from '../src/shared/session/identity';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const cid = '11111111-1111-4111-8111-111111111111';
const rid = '22222222-2222-4222-8222-222222222222';
const defaultGoalResult: GoalResult = {
  status: 'completed',
  outcomes: [{ description: '完成任务', status: 'achieved', receipt_refs: [] }],
  clarification: null,
  answer: '已完成',
};

function event(
  seq: number,
  type: ThreadEvent['type'],
  payload: Record<string, unknown> = {},
): ThreadEvent {
  const fields =
    type === 'thread.started'
      ? {
          stream_protocol_version: 'v2',
          ruleset_id: 'rules-v1',
          tzdb_version: '2026a',
          authorization_revision: 'delegation/1',
          execution_lifecycle: 'request-bound',
          ...payload,
        }
      : type === 'approval_required'
        ? { card_id: 'card-1', presentation_hash: 'frozen-presentation', ...payload }
        : type === 'thread.completed'
          ? { approval_id: null, goal_result: defaultGoalResult, ...payload }
          : type === 'thread.failed' || type === 'thread.cancelled'
            ? { goal_result: defaultGoalResult, ...payload }
            : payload;
  return ThreadEventSchema.parse({
    protocol_version: 'v2',
    seq,
    type,
    payload: { conversation_id: cid, run_id: rid, ...fields },
    request_id: 'request-1',
  });
}

const sseLine = (e: ThreadEvent) => `data: ${JSON.stringify(e)}\n\n`;
const req = (path: string, init?: { signal?: AbortSignal }) =>
  new NextRequest(`http://web.test/api/${path}`, init);

describe('compact, user pause, and continue contracts', () => {
  it.each([
    {
      receipt: { status: 'published' as const, summary_id: rid, revision: 1, covered_count: 4 },
      csrf: 'csrf' as string | null,
    },
    {
      receipt: {
        status: 'no_content' as const,
        summary_id: null,
        revision: null,
        covered_count: 0,
      },
      csrf: null,
    },
  ])('posts compact and parses $receipt.status receipt', async ({ receipt, csrf }) => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchAction = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return okEnvelope(receipt, { requestId: 'req' });
    }) as typeof fetch;
    expect(await postCompact(cid, csrf, new AbortController().signal, fetchAction)).toEqual(
      receipt,
    );
    expect(calls[0]?.url).toBe(`/api/v1/conversations/${cid}/actions/compact`);
    expect(calls[0]?.init?.body).toBe('{}');
    if (csrf) expect(calls[0]?.init?.headers).toMatchObject({ 'x-csrf-token': csrf });
  });

  it('posts user pause & continue with idempotency key, surfaces 409, and guards userPauseCanContinue', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const sig = new AbortController().signal;
    const pauseFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return okEnvelope({ status: 'pending', pause_id: rid }, { requestId: 'request-1' });
    }) as typeof fetch;
    expect(await requestUserPause(cid, rid, cid, 'csrf', sig, pauseFetch)).toEqual({
      status: 'pending',
      pause_id: rid,
    });
    expect(calls[0]?.url).toBe(`/api/v1/conversations/${cid}/runs/${rid}/actions/pause`);
    expect(calls[0]?.init?.headers).toEqual({
      'content-type': 'application/json',
      'idempotency-key': cid,
      'x-csrf-token': 'csrf',
    });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ reason: 'user', purpose: 'none' });

    const continueCalls: Array<{ url: string; init?: RequestInit }> = [];
    const resp = await postRunStream(
      `/api/v1/conversations/${cid}/runs/${rid}/actions/continue`,
      { pause_id: rid },
      'csrf',
      sig,
      cid,
      (async (url: string | URL | Request, init?: RequestInit) => {
        continueCalls.push({ url: String(url), init });
        return new Response(sseLine(event(1, 'thread.completed')));
      }) as typeof fetch,
    );
    const received: ThreadEvent[] = [];
    await consumeThreadStream(resp, (v) => received.push(v));
    expect(received.map((v) => v.type)).toEqual(['thread.completed']);
    expect(continueCalls[0]?.init?.headers).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'Idempotency-Key': cid,
      'x-csrf-token': 'csrf',
    });

    await expect(
      requestUserPause(cid, rid, cid, null, sig, (async () =>
        errorEnvelope(409, 'CONFLICT', 'pause unavailable')) as unknown as typeof fetch),
    ).rejects.toThrow('pause unavailable');

    // Read-only followRunEvents stops on paused without posting continue
    const followCalls: Array<{ method?: string; url: string }> = [];
    await followRunEvents({
      conversationId: cid,
      runId: rid,
      signal: sig,
      cursor: () => 0,
      onEvent: () => {},
      readStatus: async () => 'paused',
      fetchEvents: async (url, init) => {
        followCalls.push({ method: init.method, url: String(url) });
        return new Response('');
      },
    });
    expect(followCalls).toHaveLength(1);
    expect(followCalls[0]?.method).toBe('GET');

    const baseRun = {
      status: 'paused',
      pause: { pause_id: rid, status: 'paused', reason: 'user', purpose: 'none' },
    } as RunView;
    expect(userPauseCanContinue(baseRun)).toBe(true);
    expect(userPauseCanContinue({ ...baseRun, can_continue: true })).toBe(true);
    expect(userPauseCanContinue({ ...baseRun, can_continue: false })).toBe(false);
    expect(userPauseCanContinue({ ...baseRun, status: 'running' })).toBe(false);
    expect(userPauseCanContinue({ ...baseRun, status: 'suspended_approval', pause: null })).toBe(
      false,
    );
    expect(
      userPauseCanContinue({ ...baseRun, pause: { ...baseRun.pause!, status: 'pending' } }),
    ).toBe(false);
    expect(userPauseCanContinue(null)).toBe(false);
  });
});

describe('SSE stream consumption, reconnection, deduplication, and v2 lifecycle', () => {
  it('reconnects with GET + after_seq without duplicating deltas, bounds mismatched-run retries, and stops on 403 or abort', async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const accepted: ThreadEvent[] = [];
    const pages = [
      [event(1, 'thread.started'), event(4, 'message.delta', { delta: '继续' })],
      [event(4, 'message.delta', { delta: '继续' }), event(7, 'thread.completed')],
    ];
    await followRunEvents({
      conversationId: cid,
      runId: rid,
      signal: new AbortController().signal,
      cursor: () => accepted.at(-1)?.seq ?? 0,
      onEvent: (v) => accepted.push(v),
      readStatus: async () => (calls.length === 1 ? 'running' : 'done'),
      retryDelay: 0,
      fetchEvents: async (url, init) => {
        calls.push({ url: String(url), method: init?.method });
        return new Response(pages[calls.length - 1]!.map(sseLine).join(''));
      },
    });
    expect(
      calls.map((c) => new URL(c.url, 'http://web.test').searchParams.get('after_seq')),
    ).toEqual(['0', '4']);
    expect(accepted.map((v) => v.seq)).toEqual([1, 4, 7]);

    // Mismatched run_id bounded to 3 retries
    let mismatchCalls = 0;
    await expect(
      followRunEvents({
        conversationId: cid,
        runId: rid,
        signal: new AbortController().signal,
        cursor: () => 0,
        onEvent: () => {},
        readStatus: async () => 'running',
        retryDelay: 0,
        fetchEvents: async () => {
          mismatchCalls++;
          return new Response(sseLine(event(1, 'thread.started', { run_id: cid })));
        },
      }),
    ).rejects.toThrow('订阅事件与指定会话 / Run 不匹配');
    expect(mismatchCalls).toBe(3);

    // 403 stops immediately; abort during readStatus stops reconnect
    let forbiddenCalls = 0;
    await expect(
      followRunEvents({
        conversationId: cid,
        runId: rid,
        signal: new AbortController().signal,
        cursor: () => 0,
        onEvent: () => {},
        readStatus: async () => 'running',
        retryDelay: 0,
        fetchEvents: async () => {
          forbiddenCalls++;
          return errorEnvelope(403, 'FORBIDDEN', 'forbidden');
        },
      }),
    ).rejects.toThrow();
    expect(forbiddenCalls).toBe(1);

    const ctrl = new AbortController();
    let abortCalls = 0;
    await followRunEvents({
      conversationId: cid,
      runId: rid,
      signal: ctrl.signal,
      cursor: () => 0,
      onEvent: () => {},
      readStatus: async () => {
        ctrl.abort();
        return 'running';
      },
      retryDelay: 0,
      fetchEvents: async () => {
        abortCalls++;
        return new Response('');
      },
    });
    expect(abortCalls).toBe(1);
  });

  it('handles chunked approval_required EOF, out-of-order merge deduplication, v2 cancelled goal_result, and rejects v1', async () => {
    const incoming = [
      event(1, 'thread.started'),
      event(3, 'message.delta', { delta: '等待确认' }),
      event(4, 'approval_required', { approval_id: cid }),
    ];
    const bytes = new TextEncoder().encode(
      incoming.map((v) => `data: ${JSON.stringify(v)}\r\n\r\n`).join(''),
    );
    const observed: ThreadEvent[] = [];
    await consumeThreadStream(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes.slice(0, 27));
            c.enqueue(bytes.slice(27, 123));
            c.enqueue(bytes.slice(123));
            c.close();
          },
        }),
      ),
      (v) => observed.push(v),
    );
    expect(observed).toEqual(incoming);

    const merged = mergeThreadEvents(
      [event(10, 'thread.started'), event(12, 'message.delta', { delta: '已提议。' })],
      [
        event(20, 'thread.completed'),
        event(12, 'message.delta', { delta: '不得覆盖' }),
        event(19, 'message.delta', { delta: '已确认。' }),
        event(19, 'message.delta', { delta: '不得重复' }),
      ],
    );
    expect(merged.map((v) => v.seq)).toEqual([10, 12, 19, 20]);
    expect(
      merged
        .filter((v) => v.type === 'message.delta')
        .map((v) => v.payload.delta)
        .join(''),
    ).toBe('已提议。已确认。');

    const goalResult: GoalResult = {
      status: 'cancelled',
      outcomes: [{ description: '时区已保存', status: 'achieved', receipt_refs: [cid] }],
      clarification: null,
      answer: '设置已保存。',
    };
    const v2 = [
      event(1, 'thread.started'),
      event(2, 'message.delta', { delta: '正文' }),
      event(4, 'thread.cancelled', { reason: 'client_disconnected', goal_result: goalResult }),
    ];
    expect(collectRunTranscripts(v2.slice(0, 2)).get(rid)?.goal_result).toBeUndefined();
    const restored = collectRunTranscripts(mergeThreadEvents(v2, v2)).get(rid)!;
    expect(restored).toMatchObject({
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'request-bound',
      text: '正文',
      goal_result: goalResult,
    });
    expect(collectRunTranscripts(v2, { includeText: false }).get(rid)?.goal_result).toEqual(
      goalResult,
    );
    expect(
      ThreadEventSchema.safeParse({
        protocol_version: 'v1',
        seq: 1,
        type: 'message.delta',
        payload: { conversation_id: cid, run_id: rid, delta: 'old' },
        request_id: 'r',
      }).success,
    ).toBe(false);
  });
});

describe('HTTP session envelope & same-origin Run proxy', () => {
  let server: Server;
  let base: string;
  let proxyGet: typeof ProxyGet;
  const closed = new Map<string, PromiseWithResolvers<boolean>>();
  const arrived = new Map<string, PromiseWithResolvers<void>>();

  beforeAll(async () => {
    server = createServer((reqNode, res) => {
      const url = new URL(reqNode.url!, 'http://upstream.test');
      if (url.pathname === '/dev' || url.pathname === '/session') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              user: { id: cid, display_name: 'Owner' },
              csrf_token: url.pathname === '/dev' ? null : 'prod-csrf',
              confirmed_timezone: 'Asia/Shanghai',
            },
            msg: 'ok',
            error: null,
            request_id: 'session',
          }),
        );
        return;
      }
      const kind = url.searchParams.get('kind')!;
      if (kind === 'auth') {
        res.writeHead(503, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'set-cookie': ['first=session; Path=/; HttpOnly', 'second=state; Path=/; HttpOnly'],
          'x-private-upstream': 'must-not-forward',
        });
        res.end(
          JSON.stringify({
            origin: reqNode.headers.origin ?? null,
            forwardedOrigin: reqNode.headers['x-forwarded-origin'] ?? null,
          }),
        );
        return;
      }
      if (kind === 'reset') {
        reqNode.socket.destroy();
        return;
      }
      res.once('close', () => closed.get(kind)?.resolve(!res.writableEnded && res.destroyed));
      if (kind === 'abort-before-headers') {
        arrived.get(kind)?.resolve();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: waiting\n\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    base = `http://127.0.0.1:${addr.port}`;
    const prev = process.env.API_BASE;
    try {
      process.env.API_BASE = base;
      ({ GET: proxyGet } = await import('../src/app/api/[...path]/route'));
    } finally {
      if (prev === undefined) delete process.env.API_BASE;
      else process.env.API_BASE = prev;
    }
  });

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  it.each([
    ['dev', null],
    ['session', 'prod-csrf'],
  ] as const)('parses %s session actor CSRF', async (kind, token) => {
    const me = MeSchema.parse(await readEnvelope(await fetch(`${base}/${kind}`)));
    expect(me).toMatchObject({ csrf_token: token, confirmed_timezone: 'Asia/Shanghai' });
  });

  it.each(['http://web.test', undefined])(
    'forwards actual Origin %j, cookies, no-store, and strips private header on 503',
    async (origin) => {
      const headers = new Headers({
        'content-type': 'application/json',
        'x-forwarded-origin': 'http://forged.test',
      });
      if (origin) headers.set('origin', origin);
      const res = await proxyGet(
        new NextRequest('http://web.test/api/v1/auth/sign-in?kind=auth', {
          method: 'POST',
          headers,
          body: '{}',
        }),
        {
          params: Promise.resolve({ path: ['v1', 'auth', 'sign-in'] }),
        },
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ origin: origin ?? null, forwardedOrigin: null });
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.getSetCookie()).toEqual([
        'first=session; Path=/; HttpOnly',
        'second=state; Path=/; HttpOnly',
      ]);
      expect(res.headers.get('x-private-upstream')).toBeNull();
    },
  );

  it.each(['request', 'reader', 'abort-before-read'] as const)(
    'closes upstream on %s cancellation',
    async (kind) => {
      const receipt = Promise.withResolvers<boolean>();
      closed.set(kind, receipt);
      const ctrl = new AbortController();
      const res = await proxyGet(req(`v1/conversations?kind=${kind}`, { signal: ctrl.signal }), {
        params: Promise.resolve({ path: ['v1', 'conversations'] }),
      });
      if (kind === 'abort-before-read') {
        ctrl.abort('aborted');
        expect(await receipt.promise).toBe(true);
        closed.delete(kind);
        return;
      }
      const reader = res.body!.getReader();
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: waiting\n\n');
        if (kind === 'request') ctrl.abort('disconnected');
        else await reader.cancel('closed');
        expect(await receipt.promise).toBe(true);
      } finally {
        await reader.cancel().catch(() => undefined);
        closed.delete(kind);
      }
    },
  );

  it('aborts upstream before headers and maps socket reset to 502 BAD_GATEWAY', async () => {
    const seen = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    arrived.set('abort-before-headers', seen);
    closed.set('abort-before-headers', receipt);
    const ctrl = new AbortController();
    try {
      const pending = proxyGet(
        req('v1/conversations?kind=abort-before-headers', { signal: ctrl.signal }),
        { params: Promise.resolve({ path: ['v1', 'conversations'] }) },
      );
      await seen.promise;
      ctrl.abort('before-headers');
      await expect(pending).rejects.toBe('before-headers');
      expect(await receipt.promise).toBe(true);
    } finally {
      arrived.delete('abort-before-headers');
      closed.delete('abort-before-headers');
    }

    const res = await proxyGet(
      new NextRequest('http://web.test/api/v1/conversations?kind=reset', {
        headers: { 'x-request-id': 'proxy-reset' },
      }),
      {
        params: Promise.resolve({ path: ['v1', 'conversations'] }),
      },
    );
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({
      code: 502,
      error: { code: 'BAD_GATEWAY', request_id: 'proxy-reset' },
    });
  });
});
