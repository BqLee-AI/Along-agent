import { describe, expect, it, mock } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  pairWechat,
  pollWechat,
  readEdition,
  readNewsCsrf,
  testWechat,
  unbindWechat,
  writeSubscription,
  type Edition,
  type EditionDetail,
  type Subscription,
} from '../src/features/news/model/news-api';
import { EditionStatuses } from '../src/features/news/view/edition-statuses';
import { NewsScreen } from '../src/features/news/view/news-screen';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const pushed: string[] = [];
mock.module('next/navigation', () => ({
  useRouter: () => ({
    push: (href: string) => pushed.push(href),
    refresh: () => {},
    replace: () => {},
  }),
}));

const ownerId = '11111111-1111-4111-8111-111111111111';
const bindingId = '22222222-2222-4222-8222-222222222222';
const editionId = '33333333-3333-4333-8333-333333333333';
const otherEditionId = '44444444-4444-4444-8444-444444444444';
const botId = '55555555-5555-4555-8555-555555555555';
const conversationId = '66666666-6666-4666-8666-666666666666';

const baseSubscription: Subscription = {
  topics: ['科技'],
  region: '上海',
  enabled: true,
  binding_id: bindingId,
  timezone_id: 'Asia/Shanghai',
};

const baseEdition: Edition = {
  id: editionId,
  local_date: '2026-12-16',
  coverage: 'complete',
  delivery: 'accepted',
};

const baseDetail: EditionDetail = {
  ...baseEdition,
  items: [
    {
      section: 'topic',
      summary: '人工智能算力新进展。',
      sources: [{ name: '科技日报', url: 'https://news.example/ai' }],
    },
    {
      section: 'local',
      summary: '上海轨交新线开通。',
      sources: [{ name: '本地时报', url: 'https://local.example/metro' }],
    },
  ],
};

describe('news API client contracts', () => {
  it('rejects missing csrf_token in /api/v1/me and rejects invalid edition UUID before fetching', async () => {
    let calls = 0;
    await withTestDom(
      {
        url: 'http://web.test/news',
        fetch: (async (input) => {
          calls += 1;
          if (String(input).includes('/api/v1/me')) {
            return meEnvelope({ id: ownerId, csrfToken: null });
          }
          throw new Error(`unexpected fetch: ${String(input)}`);
        }) as typeof fetch,
      },
      async () => {
        const controller = new AbortController();
        await expect(readNewsCsrf(controller.signal)).rejects.toThrow();
        expect(calls).toBe(1);
        expect(() => readEdition('not-a-uuid', controller.signal)).toThrow();
        expect(calls).toBe(1);
      },
    );
  });

  it('rejects non-http(s) source URLs in edition detail responses', async () => {
    await withTestDom(
      {
        url: 'http://web.test/news',
        fetch: async () =>
          okEnvelope({
            ...baseEdition,
            items: [
              {
                section: 'topic',
                summary: 'Unsafe source',
                sources: [{ name: 'Bad', url: 'javascript:alert(1)' }],
              },
            ],
          }),
      },
      async () => {
        await expect(readEdition(editionId, new AbortController().signal)).rejects.toThrow();
      },
    );
  });

  it('sends x-csrf-token and expected HTTP methods for WeChat channel and subscription writes', async () => {
    const calls: Array<{ path: string; method: string; csrf: string | null; body: unknown }> = [];
    await withTestDom(
      {
        url: 'http://web.test/news',
        fetch: (async (input, init) => {
          const path = String(input);
          const method = init?.method ?? 'GET';
          const csrf = new Headers(init?.headers).get('x-csrf-token');
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          calls.push({ path, method, csrf, body });
          if (path === '/api/v1/channels/wechat/pair') {
            return okEnvelope({
              pair_id: bindingId,
              qr_data_url: 'data:image/png;base64,AAAA',
            });
          }
          if (path === '/api/v1/channels/wechat/poll') {
            return okEnvelope({ status: 'bound', binding_id: bindingId });
          }
          if (path === '/api/v1/channels/wechat/test') {
            return okEnvelope({ status: 'accepted' });
          }
          if (path === '/api/v1/channels/wechat' && method === 'DELETE') {
            return okEnvelope({ binding_id: null });
          }
          if (path === '/api/v1/news/subscription' && method === 'PUT') {
            return okEnvelope(baseSubscription);
          }
          throw new Error(`unexpected ${method} ${path}`);
        }) as typeof fetch,
      },
      async () => {
        const { signal } = new AbortController();
        await pairWechat('csrf-news', signal);
        await pollWechat(bindingId, 'csrf-news', signal, '1234');
        await testWechat('csrf-news', signal);
        await unbindWechat('csrf-news', signal);
        await writeSubscription(
          { topics: ['科技'], region: '上海', enabled: true, binding_id: bindingId },
          'csrf-news',
          signal,
        );
        expect(calls).toEqual([
          {
            path: '/api/v1/channels/wechat/pair',
            method: 'POST',
            csrf: 'csrf-news',
            body: undefined,
          },
          {
            path: '/api/v1/channels/wechat/poll',
            method: 'POST',
            csrf: 'csrf-news',
            body: { pair_id: bindingId, pin: '1234' },
          },
          {
            path: '/api/v1/channels/wechat/test',
            method: 'POST',
            csrf: 'csrf-news',
            body: undefined,
          },
          { path: '/api/v1/channels/wechat', method: 'DELETE', csrf: 'csrf-news', body: undefined },
          {
            path: '/api/v1/news/subscription',
            method: 'PUT',
            csrf: 'csrf-news',
            body: { topics: ['科技'], region: '上海', enabled: true, binding_id: bindingId },
          },
        ]);
      },
    );
  });
});

describe('EditionStatuses presentation', () => {
  it.each([
    {
      coverage: 'complete' as const,
      delivery: 'pending' as const,
      cLabel: '采集完成',
      dLabel: '等待投递',
    },
    {
      coverage: 'partial' as const,
      delivery: 'sending' as const,
      cLabel: '部分覆盖',
      dLabel: '正在发送',
    },
    {
      coverage: 'failed' as const,
      delivery: 'accepted' as const,
      cLabel: '采集失败',
      dLabel: '微信已受理',
    },
    {
      coverage: 'complete' as const,
      delivery: 'failed' as const,
      cLabel: '采集完成',
      dLabel: '投递失败',
    },
    {
      coverage: 'partial' as const,
      delivery: 'unknown' as const,
      cLabel: '部分覆盖',
      dLabel: '投递结果未知',
    },
    {
      coverage: 'failed' as const,
      delivery: 'skipped' as const,
      cLabel: '采集失败',
      dLabel: '未投递',
    },
  ])(
    'renders coverage=$coverage and delivery=$delivery labels',
    ({ coverage, delivery, cLabel, dLabel }) => {
      const markup = renderToStaticMarkup(
        createElement(EditionStatuses, {
          edition: { ...baseEdition, coverage, delivery },
        }),
      );
      expect(markup).toContain(cLabel);
      expect(markup).toContain(dLabel);
    },
  );
});

describe('NewsScreen subscription form and history recovery', () => {
  it.each([
    {
      label: 'enabled subscription without WeChat binding',
      subscription: { ...baseSubscription, binding_id: null },
      binding: null,
      expectedAlert: '微信',
    },
    {
      label: 'enabled subscription without account timezone',
      subscription: { ...baseSubscription, timezone_id: null },
      binding: bindingId,
      expectedAlert: '时区',
    },
    {
      label: 'enabled subscription with neither topics nor region',
      subscription: { ...baseSubscription, topics: [], region: null },
      binding: bindingId,
      expectedAlert: '主题',
    },
  ])(
    'blocks client submission inside subscription form without calling /me or PUT for $label',
    async ({ subscription, binding, expectedAlert }) => {
      let meCalls = 0;
      let putCalls = 0;
      await withTestDom(
        {
          url: 'http://web.test/news',
          fetch: (async (input, init) => {
            const url = String(input);
            if (url === '/api/v1/me') {
              meCalls += 1;
              return meEnvelope({ id: ownerId, csrfToken: 'csrf-guard' });
            }
            if (url === '/api/v1/news/subscription' && (!init?.method || init.method === 'GET')) {
              return okEnvelope(subscription);
            }
            if (url === '/api/v1/channels/wechat') return okEnvelope({ binding_id: binding });
            if (url === '/api/v1/news/editions') return okEnvelope({ items: [] });
            if (init?.method === 'PUT') {
              putCalls += 1;
              return okEnvelope(subscription);
            }
            throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${url}`);
          }) as typeof fetch,
        },
        async ({ dom }) => {
          const { container } = await dom.mount(createElement(NewsScreen));
          const form = container.querySelector('form')!;
          await act(async () => {
            form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          });
          const formAlert = form.querySelector('[role="alert"]');
          expect(formAlert !== null).toBe(true);
          expect(formAlert?.textContent).toContain(expectedAlert);
          expect(meCalls).toBe(0);
          expect(putCalls).toBe(0);
        },
      );
    },
  );

  it('saves updated topics and popular city selection with CSRF and recovers independent panel errors', async () => {
    let settingsFail = true;
    let editionsFail = true;
    let savedBody: unknown = null;
    let savedCsrf: string | null = null;

    await withTestDom(
      {
        url: 'http://web.test/news',
        fetch: (async (input, init) => {
          const url = String(input);
          if (url === '/api/v1/me') return meEnvelope({ id: ownerId, csrfToken: 'csrf-save' });
          if (url === '/api/v1/news/subscription' && (!init?.method || init.method === 'GET')) {
            if (settingsFail) return errorEnvelope(503, 'NOT_READY', '设置服务暂不可用');
            return okEnvelope(baseSubscription);
          }
          if (url === '/api/v1/channels/wechat') return okEnvelope({ binding_id: bindingId });
          if (url === '/api/v1/news/editions') {
            if (editionsFail) return errorEnvelope(503, 'NOT_READY', '历史服务暂不可用');
            return okEnvelope({ items: [baseEdition] });
          }
          if (url === '/api/v1/news/subscription' && init?.method === 'PUT') {
            savedCsrf = new Headers(init.headers).get('x-csrf-token');
            savedBody = JSON.parse(String(init.body));
            return okEnvelope({ ...(savedBody as object), timezone_id: 'Asia/Shanghai' });
          }
          throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
        }) as typeof fetch,
      },
      async ({ page, dom }) => {
        const { container } = await dom.mount(createElement(NewsScreen));
        expect(container.querySelectorAll('[role="alert"]')).toHaveLength(2);

        settingsFail = false;
        editionsFail = false;
        await clickButtonByText(container, '重新读取设置');
        await clickButtonByText(container, '重新读取历史');
        expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

        const editionLink = container.querySelector(`a[href="/news/editions/${editionId}"]`)!;
        expect(editionLink.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-16');

        // Select a popular city and add a custom topic
        await clickButtonByText(container, '杭州');
        const hangzhouBtn = [
          ...container.querySelectorAll('[role="group"][aria-label="热门城市"] button'),
        ].find((b) => b.textContent?.trim() === '杭州')!;
        expect(hangzhouBtn.getAttribute('aria-pressed')).toBe('true');

        const customInput = container.querySelector<HTMLInputElement>('#news-custom-topic')!;
        await setControlValue(page, customInput, '半导体');
        await clickButtonByText(container, '添加主题');

        const form = container.querySelector('form')!;
        await act(async () => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(savedCsrf).toBe('csrf-save');
        expect(savedBody).toEqual({
          topics: ['科技', '半导体'],
          region: '杭州',
          enabled: true,
          binding_id: bindingId,
        });
        const status = container.querySelector<HTMLElement>('form p[role="status"]')!;
        expect(status.hidden).toBe(false);
      },
    );
  });
});

describe('EditionScreen detail rendering and Bot discussion flow', () => {
  it('blocks rendering when response edition ID does not match the requested route ID', async () => {
    const { EditionScreen } = await import('../src/features/news/view/edition-screen');
    await withTestDom(
      {
        url: `http://web.test/news/editions/${editionId}`,
        fetch: async () => okEnvelope({ ...baseDetail, id: otherEditionId }),
      },
      async ({ dom }) => {
        const { container } = await dom.mount(createElement(EditionScreen, { id: editionId }));
        expect(container.querySelector('[role="alert"]') !== null).toBe(true);
        expect(container.querySelector('section[aria-labelledby="news-section-topic"]')).toBeNull();
      },
    );
  });

  it('renders grouped topic/local sections with safe external links and reuses Idempotency-Key header on Bot discussion retry', async () => {
    const { EditionScreen } = await import('../src/features/news/view/edition-screen');
    pushed.length = 0;
    const createHeaders: Array<{ key: string | null; csrf: string | null }> = [];
    let createAttempt = 0;

    await withTestDom(
      {
        url: `http://web.test/news/editions/${editionId}`,
        fetch: (async (input, init) => {
          const url = String(input);
          if (url === `/api/v1/news/editions/${editionId}`) return okEnvelope(baseDetail);
          if (url === '/api/v1/me') return meEnvelope({ id: ownerId, csrfToken: 'csrf-discuss' });
          if (url.startsWith('/api/v1/bots') && (!init?.method || init.method === 'GET')) {
            return okEnvelope({
              format: 'avatars-v1',
              items: [
                {
                  id: botId,
                  revision: 1,
                  config: {
                    name: '新闻助手',
                    introduction: '关注新闻',
                    role: '新闻助理',
                    instructions: '整理要点',
                    model_selection: null,
                    tool_ids: [],
                    workspace_ids: [],
                  },
                },
              ],
            });
          }
          if (url.startsWith(`/api/v1/bots/${botId}/conversations`) && init?.method === 'POST') {
            createAttempt += 1;
            const headers = new Headers(init.headers);
            createHeaders.push({
              key: headers.get('idempotency-key'),
              csrf: headers.get('x-csrf-token'),
            });
            if (createAttempt === 1) {
              return errorEnvelope(503, 'NOT_READY', '创建对话暂时失败');
            }
            return okEnvelope({ conversation_id: conversationId });
          }
          throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
        }) as typeof fetch,
      },
      async ({ page, dom }) => {
        const { container } = await dom.mount(createElement(EditionScreen, { id: editionId }));
        const topicSection = container.querySelector(
          'section[aria-labelledby="news-section-topic"]',
        )!;
        const localSection = container.querySelector(
          'section[aria-labelledby="news-section-local"]',
        )!;
        const topicLink = topicSection.querySelector('a')!;
        expect(topicLink.getAttribute('href')).toBe('https://news.example/ai');
        expect(topicLink.getAttribute('target')).toBe('_blank');
        expect(topicLink.getAttribute('rel')).toBe('noreferrer');
        expect(localSection.querySelector('a')?.getAttribute('href')).toBe(
          'https://local.example/metro',
        );

        await clickButtonByText(container, '和 Bot 讨论');
        const select = container.querySelector<HTMLSelectElement>('#discussion-bot')!;
        const submitBtn = container.querySelector<HTMLButtonElement>(
          'form[aria-labelledby="discussion-heading"] button[type="submit"]',
        )!;
        expect(submitBtn.disabled).toBe(true);

        await setControlValue(page, select, botId);
        expect(submitBtn.disabled).toBe(false);

        const form = container.querySelector<HTMLFormElement>(
          'form[aria-labelledby="discussion-heading"]',
        )!;
        // First submit fails -> error alert shown
        await act(async () => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(container.querySelector('[role="alert"]') !== null).toBe(true);
        expect(pushed).toHaveLength(0);

        // Retry reuses the exact same non-empty UUID Idempotency-Key header for the same botId
        await act(async () => {
          form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        expect(createHeaders).toHaveLength(2);
        expect(createHeaders[0]?.key).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );
        expect(createHeaders[1]?.key).toBe(createHeaders[0]?.key);
        expect(createHeaders[0]?.csrf).toBe('csrf-discuss');
        expect(createHeaders[1]?.csrf).toBe('csrf-discuss');
        expect(pushed).toHaveLength(1);
        expect(pushed[0]).toContain(`conversation_id=${conversationId}`);
        expect(pushed[0]).toContain(`news_edition_id=${editionId}`);
      },
    );
  });
});
