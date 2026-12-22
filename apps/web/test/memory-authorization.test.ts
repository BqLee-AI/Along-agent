import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import { withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const accountItemId = '22222222-2222-4222-8222-222222222222';
const legacyItemId = '33333333-3333-4333-8333-333333333333';

const envelope = (data: unknown) => okEnvelope(data);

test('unified memory view groups account and legacy memories by semantic dimension without manual authorization clutter', async () => {
  await withTestDom(
    {
      url: 'http://web.test/memories',
      fetch: (async (input: RequestInfo | URL) => {
        switch (new URL(String(input), window.location.href).pathname) {
          case '/api/v1/me':
            return envelope({
              user: { id: ownerId, display_name: 'Tester' },
              csrf_token: 'test',
              confirmed_timezone: null,
            });
          case '/api/v1/memories':
            return envelope({
              items: [
                {
                  id: legacyItemId,
                  ownerId,
                  sourceKind: 'manual',
                  category: 'preference',
                  content: '周报尽量先写结论再附细节',
                  revision: 1,
                  status: 'active',
                  expiresAt: null,
                  conversationId: null,
                  messageIds: [],
                  summaryId: null,
                  createdAt: '2026-12-16T00:00:00Z',
                  updatedAt: '2026-12-16T00:00:00Z',
                },
              ],
              nextCursor: null,
            });
          case '/api/v1/memories/account':
            return envelope({
              items: [
                {
                  id: accountItemId,
                  revision: 1,
                  status: 'available',
                  topic: { category: 'project', title: 'Q4 客户端体验改版' },
                },
              ],
              nextCursor: null,
            });
          case '/api/v1/memories/account/settings':
            return envelope({
              revision: 1,
              chat: true,
              office: true,
              binding: {
                provider_id: 'openai',
                model_id: 'gpt-4o-mini',
                version_id: 'v1',
              },
            });
          case '/api/v1/office/learning':
            return envelope({
              configured: true,
              connections: {
                documents: { state: 'connected', name: 'Tester' },
                calendar: { state: 'disconnected', name: null },
              },
              roots: [
                {
                  id: '44444444-4444-4444-8444-444444444444',
                  kind: 'drive',
                  title: '我的云盘',
                  status: 'ready',
                  checkedAt: '2026-12-16T00:00:00Z',
                  coverage: [{ format: 'docx', state: 'read', count: 4 }],
                },
              ],
              formats: { supported: ['docx_plain_text'], unsupported: [] },
            });
          default:
            throw new Error(`Unexpected request: ${input}`);
        }
      }) as typeof fetch,
    },
    async ({ dom }) => {
      // Dynamic import after installWindow so Base UI Dialog portals bind cleanly in Happy DOM.
      const { default: MemoriesScreen } =
        await import('../src/features/memories/view/memories-screen');
      const { container } = await dom.mount(
        createElement(ModelCatalogProvider, null, createElement(MemoriesScreen)),
      );

      expect(container.textContent).toContain('2 条长期认识');
      expect(container.textContent).toContain('Q4 客户端体验改版');
      expect(container.textContent).toContain('周报尽量先写结论再附细节');
      expect(container.textContent).not.toContain('原有记忆');
      expect(container.textContent).not.toContain('账号共享记忆');
      expect(container.textContent).not.toContain('学习与模型授权');
      expect(container.querySelector('button[aria-label="学习与主动服务设置"]')).toBeNull();
      expect(document.body.querySelector('[data-testid="memory-learning-dialog"]')).toBeNull();

      // Dimension tile filters cleanly to 项目 only.
      const projectTile = [...container.querySelectorAll('button')].find((item) =>
        item.textContent?.includes('推进中的事项与背景'),
      );
      expect(projectTile).toBeDefined();
      await act(async () => projectTile!.click());
      expect(container.textContent).toContain('Q4 客户端体验改版');
      expect(container.textContent).not.toContain('周报尽量先写结论再附细节');

      // Clicking 新建记忆 opens the floating creation dialog cleanly.
      const createButton = [...container.querySelectorAll('button')].find(
        (item) => item.textContent?.trim() === '新建记忆',
      );
      expect(createButton).toBeDefined();
      await act(async () => createButton!.click());
      expect(document.body.querySelector('[data-testid="memory-create-dialog"]')).not.toBeNull();
    },
  );
});

test('refresh retries unavailable learning settings and replaces both unverified messages', async () => {
  let reads = 0;
  await withTestDom(
    {
      url: 'http://web.test/memories',
      fetch: (input: RequestInfo | URL) => {
        switch (new URL(String(input), window.location.href).pathname) {
          case '/api/v1/memories/account/settings':
            if (++reads === 1) return errorEnvelope(500, 'INTERNAL_ERROR');
            return envelope({
              revision: 2,
              chat: true,
              office: false,
              binding: { provider_id: ownerId, model_id: 'test', version_id: accountItemId },
            });
          case '/api/v1/memories':
          case '/api/v1/memories/account':
            return envelope({ items: [], nextCursor: null });
          case '/api/v1/office/learning':
            return envelope({ configured: false, roots: [] });
          default:
            throw new Error(`Unexpected request: ${input}`);
        }
      },
    },
    async ({ dom }) => {
      // Base UI's dialog portal must bind after withTestDom installs the document.
      const { default: MemoriesScreen } =
        await import('../src/features/memories/view/memories-screen');
      const { container } = await dom.mount(createElement(MemoriesScreen));
      expect(container.textContent).toContain('学习状态暂不可核验');
      expect(container.textContent).toContain('暂无法核验自动学习设置');
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="刷新记忆"]')!.click(),
      );
      expect(reads).toBe(2);
      expect(container.textContent).toContain('对话自动沉淀中');
      expect(container.textContent).toContain('已授权来源的要点会自动沉淀');
      expect(container.textContent).not.toContain('学习状态暂不可核验');
      expect(container.textContent).not.toContain('暂无法核验自动学习设置');
    },
  );
});

test('memory overview and empty state stay honest when learning is disabled, unbound, or unverified', async () => {
  for (const scenario of [
    {
      name: 'disabled',
      settings: { revision: 1, chat: false, office: false, binding: null } as const,
      expectedBadge: '自动学习未开启',
      expectedEmptyCopy: '当前未开启自动学习',
      forbiddenEmpty: ['自动学习已开启', '尚未授权后台学习模型', '暂无法核验自动学习设置'],
    },
    {
      name: 'unbound',
      settings: { revision: 1, chat: true, office: true, binding: null } as const,
      expectedBadge: '待授权后台模型',
      expectedEmptyCopy: '尚未授权后台学习模型',
      forbiddenEmpty: ['当前未开启自动学习', '暂无法核验自动学习设置'],
    },
    {
      name: 'unverified',
      settings: null,
      expectedBadge: '学习状态暂不可核验',
      expectedEmptyCopy: '暂无法核验自动学习设置',
      forbiddenEmpty: ['当前未开启自动学习', '尚未授权后台学习模型'],
    },
  ]) {
    await withTestDom(
      {
        url: 'http://web.test/memories',
        fetch: (async (input: RequestInfo | URL) => {
          switch (new URL(String(input), window.location.href).pathname) {
            case '/api/v1/me':
              return envelope({
                user: { id: ownerId, display_name: 'Tester' },
                csrf_token: 'test',
                confirmed_timezone: null,
              });
            case '/api/v1/memories':
              return envelope({ items: [], nextCursor: null });
            case '/api/v1/memories/account':
              return envelope({ items: [], nextCursor: null });
            case '/api/v1/memories/account/settings':
              if (scenario.settings === null) {
                return new Response(
                  JSON.stringify({
                    code: 1,
                    error: { code: 'INTERNAL_ERROR', message: 'unavailable' },
                    request_id: 'req-unverified',
                  }),
                  { status: 500, headers: { 'content-type': 'application/json' } },
                );
              }
              return envelope(scenario.settings);
            case '/api/v1/office/learning':
              return envelope({
                configured: false,
                connections: {
                  documents: { state: 'disconnected', name: null },
                  calendar: { state: 'disconnected', name: null },
                },
                roots: [],
                formats: { supported: [], unsupported: [] },
              });
            default:
              throw new Error(`Unexpected request (${scenario.name}): ${input}`);
          }
        }) as typeof fetch,
      },
      async ({ dom }) => {
        const { default: MemoriesScreen } =
          await import('../src/features/memories/view/memories-screen');
        const { container } = await dom.mount(
          createElement(ModelCatalogProvider, null, createElement(MemoriesScreen)),
        );

        const overview = container.querySelector('[data-testid="memories-overview-card"]');
        const emptyState = container.querySelector('[data-testid="memories-empty-state"]');
        expect(overview).not.toBeNull();
        expect(emptyState).not.toBeNull();

        expect(overview!.textContent).toContain(scenario.expectedBadge);
        expect(overview!.textContent).not.toContain('自动沉淀中');
        expect(overview!.textContent).not.toContain('右上角设置');

        expect(emptyState!.textContent).toContain(scenario.expectedEmptyCopy);
        expect(emptyState!.textContent).not.toContain('自动沉淀');
        expect(emptyState!.textContent).not.toContain('右上角设置');
        expect(emptyState!.textContent).not.toContain('扫码连接飞书');
        expect(emptyState!.querySelector('a[href="/connectors?app=feishu"]')).toBeNull();
        for (const forbidden of scenario.forbiddenEmpty) {
          expect(emptyState!.textContent).not.toContain(forbidden);
        }
      },
    );
  }
});
