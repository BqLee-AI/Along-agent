import { describe, expect, test } from 'bun:test';
import type { PageContextMode } from '@along/contracts';
import type { ConfigStorage, ExtensionConfig } from '../src/config.js';
import type { PageCaptureResult } from '../src/page-context.js';
import { SidepanelController } from '../src/state.js';

const VALID_TOKEN = `along_ext_${'a'.repeat(43)}`;
const BOT_ID = '11111111-1111-4111-8111-111111111111';
const CONV_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const USER_MSG_ID = '44444444-4444-4444-8444-444444444444';
const ASSIST_MSG_ID = '55555555-5555-4555-8555-555555555555';

function memoryStorage(initial: ExtensionConfig | null = null): ConfigStorage & {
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
      this.current = null;
    },
  };
}

function okJson(data: unknown) {
  return Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'req-1' });
}

function sseResponse(events: unknown[]) {
  const payload = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-run-id': RUN_ID },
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
        if (url.endsWith(`/api/v1/conversations/${CONV_ID}/messages`)) {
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
        if (url.endsWith(`/api/v1/conversations/${CONV_ID}/messages`)) return okJson({ items: [] });
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    expect(await controller.attachContext('page')).toBe(true);
    expect(controller.state.attachedPage?.url).toBe('https://a.example.com/article');

    // User switches browser tab to Page B without clicking attach again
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

    // Attach Page B, then click remove before sending -> ordinary message without page_context
    expect(await controller.attachContext('page')).toBe(true);
    controller.removeAttachedPage();
    expect(controller.state.attachedPage).toBeNull();
    controller.setDraftText('不带网页的消息');
    expect(await controller.sendMessage()).toBe(true);
    expect((sentPayloads[1] as { page_context?: unknown }).page_context).toBeUndefined();
  });

  test('HTTP 401 immediately wipes token, draft, preview, and cache with zero write replay', async () => {
    const storage = memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN });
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
          return new Response(
            JSON.stringify({
              code: 401,
              data: null,
              msg: 'unauthorized',
              error: { code: 'UNAUTHENTICATED', message: 'revoked', request_id: 'r1' },
              request_id: 'r1',
            }),
            { status: 401, headers: { 'cache-control': 'no-store' } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    await controller.attachContext('page');
    controller.setDraftText('尚未发出的敏感草稿');

    const sent = await controller.sendMessage();
    expect(sent).toBe(false);
    expect(postAttempts).toBe(1); // Zero automatic retry/replay!
    expect(storage.current).toBeNull();
    expect(controller.state.status).toBe('unpaired');
    expect(controller.state.draftText).toBe('');
    expect(controller.state.attachedPage).toBeNull();
    expect(controller.state.messages).toEqual([]);
    expect(controller.state.bots).toEqual([]);
    expect(controller.state.user).toBeNull();
    expect(controller.state.error).toContain('重新配对');
  });

  test('explicit memory save is idempotent and standing prefill only opens Web tab without POST', async () => {
    const openedUrls: string[] = [];
    const memoryPosts: unknown[] = [];

    const controller = new SidepanelController({
      storage: memoryStorage({ instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN }),
      capturePage: async () => ({
        ok: true,
        pageContext: {
          mode: 'page',
          title: 'Release Notes',
          url: 'https://example.com/releases',
          content: 'Release highlights',
          truncated: false,
        },
      }),
      openTab: async (url) => {
        openedUrls.push(url);
      },
      fetchImpl: async (url, init) => {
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
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    await controller.initialize();
    await controller.attachContext('page');

    const r1 = await controller.saveToPersonalMemory({
      key: 'page-1',
      title: 'Release Notes',
      summary: 'Release highlights',
      scope: 'https://example.com/releases',
    });
    const r2 = await controller.saveToPersonalMemory({
      key: 'page-1',
      title: 'Release Notes',
      summary: 'Release highlights',
      scope: 'https://example.com/releases',
    });
    expect(r1).toEqual({ id: '66666666-6666-4666-8666-666666666666', revision: 1 });
    expect(r2).toEqual(r1);
    expect(memoryPosts).toHaveLength(1);

    const url = await controller.openStandingPrefillFromPage();
    expect(url).toContain('http://127.0.0.1:3100/tasks?tab=standing');
    expect(url).toContain(`prefillBotId=${BOT_ID}`);
    expect(url).toContain('prefillUrl=https%3A%2F%2Fexample.com%2Freleases');
    expect(openedUrls).toEqual([url!]);
  });
});
