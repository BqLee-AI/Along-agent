import { describe, expect, it, test } from 'bun:test';
import { act, createElement } from 'react';
import {
  changeAccountMemory,
  createAccountMemory,
  readAccountMemory,
  searchUnifiedMemories,
  type UnifiedMemoryCandidate,
  type UnifiedMemorySearchResult,
} from '../src/features/memories/model/account-memory';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import { clickButtonByText, setControlValue, withTestDom, type TestFetch } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const id = '11111111-1111-4111-8111-111111111111';
const noteId = '22222222-2222-4222-8222-222222222222';
const requestId = '33333333-3333-4333-8333-333333333333';
const date = '2026-12-21T00:00:00Z';
const fields = {
  category: 'preference',
  title: '排版',
  summary: '先写结论',
  scope: '周报',
} as const;
const note = {
  id: noteId,
  ownerId: id,
  content: '便签原文',
  revision: 2,
  status: 'active',
  category: 'goal',
  sourceKind: 'manual',
  expiresAt: null,
  createdAt: date,
  updatedAt: date,
  conversationId: null,
  messageIds: [],
  summaryId: null,
};
const hit: UnifiedMemoryCandidate = {
  ref: { store: 'account', id, revision: 3 },
  refs: [
    { store: 'account', id, revision: 3 },
    { store: 'note', id: noteId, revision: 2 },
  ],
  matchKind: 'exact_id',
  rankTier: 0,
  score: 1000,
  title: '排版',
  scope: '周报',
  content: '编号 A-13',
  updatedAt: date,
  disclosureScope: 'work_preference',
  sourceSummary: { kind: 'manual', readable: true },
};
const background: UnifiedMemoryCandidate = {
  ...hit,
  ref: hit.refs[1]!,
  refs: [hit.refs[1]!],
  title: null,
  content: '仅作背景',
  matchKind: 'recent_context',
  rankTier: 2,
  disclosureScope: 'private_readonly',
};
const result: UnifiedMemorySearchResult = {
  items: [hit],
  recentBackground: [background],
  completeness: 'complete',
  omittedStores: [],
};
const revision = {
  revision: 3,
  status: 'available',
  fields,
  disclosureScope: 'private_readonly',
  evidence: [],
  createdAt: date,
};
const accountPath = '/api/v1/memories/account';
const detailPath = `${accountPath}/items/${id}`;
const searchPath = '/api/v1/memories/search';

function screenFetch(
  handle: TestFetch,
  opts: {
    browse?: boolean;
    settings?: unknown;
    office?: unknown;
    accountItems?: unknown[];
    noteItems?: unknown[];
  } = {},
): TestFetch {
  return (input, init) => {
    const path = new URL(String(input), window.location.href).pathname;
    if (path === '/api/v1/me') return meEnvelope({ id });
    if (path === '/api/v1/office/learning')
      return okEnvelope(opts.office ?? { configured: false, roots: [] });
    if (path === `${accountPath}/settings`) {
      if (opts.settings instanceof Response) return opts.settings;
      if (typeof opts.settings === 'function') return (opts.settings as () => Response)();
      return okEnvelope(
        opts.settings ?? { revision: 1, chat: false, office: false, binding: null },
      );
    }
    if (path === '/api/v1/memories')
      return okEnvelope({ items: opts.noteItems ?? (opts.browse ? [note] : []), nextCursor: null });
    if (path === accountPath && init?.method !== 'POST') {
      const items =
        opts.accountItems ??
        (opts.browse
          ? [
              {
                id,
                revision: 3,
                status: 'available',
                topic: { category: 'preference', title: '排版' },
              },
            ]
          : []);
      return okEnvelope({ items, nextCursor: null });
    }
    return handle(input, init);
  };
}

const loadScreen = async () =>
  (await import('../src/features/memories/view/memories-screen')).default;
const enter = (input: HTMLInputElement) =>
  act(
    async () =>
      void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })),
  );

test('search encodes query/filters once and rejects failed or unwrapped responses', async () => {
  const { signal } = new AbortController();
  const params = {
    query: '  A+13 & B  ',
    limit: 1,
    stores: ['note', 'account'] as ('note' | 'account')[],
    disclosureScope: 'private_readonly' as const,
  };
  await withTestDom({}, async ({ dom }) => {
    dom.setFetch((input, init) => {
      expect(init?.signal).toBe(signal);
      expect(init?.credentials).toBe('same-origin');
      expect(init?.cache).toBe('no-store');
      const url = new URL(String(input), window.location.href);
      expect(url.pathname).toBe(searchPath);
      expect([...url.searchParams]).toEqual([
        ['q', 'A+13 & B'],
        ['limit', '1'],
        ['stores', 'note,account'],
        ['disclosureScope', 'private_readonly'],
      ]);
      return okEnvelope(result);
    });
    expect(await searchUnifiedMemories(params, signal)).toEqual(result);
    for (const bad of [
      new Response(null, { status: 404 }),
      new Response(null, { status: 501 }),
      Response.json(result),
      errorEnvelope(503, 'NOT_READY'),
    ]) {
      dom.setFetch(() => bad);
      await expect(searchUnifiedMemories(params, signal)).rejects.toThrow();
    }
  });
});

test('400 validation errors never retry writes without requested disclosureScope', async () => {
  const { signal } = new AbortController();
  const writes: unknown[] = [];
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        if (String(input) === detailPath)
          return okEnvelope({ id, revision: 3, revisions: [revision] });
        writes.push(JSON.parse(String(init?.body)));
        return errorEnvelope(400, 'VALIDATION_ERROR', 'invalid request body');
      }),
    },
    async () => {
      expect((await readAccountMemory(id, signal)).revisions[0]?.disclosureScope).toBe(
        'private_readonly',
      );
      await expect(
        changeAccountMemory(id, 3, { ...fields, disclosureScope: 'private_readonly' }, signal),
      ).rejects.toThrow('VALIDATION_ERROR');
      await expect(
        createAccountMemory({ ...fields, requestId, disclosureScope: 'work_preference' }, signal),
      ).rejects.toThrow('VALIDATION_ERROR');
      expect(writes).toEqual([
        { ...fields, expectedRevision: 3, disclosureScope: 'private_readonly' },
        { ...fields, requestId, disclosureScope: 'work_preference' },
      ]);
    },
  );
});

test('failed searches never substitute loaded rows; debounce cancels stale requests and keeps omittedStores/background distinct', async () => {
  await withTestDom(
    {
      fetch: screenFetch(
        (input) =>
          new URL(String(input), window.location.href).searchParams.get('q') === '便签'
            ? new Response(null, { status: 404 })
            : errorEnvelope(503, 'NOT_READY'),
        { browse: true },
      ),
    },
    async ({ page, dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      for (const term of ['便签', '失败']) {
        await setControlValue(page, input, term);
        await enter(input);
        expect(container.textContent).toContain('暂时无法完成搜索');
        expect(container.textContent).not.toContain('排版');
      }
      await act(
        async () =>
          void container.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click(),
      );
      expect(container.textContent).toContain('排版');
    },
  );

  const requests: string[] = [];
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let prevSignal: AbortSignal | null | undefined;
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        const q = new URL(String(input), window.location.href).searchParams.get('q')!;
        requests.push(q);
        if (q === '旧') {
          prevSignal = init?.signal;
          started.resolve();
          return pending.promise;
        }
        return okEnvelope({
          ...result,
          items: [],
          completeness: 'incomplete',
          omittedStores: [
            { store: 'account', reason: 'binding_mismatch' },
            { store: 'note', reason: 'unavailable' },
          ],
        });
      }),
    },
    async ({ page, dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      await setControlValue(page, input, '旧');
      await started.promise;
      await setControlValue(page, input, '新');
      expect(prevSignal?.aborted).toBe(true);
      await enter(input);
      expect(requests).toEqual(['旧', '新']);
      await act(async () => void pending.resolve(okEnvelope(result)));
      expect(container.textContent).toContain('个人资料记忆：模型授权尚未同步');
      expect(container.textContent).toContain('对话便签：服务暂时不可用');
      expect(container.querySelector('section[aria-label="匹配结果"]')?.textContent).toContain(
        '没有直接匹配的记忆',
      );
      expect(
        container.querySelector('section[aria-label="最近记录（仅供参考）"]')?.textContent,
      ).toContain(background.content);
    },
  );
});

test('office evidence locks corrected revision private; create starts private and posts explicit work_preference with CSRF', async () => {
  const writes: unknown[] = [];
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        const url = new URL(String(input), window.location.href);
        if (url.pathname === searchPath)
          return okEnvelope({
            ...result,
            completeness: 'degraded',
            omittedStores: [{ store: 'note', reason: 'policy_blocked' }],
          });
        if (url.pathname === detailPath)
          return okEnvelope({
            id,
            revision: 3,
            revisions: [
              {
                ...revision,
                evidence: [
                  {
                    kind: 'office',
                    sourceId: 'doc',
                    version: '1',
                    document: null,
                    paragraphIds: [],
                    observedAt: date,
                  },
                ],
              },
              { ...revision, revision: 2, disclosureScope: 'work_preference' },
            ],
          });
        writes.push([
          url.pathname,
          init?.method,
          new Headers(init?.headers).get('x-csrf-token'),
          JSON.parse(String(init?.body)),
        ]);
        return okEnvelope({ id, revision: 4 });
      }),
    },
    async ({ page, dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      await setControlValue(page, input, 'A-13');
      await enter(input);
      expect(container.textContent).toContain('对话便签：当前权限限制');
      await act(
        async () =>
          void container
            .querySelector<HTMLButtonElement>('section[aria-label="匹配结果"] button')!
            .click(),
      );
      const dialog = document.querySelector('[data-testid="memory-detail-dialog"]')!;
      await clickButtonByText(dialog, '纠正内容');
      expect(dialog.querySelector<HTMLInputElement>('[value="work_preference"]')?.disabled).toBe(
        true,
      );
      expect(dialog.querySelector<HTMLInputElement>('[value="private_readonly"]')?.checked).toBe(
        true,
      );
      await clickButtonByText(dialog, '保存记忆');

      await clickButtonByText(container, '新建记忆');
      const createDlg = document.querySelector('[data-testid="memory-create-dialog"]')!;
      expect(createDlg.querySelector<HTMLInputElement>('[value="private_readonly"]')?.checked).toBe(
        true,
      );
      await setControlValue(
        page,
        createDlg.querySelector<HTMLInputElement>('input[id$="-title"]')!,
        fields.title,
      );
      await setControlValue(
        page,
        createDlg.querySelector<HTMLTextAreaElement>('textarea')!,
        fields.summary,
      );
      await act(
        async () =>
          void createDlg.querySelector<HTMLInputElement>('[value="work_preference"]')!.click(),
      );
      await clickButtonByText(createDlg, '保存记忆');
      expect(writes).toEqual([
        [
          `${detailPath}/correct`,
          'POST',
          'csrf-test',
          { ...fields, disclosureScope: 'private_readonly', expectedRevision: 3 },
        ],
        [
          accountPath,
          'POST',
          'csrf-test',
          {
            ...fields,
            scope: '',
            requestId: expect.any(String),
            disclosureScope: 'work_preference',
          },
        ],
      ]);
    },
  );
});

test('withdrawn details stay redacted through appends and failed refresh until a successful refresh', async () => {
  let reset = 0;
  const topic = { category: 'preference', title: '过期的标题' };
  const first = { id, revision: 3, status: 'available', topic };
  const fallback = screenFetch((input) => {
    if (String(input) !== detailPath) throw new Error(`Unexpected: ${input}`);
    return okEnvelope({
      id,
      revision: 3,
      revisions: [{ ...revision, status: 'withdrawn', fields: null }],
    });
  });
  await withTestDom(
    {
      fetch: (input, init) => {
        const url = new URL(String(input), window.location.href);
        if (url.pathname !== accountPath) return fallback(input, init);
        if (url.searchParams.get('cursor') === noteId)
          return okEnvelope({
            items: [{ ...first, id: noteId, topic: { ...topic, title: '第二页' } }],
            nextCursor: null,
          });
        if (++reset === 2) return errorEnvelope(503, 'NOT_READY');
        return okEnvelope({
          items: [
            reset === 1 ? first : { ...first, revision: 4, topic: { ...topic, title: '新修订' } },
          ],
          nextCursor: noteId,
        });
      },
    },
    async ({ dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      await act(
        async () =>
          void container
            .querySelector<HTMLButtonElement>('section[aria-label="偏好"] button')!
            .click(),
      );
      expect(
        document.querySelector('[data-testid="memory-detail-dialog"]')?.textContent,
      ).not.toContain(topic.title);
      await act(
        async () =>
          void document.querySelector<HTMLButtonElement>('[aria-label="关闭记忆详情"]')!.click(),
      );
      await clickButtonByText(container, '加载更多');
      expect(container.textContent).toContain('来源已撤回或改版');
      const refresh = container.querySelector<HTMLButtonElement>('[aria-label="刷新记忆"]')!;
      await act(async () => void refresh.click());
      expect(container.textContent).toContain('来源已撤回或改版');
      await act(async () => void refresh.click());
      expect(container.textContent).toContain('新修订');
      expect(container.textContent).not.toContain('来源已撤回或改版');
    },
  );
});

describe('memory authorization, unified grouping, and honest learning states', () => {
  it('groups account and legacy memories without manual authorization clutter and recovers settings on refresh', async () => {
    let reads = 0;
    await withTestDom(
      {
        url: 'http://web.test/memories',
        fetch: screenFetch(
          () => {
            throw new Error('unexpected');
          },
          {
            accountItems: [
              {
                id,
                revision: 1,
                status: 'available',
                topic: { category: 'project', title: 'Q4 客户端体验改版' },
              },
            ],
            noteItems: [note],
            settings: () =>
              ++reads === 1
                ? errorEnvelope(500, 'INTERNAL_ERROR')
                : okEnvelope({
                    revision: 2,
                    chat: true,
                    office: false,
                    binding: { provider_id: id, model_id: 'gpt-4o-mini', version_id: noteId },
                  }),
          },
        ),
      },
      async ({ dom }) => {
        const Screen = await loadScreen();
        const { container } = await dom.mount(
          createElement(ModelCatalogProvider, null, createElement(Screen)),
        );
        expect(container.textContent).toContain('Q4 客户端体验改版');
        expect(container.textContent).not.toContain('学习与模型授权');
        expect(container.querySelector('button[aria-label="学习与主动服务设置"]')).toBeNull();
        expect(container.textContent).toContain('学习状态暂不可核验');
        await act(
          async () =>
            void container.querySelector<HTMLButtonElement>('[aria-label="刷新记忆"]')!.click(),
        );
        expect(reads).toBe(2);
        expect(container.textContent).toContain('对话自动沉淀中');
        expect(container.textContent).not.toContain('学习状态暂不可核验');
      },
    );
  });

  it.each([
    {
      name: 'disabled',
      settings: { revision: 1, chat: false, office: false, binding: null },
      badge: '自动学习未开启',
      empty: '当前未开启自动学习',
      forbidden: ['尚未授权后台学习模型', '暂无法核验自动学习设置'],
    },
    {
      name: 'unbound',
      settings: { revision: 1, chat: true, office: true, binding: null },
      badge: '待授权后台模型',
      empty: '尚未授权后台学习模型',
      forbidden: ['当前未开启自动学习', '暂无法核验自动学习设置'],
    },
    {
      name: 'unverified',
      settings: errorEnvelope(500, 'INTERNAL_ERROR'),
      badge: '学习状态暂不可核验',
      empty: '暂无法核验自动学习设置',
      forbidden: ['当前未开启自动学习', '尚未授权后台学习模型'],
    },
  ])(
    'keeps overview and empty state honest when learning is $name',
    async ({ settings, badge, empty, forbidden }) => {
      await withTestDom(
        {
          url: 'http://web.test/memories',
          fetch: screenFetch(
            () => {
              throw new Error('unexpected');
            },
            { settings },
          ),
        },
        async ({ dom }) => {
          const Screen = await loadScreen();
          const { container } = await dom.mount(
            createElement(ModelCatalogProvider, null, createElement(Screen)),
          );
          const overview = container.querySelector('[data-testid="memories-overview-card"]')!;
          const emptyState = container.querySelector('[data-testid="memories-empty-state"]')!;
          expect(overview.textContent).toContain(badge);
          expect(overview.textContent).not.toContain('自动沉淀中');
          expect(emptyState.textContent).toContain(empty);
          expect(emptyState.querySelector('a[href="/connectors?app=feishu"]')).toBeNull();
          for (const text of forbidden) expect(emptyState.textContent).not.toContain(text);
        },
      );
    },
  );
});
