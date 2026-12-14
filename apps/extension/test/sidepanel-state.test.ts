import { describe, expect, test } from 'bun:test';
import type { PageContextMode } from '@along/contracts';
import type { ConfigStorage, ExtensionConfig } from '../src/config.js';
import type { PageCaptureResult } from '../src/page-context.js';
import { pageSnapshotKey, SidepanelController } from '../src/state.js';

const VALID_TOKEN = `along_ext_${'a'.repeat(43)}`;
const TOKEN_B = `along_ext_${'b'.repeat(43)}`;
const BOT_ID = '11111111-1111-4111-8111-111111111111';
const CONV_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const USER_MSG_ID = '44444444-4444-4444-8444-444444444444';
const ASSIST_MSG_ID = '55555555-5555-4555-8555-555555555555';
const OPAQUE_REF = `along_prefill_${'p'.repeat(32)}`;

function memoryStorage(
  initial: ExtensionConfig | null = null,
  options?: { failClear?: boolean },
): ConfigStorage & {
  current: ExtensionConfig | null;
} {
  return {
    current: initial,
    async load() {
      return this.current;
    },
    async save(config) {
      this.current = config;
    },
    async clearToken() {
      if (options?.failClear) throw new Error('storage quota/io error');
      this.current = null;
    },
  };
}

function okJson(data: unknown) {
  return Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'req-1' });
}

function errJson(status: number, code: string, message: string) {
  return new Response(
    JSON.stringify({
      code: status,
      data: null,
      msg: message,
      error: { code, message, request_id: 'req-err' },
      request_id: 'req-err',
    }),
    { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
  );
}

function sseResponse(events: unknown[], runId = RUN_ID) {
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-run-id': runId },
  });
}

describe('SidepanelController security and collaboration invariants', () => {
  test('zero silent capture on initialize, pair, and ordinary chat without clicking attach', async () => {
    const requests: Array<{
      url: string;
      method: string;
      body: unknown;
      credentials?: RequestCredentials;
    }> = [];
    let captureCalls = 0;

    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async () => {
        captureCalls++;
        return {
          ok: true,
          pageContext: {
            mode: 'page',
            title: 'Should Never Be Read',
            url: 'https://secret.example/private',
            content: 'secret body',
            truncated: false,
          },
        };
      },
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        requests.push({ url, method: init?.method ?? 'GET', body, credentials: init?.credentials });
        if (url.endsWith('/api/v1/me')) {
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: 'Asia/Shanghai',
          });
        }
        if (url.includes('/api/v1/bots?')) {
          return okJson({ items: [{ id: BOT_ID, config: { name: '个人助手', role: 'general' } }] });
        }
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`)) {
          return okJson({ conversation_id: CONV_ID });
        }
        if (url.endsWith('/api/v1/conversations/messages')) {
          return sseResponse([
            {
              protocol_version: 'v2',
              seq: 1,
              type: 'message.delta',
              payload: { conversation_id: CONV_ID, run_id: RUN_ID, delta: '你好！' },
              request_id: 'req-1',
            },
          ]);
        }
        if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`)) {
          return okJson({
            items: [
              {
                message_id: USER_MSG_ID,
                role: 'user',
                content: '普通提问',
                created_at: '2026-12-14T00:00:00.000000Z',
              },
              {
                message_id: ASSIST_MSG_ID,
                role: 'assistant',
                content: '你好！',
                created_at: '2026-12-14T00:00:01.000000Z',
              },
            ],
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    expect(controller.state.status).toBe('ready');
    expect(captureCalls).toBe(0);

    controller.setDraftText('普通提问');
    expect(await controller.sendMessage()).toBe(true);
    expect(captureCalls).toBe(0);
    for (const req of requests) {
      expect(req.credentials).toBe('omit');
      expect(JSON.stringify(req.body)).not.toContain('secret.example');
      expect(JSON.stringify(req.body)).not.toContain('page_context');
    }
  });

  test('attached page snapshot stays pinned across tab switches and can be removed before send', async () => {
    let activeTab = {
      title: 'Page A',
      url: 'https://a.example.com/article',
      content: 'Content from page A',
    };
    const sentPayloads: unknown[] = [];

    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async (mode: PageContextMode): Promise<PageCaptureResult> => ({
        ok: true,
        pageContext: { mode, ...activeTab, truncated: false },
      }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?'))
          return okJson({ items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] });
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`))
          return okJson({ conversation_id: CONV_ID });
        if (url.endsWith('/api/v1/conversations/messages')) {
          sentPayloads.push(JSON.parse(String(init?.body)));
          return sseResponse([]);
        }
        if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`))
          return okJson({ items: [], next_cursor: null });
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    expect(await controller.attachContext('page')).toBe(true);
    expect(controller.state.attachedPage?.url).toBe('https://a.example.com/article');

    activeTab = {
      title: 'Page B',
      url: 'https://b.example.com/other',
      content: 'Secret content from page B',
    };

    controller.setDraftText('总结 A 页面');
    expect(await controller.sendMessage()).toBe(true);
    expect(sentPayloads).toHaveLength(1);
    expect((sentPayloads[0] as { page_context?: { url: string } }).page_context?.url).toBe(
      'https://a.example.com/article',
    );
    expect(JSON.stringify(sentPayloads[0])).not.toContain('Page B');

    expect(await controller.attachContext('page')).toBe(true);
    controller.removeAttachedPage();
    expect(controller.state.attachedPage).toBeNull();
    controller.setDraftText('不带网页的消息');
    expect(await controller.sendMessage()).toBe(true);
    expect((sentPayloads[1] as { page_context?: unknown }).page_context).toBeUndefined();
  });

  test('HTTP 401 wipes in-memory state & token nonce immediately, reports storage clear failure honestly, and never replays writes', async () => {
    const storage = memoryStorage(
      { instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN },
      { failClear: true },
    );
    let postAttempts = 0;

    const controller = new SidepanelController({
      storage,
      capturePage: async () => ({
        ok: true,
        pageContext: {
          mode: 'page',
          title: 'Private Page',
          url: 'https://private.example/doc',
          content: 'Sensitive preview text',
          truncated: false,
        },
      }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?'))
          return okJson({ items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] });
        if (init?.method === 'POST') {
          postAttempts++;
          return errJson(401, 'UNAUTHENTICATED', 'revoked');
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    const nonceBefore = controller.state.tokenClearNonce;
    await controller.attachContext('page');
    controller.setDraftText('尚未发出的敏感草稿');

    const sent = await controller.sendMessage();
    expect(sent).toBe(false);
    expect(postAttempts).toBe(1);
    expect(controller.state.status).toBe('unpaired');
    expect(controller.state.draftText).toBe('');
    expect(controller.state.attachedPage).toBeNull();
    expect(controller.state.messages).toEqual([]);
    expect(controller.state.bots).toEqual([]);
    expect(controller.state.user).toBeNull();
    expect(controller.state.tokenClearNonce).toBeGreaterThan(nonceBefore);
    // P1-9: honest error when storage.clearToken() fails instead of silent swallow
    expect(controller.state.error).toContain('本地存储失败');
  });

  test('P0-1: stale async callbacks and late 401 from Account A cannot overwrite or wipe Account B', async () => {
    const pendingListA = Promise.withResolvers<Response>();
    const listAStarted = Promise.withResolvers<void>();
    let listAAborted = false;

    const controller = new SidepanelController({
      storage: memoryStorage(),
      capturePage: async () => ({ ok: false, reason: 'unused' }),
      fetchImpl: async (url, init) => {
        const auth = (init?.headers as Record<string, string>)?.authorization ?? '';
        const isA = auth.includes(VALID_TOKEN);
        if (url.endsWith('/api/v1/me')) {
          return okJson({
            user: {
              id: isA
                ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
                : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              display_name: isA ? 'Account A' : 'Account B',
            },
            csrf_token: null,
            confirmed_timezone: null,
          });
        }
        if (url.includes('/api/v1/bots?')) {
          return okJson({
            items: [
              {
                id: isA ? BOT_ID : '77777777-7777-4777-8777-777777777777',
                config: { name: isA ? 'Bot A' : 'Bot B', role: 'general' },
              },
            ],
          });
        }
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`)) {
          return okJson({ conversation_id: CONV_ID });
        }
        if (url.endsWith('/api/v1/conversations/messages')) {
          return sseResponse([]);
        }
        if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`)) {
          init?.signal?.addEventListener('abort', () => {
            listAAborted = true;
          });
          listAStarted.resolve();
          return pendingListA.promise;
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    expect(await controller.pair('http://127.0.0.1:3100', VALID_TOKEN, true)).toBe(true);
    controller.setDraftText('Account A private question');
    const sendPromiseA = controller.sendMessage();

    // Wait until Account A's listMessages request is genuinely in-flight
    await listAStarted.promise;

    // User disconnects Account A and immediately pairs Account B while A's listMessages is still in flight
    await controller.disconnect();
    expect(listAAborted).toBe(true);
    expect(await controller.pair('http://127.0.0.1:3100', TOKEN_B, true)).toBe(true);
    expect(controller.state.user?.displayName).toBe('Account B');

    // Now resolve Account A's late listMessages with private Account A messages (or even a late 401!)
    pendingListA.resolve(
      okJson({
        items: [
          {
            message_id: USER_MSG_ID,
            role: 'user',
            content: 'LEAKED FROM ACCOUNT A',
            created_at: '2026-12-14T00:00:00.000000Z',
          },
        ],
        next_cursor: null,
      }),
    );
    await sendPromiseA;

    // Account B remains clean, ready, and untouched
    expect(controller.state.status).toBe('ready');
    expect(controller.state.user?.displayName).toBe('Account B');
    expect(controller.state.messages).toEqual([]);
    expect(controller.state.conversationId).toBeNull();
  });

  test('P0-2 & P1-7 & P1-8: opaque standing prefill ref, separate Web/API origins, structured memory source & collision-free dedup', async () => {
    const openedUrls: string[] = [];
    const memoryPosts: unknown[] = [];
    const prefillPosts: unknown[] = [];
    const apiUrlsHit: string[] = [];

    const controller = new SidepanelController({
      storage: memoryStorage(),
      capturePage: async () => ({
        ok: true,
        pageContext: {
          mode: 'page',
          title: 'Secret Quarterly Strategy',
          url: `https://intranet.example.com/q4?token=${'z'.repeat(1200)}`,
          content: '核心结论：三季度留存提升 14%，需持续跟踪重点客户交付进度。',
          truncated: false,
        },
      }),
      openTab: async (url) => {
        openedUrls.push(url);
      },
      fetchImpl: async (url, init) => {
        apiUrlsHit.push(url);
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?'))
          return okJson({ items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] });
        if (url.endsWith('/api/v1/memories/account')) {
          memoryPosts.push(JSON.parse(String(init?.body)));
          return okJson({ id: '66666666-6666-4666-8666-666666666666', revision: 1 });
        }
        if (url.endsWith('/api/v1/standing-tasks/extension-prefill')) {
          prefillPosts.push(JSON.parse(String(init?.body)));
          return okJson({ ref: OPAQUE_REF, expiresAt: '2026-12-14T10:15:00.000Z' });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    // P1-7: Web on :3100, direct API on :3000
    expect(
      await controller.pair('http://127.0.0.1:3100', VALID_TOKEN, true, 'http://127.0.0.1:3000'),
    ).toBe(true);
    expect(apiUrlsHit.every((u) => u.startsWith('http://127.0.0.1:3000/'))).toBe(true);

    await controller.attachContext('page');
    controller.setDraftText('每周检查内部策略变更');

    // P1-8: saveAttachedPageToMemory separates URL into source and keeps summary 100% for webpage content
    const receipt = await controller.saveAttachedPageToMemory();
    expect(receipt).toEqual({ id: '66666666-6666-4666-8666-666666666666', revision: 1 });
    expect(memoryPosts).toHaveLength(1);
    const saved = memoryPosts[0] as {
      summary: string;
      scope: string;
      source: { kind: string; title: string; url: string };
    };
    expect(saved.summary).toContain('核心结论：三季度留存提升 14%');
    expect(saved.summary).not.toContain('intranet.example.com');
    expect(saved.source.kind).toBe('webpage');
    expect(saved.source.url).toContain('intranet.example.com');

    // P1-8: two snapshots with identical first 40 chars get distinct dedup keys
    const prefix = '相同的前四十个字符前缀'.repeat(5);
    const k1 = pageSnapshotKey({
      mode: 'page',
      title: 'T',
      url: 'https://example.com/1',
      content: `${prefix}版本A`,
      truncated: false,
    });
    const k2 = pageSnapshotKey({
      mode: 'page',
      title: 'T',
      url: 'https://example.com/1',
      content: `${prefix}版本B`,
      truncated: false,
    });
    expect(k1).not.toBe(k2);

    // P0-2 & P1-7: standing prefill uses opaque ref and opens Web Origin (:3100), NEVER exposing private title/url/draft in URL
    const jumpUrl = await controller.openStandingPrefillFromPage();
    expect(prefillPosts).toHaveLength(1);
    expect(jumpUrl).toBe(`http://127.0.0.1:3100/tasks?tab=standing&prefillRef=${OPAQUE_REF}`);
    expect(jumpUrl).not.toContain('Secret');
    expect(jumpUrl).not.toContain('intranet.example.com');
    expect(jumpUrl).not.toContain('prefillTitle');
    expect(jumpUrl).not.toContain('prefillUrl');
    expect(openedUrls).toEqual([jumpUrl!]);
  });

  test('P1-4: clicking Stop before the first SSE event submits cancel POST as soon as x-run-id arrives', async () => {
    const messagesStarted = Promise.withResolvers<void>();
    const headerGate = Promise.withResolvers<Response>();
    const cancelPosts: string[] = [];

    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async () => ({ ok: false, reason: 'unused' }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?'))
          return okJson({ items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] });
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`))
          return okJson({ conversation_id: CONV_ID });
        if (url.endsWith('/api/v1/conversations/messages')) {
          messagesStarted.resolve();
          return headerGate.promise;
        }
        if (url.endsWith(`/api/v1/conversations/${CONV_ID}/runs/${RUN_ID}/actions/cancel`)) {
          cancelPosts.push(url);
          return okJson({ status: 'cancelled' });
        }
        if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`)) {
          return okJson({ items: [], next_cursor: null });
        }
        throw new Error(`Unexpected URL (${init?.method}): ${url}`);
      },
    });

    await controller.initialize();
    controller.setDraftText('慢速任务');
    const sendPromise = controller.sendMessage();

    // Wait deterministically until POST /api/v1/conversations/messages is awaiting response headers
    await messagesStarted.promise;

    // User clicks Stop BEFORE any SSE event or header has arrived
    await controller.stopStreaming();
    expect(controller.state.streaming?.stopping).toBe(true);

    // Server returns headers carrying x-run-id with an open SSE body
    const openStream = new ReadableStream<Uint8Array>({
      start() {
        // stays open until cancelled
      },
    });
    headerGate.resolve(
      new Response(openStream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-run-id': RUN_ID },
      }),
    );

    await sendPromise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cancelPosts).toHaveLength(1);
    expect(controller.state.notice).toBe('本次生成已取消。');
  });

  test('P1-5: decouples admission from history refresh (no duplicate Run on 503) and reuses idempotency key on unknown admission retry', async () => {
    const idempotencyKeys: string[] = [];
    let messagesCalls = 0;
    let sendCalls = 0;

    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async () => ({ ok: false, reason: 'unused' }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?'))
          return okJson({ items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] });
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`))
          return okJson({ conversation_id: CONV_ID });
        if (url.endsWith('/api/v1/conversations/messages')) {
          sendCalls++;
          const hdrs = init?.headers as Record<string, string> | undefined;
          idempotencyKeys.push(hdrs?.['idempotency-key'] ?? '');
          if (sendCalls === 1) {
            return errJson(503, 'NOT_READY', 'temporary upstream error');
          }
          return sseResponse([
            {
              protocol_version: 'v2',
              seq: 1,
              type: 'message.delta',
              payload: { conversation_id: CONV_ID, run_id: RUN_ID, delta: '已完成回复' },
              request_id: 'req-1',
            },
          ]);
        }
        if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`)) {
          messagesCalls++;
          if (messagesCalls === 1) {
            return errJson(503, 'NOT_READY', 'history store busy');
          }
          return okJson({
            items: [
              {
                message_id: ASSIST_MSG_ID,
                role: 'assistant',
                content: '已完成回复',
                created_at: '2026-12-14T00:00:01.000000Z',
              },
            ],
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    controller.setDraftText('重要指令');

    // Attempt 1 fails BEFORE admission (503) -> draft preserved for explicit retry with SAME idempotency key
    expect(await controller.sendMessage()).toBe(false);
    expect(controller.state.draftText).toBe('重要指令');

    // Explicit retry uses the EXACT SAME idempotency key; admission succeeds, then history refresh fails (503)
    expect(await controller.sendMessage()).toBe(true);
    expect(idempotencyKeys).toHaveLength(2);
    expect(idempotencyKeys[0]).toBe(idempotencyKeys[1]);

    // Draft is ALREADY cleared (cannot duplicate-send) and retryRefreshHistory is exposed
    expect(controller.state.draftText).toBe('');
    expect(controller.state.pendingHistoryRefresh).toEqual({ conversationId: CONV_ID });
    expect(controller.state.messages.some((m) => m.content === '已完成回复')).toBe(true);

    // Retry history refresh syncs durable messages without sending another POST /conversations/messages
    expect(await controller.retryRefreshHistory()).toBe(true);
    expect(sendCalls).toBe(2);
    expect(controller.state.pendingHistoryRefresh).toBeNull();
    expect(controller.state.messages).toHaveLength(1);
    expect(controller.state.messages[0]?.message_id).toBe(ASSIST_MSG_ID);
  });

  test('P1-6: traverses full bot pagination (>5 bots) and message pagination (>20 messages) without overwriting latest reply', async () => {
    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async () => ({ ok: false, reason: 'unused' }),
      fetchImpl: async (url) => {
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?')) {
          if (!url.includes('cursor=')) {
            return okJson({
              items: Array.from({ length: 5 }, (_, i) => ({
                id: `11111111-1111-4111-8111-11111111110${i}`,
                config: { name: `Bot ${i + 1}`, role: 'general' },
              })),
              next_cursor: 'bots-page-2',
            });
          }
          return okJson({
            items: [
              { id: BOT_ID, config: { name: 'Bot 6 (Page 2)', role: 'general' } },
              {
                id: '11111111-1111-4111-8111-111111111106',
                config: { name: 'Bot 7', role: 'general' },
              },
            ],
            next_cursor: null,
          });
        }
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`))
          return okJson({ conversation_id: CONV_ID });
        if (url.endsWith('/api/v1/conversations/messages')) return sseResponse([]);
        if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`)) {
          if (!url.includes('cursor=')) {
            return okJson({
              items: Array.from({ length: 20 }, (_, i) => ({
                message_id: `44444444-4444-4444-8444-${String(i + 1).padStart(12, '0')}`,
                role: i % 2 === 0 ? 'user' : 'assistant',
                content: `Old message #${i + 1}`,
                created_at: `2026-12-14T00:00:${String(i).padStart(2, '0')}.000000Z`,
              })),
              next_cursor: 'msg-page-2',
            });
          }
          return okJson({
            items: [
              {
                message_id: ASSIST_MSG_ID,
                role: 'assistant',
                content: 'Latest message #21 on page 2',
                created_at: '2026-12-14T00:01:00.000000Z',
              },
            ],
            next_cursor: null,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    expect(controller.state.bots).toHaveLength(7);
    expect(controller.state.bots.find((b) => b.id === BOT_ID)?.name).toBe('Bot 6 (Page 2)');

    controller.selectBot(BOT_ID);
    controller.setDraftText('第 21 条消息');
    expect(await controller.sendMessage()).toBe(true);
    expect(controller.state.messages).toHaveLength(21);
    expect(controller.state.messages.at(-1)?.content).toBe('Latest message #21 on page 2');
  });

  test('P1-4: clicking stop while createConversation is in flight aborts before POST /conversations/messages (0 message posts)', async () => {
    let resolveCreate: ((resp: Response) => void) | null = null;
    let createAborted = false;
    let messagePostCalls = 0;
    let cancelPostCalls = 0;

    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async () => ({ ok: false, reason: 'unused' }),
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/v1/me'))
          return okJson({
            user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
            csrf_token: null,
            confirmed_timezone: null,
          });
        if (url.includes('/api/v1/bots?'))
          return okJson({ items: [{ id: BOT_ID, config: { name: 'Bot', role: 'general' } }] });
        if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`)) {
          init?.signal?.addEventListener('abort', () => {
            createAborted = true;
          });
          // Simulate a race where the HTTP response still resolves right as stopStreaming runs
          return new Promise<Response>((resolve) => {
            resolveCreate = resolve;
          });
        }
        if (url.endsWith('/api/v1/conversations/messages')) {
          messagePostCalls++;
          return sseResponse([]);
        }
        if (url.endsWith('/cancel')) {
          cancelPostCalls++;
          return okJson({ cancelled: true });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    controller.setDraftText('创建会话中途就取消发送');
    const sendPromise = controller.sendMessage();
    await new Promise((r) => setTimeout(r, 10));

    // Click stop BEFORE createConversation resolves
    await controller.stopStreaming();
    expect(createAborted).toBe(true);
    expect(controller.state.streaming).toBeNull();

    // Even if createConversation resolves right after, POST /conversations/messages MUST NOT fire
    resolveCreate!(okJson({ conversation_id: CONV_ID }));
    expect(await sendPromise).toBe(false);
    expect(messagePostCalls).toBe(0);
    expect(cancelPostCalls).toBe(0);
    expect(controller.state.streaming).toBeNull();
    expect(controller.state.draftText).toBe('创建会话中途就取消发送');
  });
});
