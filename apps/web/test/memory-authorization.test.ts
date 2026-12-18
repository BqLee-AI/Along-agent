import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import { withTestDom } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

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

test('memory overview and empty state stay honest when learning is disabled or unbound', async () => {
  for (const scenario of [
    {
      name: 'disabled',
      settings: { revision: 1, chat: false, office: false, binding: null },
      expectedBadge: '自动学习未开启',
      expectedEmptyCopy: '当前未开启自动学习',
    },
    {
      name: 'unbound',
      settings: { revision: 1, chat: true, office: true, binding: null },
      expectedBadge: '待授权后台模型',
      expectedEmptyCopy: '尚未授权后台学习模型',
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

        expect(container.textContent).toContain(scenario.expectedBadge);
        expect(container.textContent).toContain(scenario.expectedEmptyCopy);
        expect(container.textContent).not.toContain('自动沉淀中');
        expect(container.textContent).not.toContain('自动生成记忆');
      },
    );
  }
});
