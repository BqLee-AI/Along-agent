import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { ConversationMessagePageSchema } from '@along/contracts';
import { ThreadEventSchema, type ThreadEvent } from '@along/stream-protocol';
import {
  collectRunTranscripts,
  eventPageComplete,
  mergeThreadEvents,
  readHistoryEventPage,
} from '../src/features/conversations/model/conversation-run';
import { ApiReadError, readEnvelope } from '../src/shared/http/client';
import { createBrowserApi } from '../src/shared/http/eden';
import {
  historyPageReducer,
  initialHistoryPage,
  readHistoryCollectionPage,
} from '../src/shared/http/page';
import { clearAppRetryState } from '../src/shared/session/navigation';

const cid = '11111111-1111-4111-8111-111111111111';
const rid = '22222222-2222-4222-8222-222222222222';
const otherRunId = '33333333-3333-4333-8333-333333333333';
const rawMessage = '  原话第一行\n第二行  \n';
const timestamp = '2026-10-28T12:00:00.123456Z';

function event(
  seq: number,
  type: 'message.delta' | 'approval_required',
  fields: Record<string, unknown>,
  requestId = 'history-read',
): ThreadEvent {
  return ThreadEventSchema.parse({
    protocol_version: 'v2',
    seq,
    type,
    request_id: requestId,
    payload: {
      conversation_id: cid,
      run_id: rid,
      ...(type === 'approval_required' ? { presentation_hash: 'frozen' } : {}),
      ...fields,
    },
  });
}

describe('history page reducer, transcript projection, and retry storage', () => {
  it('preserves items/cursor on later-page or refresh failure, retries cleanly, and discards superseded reads', () => {
    let s = initialHistoryPage<string>('one');
    s = historyPageReducer(s, { type: 'start', target: 'one', request: 1, reset: true });
    s = historyPageReducer(s, {
      type: 'success',
      target: 'one',
      request: 1,
      items: ['original'],
      nextCursor: 'page-2',
    });
    s = historyPageReducer(s, { type: 'start', target: 'one', request: 2, reset: false });
    s = historyPageReducer(s, {
      type: 'failure',
      target: 'one',
      request: 2,
      error: 'HTTP 503 / request-2',
    });
    expect(s).toMatchObject({
      items: ['original'],
      nextCursor: 'page-2',
      loaded: true,
      error: 'HTTP 503 / request-2',
    });

    s = historyPageReducer(s, { type: 'start', target: 'one', request: 3, reset: false });
    s = historyPageReducer(s, {
      type: 'success',
      target: 'one',
      request: 3,
      items: ['reply'],
      nextCursor: null,
    });
    expect(s).toMatchObject({ items: ['original', 'reply'], nextCursor: null, error: null });

    // Failed refresh retains last facts and ignores stale request 4 once request 5 starts
    s = historyPageReducer(s, { type: 'start', target: 'one', request: 4, reset: true });
    s = historyPageReducer(s, {
      type: 'failure',
      target: 'one',
      request: 4,
      error: 'refresh unavailable',
    });
    expect(s).toMatchObject({ items: ['original', 'reply'], resetting: true });
    s = historyPageReducer(s, { type: 'start', target: 'one', request: 5, reset: true });
    s = historyPageReducer(s, {
      type: 'success',
      target: 'one',
      request: 4,
      items: ['late'],
      nextCursor: null,
    });
    expect(s.items).toEqual(['original', 'reply']);
    s = historyPageReducer(s, {
      type: 'success',
      target: 'one',
      request: 5,
      items: ['fresh'],
      nextCursor: null,
    });
    expect(s).toMatchObject({ items: ['fresh'], error: null });

    // Superseded target discards late success & failure
    s = historyPageReducer(s, { type: 'start', target: 'two', request: 6, reset: true });
    s = historyPageReducer(s, {
      type: 'success',
      target: 'one',
      request: 5,
      items: ['private-old'],
      nextCursor: 'old',
    });
    s = historyPageReducer(s, { type: 'failure', target: 'one', request: 5, error: 'late error' });
    expect(s).toMatchObject({ target: 'two', items: [], error: null });

    expect(eventPageComplete(200, 200)).toBe(false);
    expect(eventPageComplete(0, 200)).toBe(true);
    expect(eventPageComplete(199, 200)).toBe(true);
  });

  it('orders interleaved runs/deltas by seq, deduplicates approvals by kind+ID, and supports includeText=false', () => {
    const events = mergeThreadEvents(
      [],
      [
        event(8, 'message.delta', { run_id: otherRunId, delta: '乙二。' }),
        event(3, 'message.delta', { run_id: otherRunId, delta: '乙一。' }),
        event(2, 'message.delta', { delta: '甲一。' }),
        event(2, 'message.delta', { delta: '重复 seq 不覆盖' }),
        event(7, 'message.delta', { delta: '甲二。' }, 'resumed-attempt'),
        event(5, 'approval_required', { approval_id: cid, card_id: 'task-card' }),
        event(4, 'approval_required', {
          run_id: otherRunId,
          approval_id: cid,
          card_id: `document-approval:${cid}`,
        }),
        event(6, 'approval_required', {
          run_id: otherRunId,
          approval_id: cid,
          card_id: 'task-card',
        }),
        event(9, 'approval_required', {
          run_id: otherRunId,
          approval_id: cid,
          card_id: 'task-card',
        }),
      ],
    );
    expect([...collectRunTranscripts(events)]).toEqual([
      [rid, { text: '甲一。甲二。', approvals: [{ kind: 'task', approvalId: cid, seq: 5 }] }],
      [
        otherRunId,
        {
          text: '乙一。乙二。',
          approvals: [
            { kind: 'document', approvalId: cid, seq: 4 },
            { kind: 'task', approvalId: cid, seq: 6 },
          ],
        },
      ],
    ]);
    expect(collectRunTranscripts(events, { includeText: false }).get(rid)).toEqual({
      text: '',
      approvals: [{ kind: 'task', approvalId: cid, seq: 5 }],
    });
    expect([...collectRunTranscripts([])]).toEqual([]);
  });

  it('keeps live deltas when overlapping history fills gaps and another Run arrives late', () => {
    const live = [
      event(2, 'message.delta', { delta: '甲' }),
      event(8, 'message.delta', { delta: '丁' }),
    ];
    const page = [
      event(2, 'message.delta', { delta: '不覆盖' }),
      event(5, 'message.delta', { delta: '乙' }),
      event(9, 'message.delta', { delta: '戊' }),
    ];
    const restored = mergeThreadEvents(live, page);
    const interleaved = mergeThreadEvents(restored, [
      event(6, 'message.delta', { run_id: otherRunId, delta: '丙' }),
    ]);
    const resumed = mergeThreadEvents(interleaved, [
      event(11, 'message.delta', { delta: '己' }),
      event(14, 'message.delta', { delta: '庚' }),
      event(14, 'message.delta', { delta: '不重复' }),
    ]);
    expect(live.map((e) => e.seq)).toEqual([2, 8]);
    expect(resumed.map((e) => e.seq)).toEqual([2, 5, 6, 8, 9, 11, 14]);
    expect(collectRunTranscripts(resumed).get(rid)?.text).toBe('甲乙丁戊己庚');
    expect(mergeThreadEvents(resumed, page)).toBe(resumed);
    expect(mergeThreadEvents(resumed, [])).toBe(resumed);
  });

  it.each([403, 404, 503])(
    'preserves HTTP %s, public code, and requestId in ApiReadError',
    async (status) => {
      await expect(
        readEnvelope(
          new Response(
            JSON.stringify({
              code: 1,
              data: null,
              msg: 'failed',
              error: {
                code: 'NOT_READY',
                message: 'Read unavailable',
                request_id: 'history-request',
              },
              request_id: 'history-request',
            }),
            { status },
          ),
        ),
      ).rejects.toMatchObject({
        name: 'ApiReadError',
        status,
        code: 'NOT_READY',
        requestId: 'history-request',
      });
    },
  );

  it('clears app action retries without deleting unrelated storage', () => {
    const values = new Map([
      ['run-resume:one', 'a'],
      ['run-cancel:two', 'b'],
      ['document-decision:three', 'c'],
      ['conversation-send:four', 'd'],
      ['conversation-compact:five', 'e'],
      ['run-pause:six', 'f'],
      ['run-continue:seven', 'g'],
      ['unrelated', 'keep'],
    ]);
    clearAppRetryState({
      get length() {
        return values.size;
      },
      key: (i) => [...values.keys()][i] ?? null,
      removeItem: (k) => {
        values.delete(k);
      },
    });
    expect([...values.entries()]).toEqual([['unrelated', 'keep']]);
  });
});

describe('actual HTTP readonly history consumers', () => {
  let server: Server;
  let base: string;
  const requests: { method: string | undefined; url: string }[] = [];
  const eventPath = `/api/v1/conversations/${cid}`;
  const messagePath = `${eventPath}/messages`;
  const client = (fixturePath?: string) =>
    createBrowserApi((input, init) => {
      const url = new URL(String(input), base);
      if (fixturePath) url.pathname = fixturePath;
      return fetch(url, init);
    });

  const deltas = Array.from({ length: 200 }, (_, i) => ({
    protocol_version: 'v2',
    seq: (i + 1) * 2,
    type: 'message.delta',
    request_id: 'history-http',
    payload: { conversation_id: cid, run_id: rid, delta: i === 0 ? '第一轮。' : '续' },
  }));

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://history.test');
      requests.push({ method: req.method, url: `${url.pathname}${url.search}` });
      if (url.pathname === '/unavailable') {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(
          JSON.stringify({
            code: 50301,
            data: null,
            msg: 'failed',
            error: {
              code: 'NOT_READY',
              message: 'Read unavailable',
              request_id: 'history-http-failure',
            },
            request_id: 'history-http-failure',
          }),
        );
        return;
      }
      const data =
        url.pathname === eventPath || url.pathname === '/mismatch-events'
          ? {
              conversation_id: cid,
              status: 'open',
              confirmed_timezone_id: null,
              anchor_received_at_utc: null,
              events:
                url.pathname === '/mismatch-events'
                  ? [{ ...deltas[0], payload: { ...deltas[0]!.payload, run_id: otherRunId } }]
                  : url.searchParams.get('after_seq') === '400'
                    ? []
                    : deltas,
              next_after_seq: url.searchParams.get('after_seq') === '400' ? null : 400,
            }
          : {
              items: [
                {
                  message_id: url.searchParams.get('cursor') === 'tail' ? otherRunId : cid,
                  role:
                    url.pathname === '/invalid-messages'
                      ? 'system'
                      : url.searchParams.get('cursor') === 'tail'
                        ? 'assistant'
                        : 'user',
                  content: url.searchParams.get('cursor') === 'tail' ? '最终档案' : rawMessage,
                  created_at: timestamp,
                },
              ],
              next_cursor: url.searchParams.get('cursor') === 'tail' ? null : 'tail',
            };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({ code: 0, data, msg: 'ok', error: null, request_id: 'history-http' }),
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  it('paginates messages preserving raw whitespace/timestamps and paginates full-then-empty events with incremental transcript reuse', async () => {
    const firstRequest = requests.length;
    const browser = client();
    const p1 = await readHistoryCollectionPage(
      browser.api.v1.conversations({ id: cid }).messages.get(),
      ConversationMessagePageSchema,
    );
    const p2 = await readHistoryCollectionPage(
      browser.api.v1
        .conversations({ id: cid })
        .messages.get({ query: { cursor: p1.next_cursor! } }),
      ConversationMessagePageSchema,
    );
    expect(p1.items[0]).toMatchObject({ content: rawMessage, created_at: timestamp });
    expect(p2.next_cursor).toBeNull();

    const e1 = await readHistoryEventPage(cid, rid, 0, undefined, browser);
    const e2 = await readHistoryEventPage(cid, rid, Number(e1.nextCursor), undefined, browser);
    expect(e1.nextCursor).toBe('400');
    expect(e2).toEqual({ items: [], nextCursor: null });
    expect(
      requests.slice(firstRequest).map(({ method, url }) => {
        const { pathname, searchParams } = new URL(url, base);
        searchParams.sort();
        return { method, pathname, query: searchParams.toString() };
      }),
    ).toEqual([
      { method: 'GET', pathname: messagePath, query: '' },
      { method: 'GET', pathname: messagePath, query: 'cursor=tail' },
      { method: 'GET', pathname: eventPath, query: `after_seq=0&limit=200&run_id=${rid}` },
      { method: 'GET', pathname: eventPath, query: `after_seq=400&limit=200&run_id=${rid}` },
    ]);

    const merged = mergeThreadEvents([], [...e1.items, e1.items[0]!]);
    const prev = collectRunTranscripts(merged);
    expect(prev.get(rid)?.text).toBe(`第一轮。${'续'.repeat(199)}`);
    const next = collectRunTranscripts(
      mergeThreadEvents(merged, [
        {
          ...merged[0]!,
          seq: 401,
          payload: { ...merged[0]!.payload, run_id: otherRunId, delta: '另一次。' },
        } as ThreadEvent,
      ]),
      { previous: prev },
    );
    expect(next.get(rid)).toBe(prev.get(rid));
    expect(next.get(otherRunId)?.text).toBe('另一次。');
  });

  it('rejects invalid roles/mismatched runs and preserves 503 NOT_READY + requestId on GET-only retries', async () => {
    await expect(
      readHistoryCollectionPage(
        client('/invalid-messages').api.v1.conversations({ id: cid }).messages.get(),
        ConversationMessagePageSchema,
      ),
    ).rejects.toThrow();
    await expect(
      readHistoryEventPage(cid, rid, 0, undefined, client('/mismatch-events')),
    ).rejects.toThrow('不匹配');

    for (let i = 0; i < 2; i++) {
      await expect(
        readHistoryCollectionPage(
          client('/unavailable').api.v1.conversations({ id: cid }).messages.get(),
          ConversationMessagePageSchema,
        ),
      ).rejects.toThrow(ApiReadError);
      await expect(
        readHistoryCollectionPage(
          client('/unavailable').api.v1.conversations({ id: cid }).messages.get(),
          ConversationMessagePageSchema,
        ),
      ).rejects.toMatchObject({
        status: 503,
        code: 'NOT_READY',
        requestId: 'history-http-failure',
      });
    }
    expect(requests.some((r) => r.method !== 'GET')).toBe(false);
  });
});
