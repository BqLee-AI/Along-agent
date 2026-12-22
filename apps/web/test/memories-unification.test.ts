import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import {
  changeAccountMemory,
  createAccountMemory,
  readAccountMemory,
  searchUnifiedMemories,
  type UnifiedMemoryCandidate,
  type UnifiedMemorySearchResult,
} from '../src/features/memories/model/account-memory';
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

function screenFetch(handle: TestFetch, browse = false): TestFetch {
  return (input, init) => {
    const path = new URL(String(input), window.location.href).pathname;
    if (path === '/api/v1/me') return meEnvelope();
    if (path === '/api/v1/office/learning') return okEnvelope({ configured: false, roots: [] });
    if (path === `${accountPath}/settings`)
      return okEnvelope({ revision: 1, chat: false, office: false, binding: null });
    if (path === '/api/v1/memories')
      return okEnvelope({ items: browse ? [note] : [], nextCursor: null });
    if (path === accountPath && init?.method !== 'POST')
      return okEnvelope({
        items: browse
          ? [
              {
                id,
                revision: 3,
                status: 'available',
                topic: { category: 'preference', title: '排版' },
              },
            ]
          : [],
        nextCursor: null,
      });
    return handle(input, init);
  };
}

async function loadScreen() {
  // Base UI binds its dialog portal to the document at import time, after withTestDom installs it.
  return (await import('../src/features/memories/view/memories-screen')).default;
}

async function enter(input: HTMLInputElement) {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

test('search encodes filters once, preserves authority refs, and rejects failed or invalid responses', async () => {
  const { signal } = new AbortController();
  const params = {
    query: '  A+13 & B  ',
    limit: 1,
    stores: ['note', 'account'] as ('note' | 'account')[],
    disclosureScope: 'private_readonly' as const,
  };
  await withTestDom({}, async ({ dom }) => {
    dom.setFetch((input: RequestInfo | URL, init?: RequestInit) => {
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
      okEnvelope({ ...result, items: [{ ...hit, refs: [{ ...hit.ref, revision: 0 }] }] }),
      okEnvelope({ ...result, recentBackground: [{ ...background, disclosureScope: 'public' }] }),
    ]) {
      dom.setFetch(() => bad);
      await expect(searchUnifiedMemories(params, signal)).rejects.toThrow();
    }
  });
});

test('validation errors never retry writes without the requested disclosure scope', async () => {
  const { signal } = new AbortController();
  const writes: unknown[] = [];
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        if (String(input) === detailPath)
          return okEnvelope({ id, revision: 3, revisions: [revision] });
        const body = JSON.parse(String(init?.body));
        writes.push(body);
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

test('failed searches never substitute loaded rows or zero hits; clearing restores browsing', async () => {
  await withTestDom(
    {
      fetch: screenFetch((input) => {
        const query = new URL(String(input), window.location.href).searchParams.get('q');
        return query === '便签'
          ? new Response(null, { status: 404 })
          : errorEnvelope(503, 'NOT_READY');
      }, true),
    },
    async ({ page, dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      const noteTile = [...container.querySelectorAll<HTMLButtonElement>('button')].find((item) =>
        item.textContent?.includes('对话便签'),
      )!;
      await act(async () => noteTile.click());
      expect(container.textContent).not.toContain('排版');
      expect(container.querySelector('section[aria-label="对话便签"]')?.textContent).toContain(
        note.content,
      );
      await clickButtonByText(container, '查看全部');
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      for (const term of ['便签', '失败']) {
        await setControlValue(page, input, term);
        await enter(input);
        expect(container.textContent).toContain('暂时无法完成搜索');
        expect(container.textContent).not.toContain('没有直接匹配的记忆');
        expect(container.textContent).not.toContain(note.content);
      }
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click(),
      );
      expect(container.textContent).toContain(note.content);
      expect(container.textContent).toContain('排版');
      expect(container.textContent).not.toContain('暂时无法完成搜索');
    },
  );
});

test('debounce cancels stale requests; Enter searches immediately; incomplete zero hits and off-page background stay distinct', async () => {
  const requests: string[] = [];
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let previous: AbortSignal | null | undefined;
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        const url = new URL(String(input), window.location.href);
        if (url.pathname === `/api/v1/memories/${noteId}`) return okEnvelope(note);
        const q = url.searchParams.get('q')!;
        requests.push(q);
        if (q === '旧') {
          previous = init?.signal;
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
      await setControlValue(page, input, '无');
      await setControlValue(page, input, '旧');
      expect(requests).toEqual([]);
      await started.promise;
      expect(requests).toEqual(['旧']);
      await setControlValue(page, input, '新');
      expect(previous?.aborted).toBe(true);
      await enter(input);
      expect(requests).toEqual(['旧', '新']);
      await act(async () => {
        pending.resolve(okEnvelope(result));
      });
      expect(container.textContent).toContain('个人资料记忆：模型授权尚未同步');
      expect(container.textContent).toContain('对话便签：服务暂时不可用');
      const relevant = container.querySelector('section[aria-label="匹配结果"]')!;
      expect(relevant.textContent).toContain('没有直接匹配的记忆');
      expect(relevant.textContent).not.toContain(background.content);
      const recent = container.querySelector('section[aria-label="最近记录（仅供参考）"]')!;
      expect(recent.textContent).toContain(background.content);
      await act(async () => recent.querySelector('button')!.click());
      expect(document.querySelector('[data-testid="memory-detail-dialog"]')?.textContent).toContain(
        note.content,
      );
    },
  );
});

test('account hits open beyond pagination, keep tier and refs, and office evidence locks the corrected revision private', async () => {
  const writes: unknown[] = [];
  const queries: URLSearchParams[] = [];
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        const url = new URL(String(input), window.location.href);
        if (url.pathname === searchPath) {
          queries.push(url.searchParams);
          return okEnvelope({
            ...result,
            completeness: 'degraded',
            omittedStores: [{ store: 'note', reason: 'policy_blocked' }],
          });
        }
        if (url.pathname === detailPath)
          return okEnvelope({
            id,
            revision: 3,
            revisions: [
              {
                ...revision,
                evidence: [
                  { kind: 'chat', conversationId: id, messageId: noteId, observedAt: date },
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
      expect(queries.at(-1)?.get('q')).toBe('A-13');
      const row = container.querySelector<HTMLButtonElement>(
        'section[aria-label="匹配结果"] button',
      )!;
      for (const text of ['精确匹配', '可用于工具', '排版'])
        expect(row.textContent).toContain(text);
      expect(container.textContent).toContain('部分记忆暂未纳入本次搜索');
      expect(container.textContent).toContain('对话便签：当前权限限制');
      await act(async () => row.click());
      const dialog = document.querySelector('[data-testid="memory-detail-dialog"]')!;
      expect(dialog.textContent).toContain(fields.summary);
      expect(dialog.textContent).toContain(`适用范围：${fields.scope}`);
      expect(dialog.querySelector('ol')?.textContent).toContain('可用于工具');
      await clickButtonByText(dialog, '纠正内容');
      expect(dialog.querySelector<HTMLInputElement>('[value="work_preference"]')?.disabled).toBe(
        true,
      );
      expect(dialog.querySelector<HTMLInputElement>('[value="private_readonly"]')?.checked).toBe(
        true,
      );
      expect(dialog.textContent).toContain('来自飞书或其他办公文档');
      await clickButtonByText(dialog, '保存记忆');
      expect(writes).toEqual([
        [
          `${detailPath}/correct`,
          'POST',
          'csrf-test',
          { ...fields, disclosureScope: 'private_readonly', expectedRevision: 3 },
        ],
      ]);
    },
  );
});

test('withdrawn details stay redacted through page appends and failed resets until a successful refresh', async () => {
  let reset = 0;
  const topic = { category: 'preference', title: '过期的标题' };
  const first = { id, revision: 3, status: 'available', topic };
  const fallback = screenFetch((input) => {
    if (String(input) !== detailPath) throw new Error(`Unexpected request: ${input}`);
    return okEnvelope({
      id,
      revision: 3,
      revisions: [{ ...revision, status: 'withdrawn', fields: null }],
    });
  });
  await withTestDom(
    {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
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
      const row = container.querySelector<HTMLButtonElement>('section[aria-label="偏好"] button')!;
      expect(row.textContent).toContain(topic.title);
      await act(async () => row.click());
      expect(
        document.querySelector('[data-testid="memory-detail-dialog"]')?.textContent,
      ).not.toContain(topic.title);
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="关闭记忆详情"]')!.click(),
      );
      await clickButtonByText(container, '加载更多');
      expect(container.textContent).toContain('第二页');
      expect(container.textContent).toContain('来源已撤回或改版');
      expect(container.textContent).not.toContain(topic.title);
      const refresh = container.querySelector<HTMLButtonElement>('[aria-label="刷新记忆"]')!;
      await act(async () => refresh.click());
      expect(container.textContent).toContain('第二页');
      expect(container.textContent).toContain('来源已撤回或改版');
      expect(container.textContent).not.toContain(topic.title);
      await act(async () => refresh.click());
      expect(container.textContent).toContain('新修订');
      expect(container.textContent).not.toContain('来源已撤回或改版');
      expect(container.textContent).not.toContain('第二页');
    },
  );
});

test('stopped notes stay hidden when the refreshed page still contains the old note', async () => {
  await withTestDom(
    {
      fetch: screenFetch((input) => {
        if (String(input) === `/api/v1/memories/${noteId}/actions/stop-recall`)
          return okEnvelope({ id: noteId, status: 'stopped' });
        throw new Error(`Unexpected request: ${input}`);
      }, true),
    },
    async ({ dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      const row = container.querySelector<HTMLButtonElement>(
        'section[aria-label="对话便签"] button',
      )!;
      await act(async () => row.click());
      const dialog = document.querySelector('[data-testid="memory-detail-dialog"]')!;
      await clickButtonByText(dialog, '停止使用');
      await clickButtonByText(dialog, '确认停用');
      expect(container.textContent).toContain('已停止使用该条记忆');
      expect(container.textContent).not.toContain(note.content);
      expect(container.textContent).toContain('1 条长期认识');
      expect(container.textContent).toContain(fields.title);
    },
  );
});

test('a complete response keeps lexical and semantic hits separate from recent context', async () => {
  await withTestDom(
    {
      fetch: screenFetch(() =>
        okEnvelope({
          ...result,
          items: [
            { ...hit, matchKind: 'literal', rankTier: 1 },
            { ...background, matchKind: 'semantic', rankTier: 1, content: '语义关联的便签' },
          ],
          recentBackground: [],
        }),
      ),
    },
    async ({ page, dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
      await setControlValue(page, input, '排版');
      await enter(input);
      const rows = container.querySelectorAll('li');
      expect(rows[0]?.textContent).toContain('可用于工具');
      expect(rows[1]?.textContent).toContain('语义关联');
      expect(rows[1]?.textContent).not.toContain('仅聊天参考');
      expect(container.textContent).not.toContain('最近记录（仅供参考）');
      expect(container.textContent).not.toContain('未搜到不代表没有记录');
    },
  );
});

test('create starts private and posts explicitly selected tool preferences with CSRF', async () => {
  const writes: unknown[] = [];
  await withTestDom(
    {
      fetch: screenFetch((input, init) => {
        writes.push([
          String(input),
          init?.method,
          new Headers(init?.headers).get('x-csrf-token'),
          JSON.parse(String(init?.body)),
        ]);
        return okEnvelope({ id, revision: 1 });
      }),
    },
    async ({ page, dom }) => {
      const Screen = await loadScreen();
      const { container } = await dom.mount(createElement(Screen));
      await clickButtonByText(container, '新建记忆');
      const dialog = document.querySelector('[data-testid="memory-create-dialog"]')!;
      expect(dialog.querySelector<HTMLInputElement>('[value="private_readonly"]')?.checked).toBe(
        true,
      );
      await setControlValue(
        page,
        dialog.querySelector<HTMLInputElement>('input[id$="-title"]')!,
        fields.title,
      );
      await setControlValue(
        page,
        dialog.querySelector<HTMLTextAreaElement>('textarea')!,
        fields.summary,
      );
      await act(async () =>
        dialog.querySelector<HTMLInputElement>('[value="work_preference"]')!.click(),
      );
      await clickButtonByText(dialog, '保存记忆');
      expect(writes).toEqual([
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
