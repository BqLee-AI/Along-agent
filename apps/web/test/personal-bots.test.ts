import { describe, expect, it } from 'bun:test';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import {
  botHref,
  createBotConversation,
  readBotConversations,
  readBots,
  readBotSelection,
  saveBot,
  type PersonalBot,
} from '../src/features/conversations/model/personal-bot';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import {
  useConversationTask,
  type ConversationTask,
} from '../src/features/conversations/viewmodel/use-conversation-task';
import { createBrowserApi } from '../src/shared/http/eden';
import { skillCatalogChanged } from '../src/features/skills/model/skill';
import { largeJpegAvatar, smallJpegAvatar } from './personal-bot-avatar-fixture';
import { createDomHarness } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const cid = '33333333-3333-4333-8333-333333333333';
const secondCid = '44444444-4444-4444-8444-444444444444';
const key = '55555555-5555-4555-8555-555555555555';
const me = { user: { id: b, display_name: 'Owner' }, csrf_token: 'csrf', confirmed_timezone: null };
const empty = { items: [], next_cursor: null };
const scope = {
  introduction: '简介',
  role: '角色',
  instructions: '行为指令',
  model_selection: null,
  tool_ids: [],
  workspace_ids: [],
};
const botA: PersonalBot = { id: a, revision: 1, config: { name: 'Alpha', ...scope } };
const botB: PersonalBot = { id: b, revision: 1, config: { name: 'Beta', ...scope } };
const base = 'http://bots.test';
const signal = () => new AbortController().signal;
const legacySearch = ['browser_search_public_web', 'browser_search_public_web_on_demand'];
const ok = (data: unknown) => okEnvelope(data, { requestId: 'web-bots' });
const rejected = (status: number, code: string, details?: unknown) =>
  errorEnvelope(status, code, 'rejected', { msg: 'failed', requestId: 'web-bots', details });
const listing = (id: string) => ({
  conversation_id: id,
  status: 'open',
  title: '',
  title_message_id: null,
  created_at: '2026-11-26T12:00:00.000000Z',
  last_activity_at: null,
});

async function typeInto(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    el.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value);
    el.dispatchEvent(new window.Event('input', { bubbles: true }));
    el.dispatchEvent(new window.KeyboardEvent('keyup', { bubbles: true }));
    el.blur();
  });
}

describe('Bot transport, pagination, avatar 128 KiB boundary, and concurrency', () => {
  it('paginates readBots, resolves deep links, scopes history cursors, and retries createBotConversation idempotently', async () => {
    const sig = new AbortController().signal;
    const paths: string[] = [];
    const listClient = createBrowserApi(async (input, init) => {
      expect(init?.signal).toBe(sig);
      const url = String(input);
      paths.push(url);
      if (url === '/api/v1/bots?format=avatars-v1')
        return ok({ format: 'avatars-v1', items: [botA], next_cursor: a });
      if (url === `/api/v1/bots?format=avatars-v1&cursor=${a}`)
        return ok({ format: 'avatars-v1', items: [botB] });
      throw new Error(`unexpected: ${url}`);
    });
    expect(await readBots(null, sig, listClient)).toEqual({
      items: [botA, botB],
      nextCursor: null,
    });
    expect(paths).toEqual([
      '/api/v1/bots?format=avatars-v1',
      `/api/v1/bots?format=avatars-v1&cursor=${a}`,
    ]);

    const selClient = createBrowserApi(async (input) => {
      const url = String(input);
      if (url === `/api/v1/conversations/${cid}/bot?include_kind=1`)
        return ok({ bot_id: a, kind: 'proactive' });
      if (url === `/api/v1/bots/${a}?format=avatars-v1`) return ok(botA);
      throw new Error(`unexpected: ${url}`);
    });
    await expect(readBotSelection(null, cid, signal(), selClient)).resolves.toEqual({
      bot: botA,
      conversationKind: 'proactive',
    });
    await expect(readBotSelection(b, cid, signal(), selClient)).rejects.toThrow(
      '此会话不属于所选的 Bot',
    );
    expect(botHref(a, cid)).toBe(`/conversations?bot_id=${a}&conversation_id=${cid}`);

    const pageCursor = 'opaque+cursor/=& ?';
    const posts: string[] = [];
    const convClient = createBrowserApi(async (input, init) => {
      const url = new URL(String(input), base);
      if (url.pathname === '/api/v1/me') return ok(me);
      if (url.pathname === `/api/v1/bots/${a}/conversations` && init?.method === 'GET') {
        const cursor = url.searchParams.get('cursor');
        return ok(
          cursor
            ? { ...empty, items: [listing(secondCid)] }
            : { items: [listing(cid)], next_cursor: pageCursor },
        );
      }
      if (url.pathname === `/api/v1/bots/${a}/conversations` && init?.method === 'POST') {
        const headers = new Headers(init.headers);
        expect(headers.get('x-csrf-token')).toBe('csrf');
        posts.push(headers.get('idempotency-key') ?? 'missing');
        if (posts.length === 1) throw new Error('connection interrupted');
        return ok({ conversation_id: cid });
      }
      throw new Error(`unexpected: ${url}`);
    });
    const first = await readBotConversations(a, null, signal(), convClient);
    expect(first.items.map((i) => i.conversation_id)).toEqual([cid]);
    expect(
      (await readBotConversations(a, first.next_cursor, signal(), convClient)).items.map(
        (i) => i.conversation_id,
      ),
    ).toEqual([secondCid]);
    await expect(createBotConversation(a, key, signal(), convClient)).rejects.toThrow(
      'connection interrupted',
    );
    await expect(createBotConversation(a, key, signal(), convClient)).resolves.toBe(cid);
    expect(posts).toEqual([key, key]);
  });

  it('enforces JPEG validation, 128 KiB codec compression, preflight/413 errors, and revision conflict handling', async () => {
    const limit = 128 * 1024;
    const baseCfg = {
      ...scope,
      name: 'Research',
      avatar: largeJpegAvatar,
      tool_ids: ['list_tasks'],
      workspace_ids: [b],
      skill_ids: [b],
    };
    const bot: PersonalBot = { id: a, revision: 1, config: baseCfg };
    let writes = 0;
    const createClient = createBrowserApi(async (input, init) => {
      if (input === '/api/v1/me') return ok(me);
      writes++;
      expect(JSON.parse(String(init?.body))).toEqual(baseCfg);
      return ok({ ...bot, format: 'avatars-v1' });
    });
    await expect(saveBot(null, baseCfg, signal(), createClient)).resolves.toEqual(bot);
    await expect(
      saveBot(null, { ...baseCfg, avatar: 'https://example.com/a.jpg' }, signal(), createClient),
    ).rejects.toThrow('JPEG');
    expect(writes).toBe(1);

    // Compress large JPEG via browser codec to fit 128 KiB
    const expanded = {
      ...baseCfg,
      introduction: '介'.repeat(2000),
      role: '角'.repeat(4000),
      instructions: '指'.repeat(16000),
    };
    expect(Buffer.byteLength(JSON.stringify({ ...expanded, revision: 1 }))).toBeGreaterThan(limit);
    const expected = { ...expanded, avatar: smallJpegAvatar };
    let closed = false;
    const qualities: number[] = [];
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const origBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: () => ({
          getContext: () => ({ fillRect() {}, drawImage() {} }),
          toDataURL: (type: string, q: number) => {
            expect(type).toBe('image/jpeg');
            qualities.push(q);
            return q === 0.85 ? largeJpegAvatar : smallJpegAvatar;
          },
        }),
      },
    });
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({
        width: 128,
        height: 128,
        close: () => {
          closed = true;
        },
      }),
    });
    try {
      let current = bot;
      const updateClient = createBrowserApi(async (input, init) => {
        if (input === '/api/v1/me') return ok(me);
        const body = String(init?.body);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(limit);
        const { revision, ...cfg } = JSON.parse(body);
        if (revision !== current.revision) return rejected(409, 'STATE_CONFLICT');
        current = { id: a, revision: revision + 1, config: cfg };
        return ok({ ...current, format: 'avatars-v1' });
      });
      await expect(saveBot(bot, expanded, signal(), updateClient)).resolves.toEqual({
        id: a,
        revision: 2,
        config: expected,
      });
      await expect(saveBot(bot, botA.config, signal(), updateClient)).rejects.toMatchObject({
        status: 409,
      });
      expect(qualities).toEqual([0.85, 0.55]);
      expect(closed).toBe(true);
    } finally {
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else Reflect.deleteProperty(globalThis, 'document');
      if (origBitmap) Object.defineProperty(globalThis, 'createImageBitmap', origBitmap);
      else Reflect.deleteProperty(globalThis, 'createImageBitmap');
    }

    // Oversized without avatar rejected before HTTP; transport 413 mapped to 128 KiB message
    const noHttp = createBrowserApi(async () => {
      throw new Error('unexpected');
    });
    await expect(
      saveBot(
        bot,
        {
          ...baseCfg,
          avatar: undefined,
          introduction: '\u0001'.repeat(2000),
          role: '\u0001'.repeat(4000),
          instructions: '\u0001'.repeat(16000),
        },
        signal(),
        noHttp,
      ),
    ).rejects.toThrow('Bot 配置超过 128 KiB');

    const client413 = createBrowserApi(async (input) =>
      input === '/api/v1/me' ? ok(me) : rejected(413, 'PAYLOAD_TOO_LARGE'),
    );
    await expect(saveBot(bot, baseCfg, signal(), client413)).rejects.toThrow(
      'Bot 配置超过 128 KiB',
    );
  });
});

describe('PersonalBotSettings grants, MCP bindings preservation, and workspace navigation sync', () => {
  it('keeps legacy search grants inactive until toggled and preserves mcp_bindings verbatim on edit', async () => {
    const serverId = '66666666-6666-4666-8666-666666666666';
    const bindings = [
      { server_id: serverId, catalog_revision: 3, allowed_tools: ['docs_search', 'docs_fetch'] },
    ];
    let bot: PersonalBot = {
      id: a,
      revision: 1,
      config: {
        ...botA.config,
        avatar: smallJpegAvatar,
        tool_ids: [...legacySearch, 'get_user_prefs'],
        mcp_bindings: bindings,
      },
    };
    const submitted: Array<Record<string, unknown>> = [];

    const dom = createDomHarness();
    const browser = new Window({ url: `${base}/conversations` });
    Object.assign(browser.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
    dom.installWindow(browser);
    const { PersonalBotSettings } =
      await import('../src/features/conversations/view/personal-bot-settings');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), base);
      if (pathname === '/api/v1/me') return ok(me);
      if (pathname === '/api/v1/model-providers') return ok({ items: [], default_selection: null });
      if (pathname === '/api/v1/workspaces' || pathname === '/api/v1/mcp-servers')
        return ok({ items: [] });
      if (pathname === '/api/v1/skills') return ok(empty);
      if (pathname === '/api/v1/browser-use/config') return ok({ enabled: false });
      if (pathname === `/api/v1/bots/${a}`) {
        if (init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          submitted.push(parsed);
          const { revision, ...cfg } = parsed as { revision: number } & PersonalBot['config'];
          bot = { ...bot, config: cfg, revision: revision + 1 };
        }
        return ok({ ...bot, format: 'avatars-v1' });
      }
      throw new Error(`unexpected: ${pathname}`);
    }) as typeof fetch;

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const render = (k: string) =>
      root.render(
        createElement(ModelCatalogProvider, {
          children: createElement(PersonalBotSettings, {
            bot,
            key: k,
            inDialog: false,
            onClose: () => {},
            onSaved: () => {},
          }),
        }),
      );
    const checkbox = () =>
      document.querySelector<HTMLElement>(
        `label[for$="-${CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT}"] [role="checkbox"]`,
      )!;

    try {
      await act(async () => render('v1'));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(checkbox().getAttribute('aria-checked')).toBe('false');
      expect(container.textContent).toContain('docs_search');
      expect(container.textContent).toContain('已失效');

      // Rename without toggling search -> preserves legacy tool_ids and mcp_bindings verbatim
      await typeInto(
        container.querySelector<HTMLInputElement>('input[id$="-name"]')!,
        'Renamed MCP',
      );
      await act(async () =>
        checkbox()
          .closest('form')!
          .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })),
      );
      expect(submitted[0]).toMatchObject({
        name: 'Renamed MCP',
        tool_ids: [...legacySearch, 'get_user_prefs'],
        mcp_bindings: bindings,
      });

      // Enable contextual search -> replaces legacy search grants while keeping mcp_bindings
      await act(async () => render('v2'));
      for (const d of document.querySelectorAll('details')) d.open = true;
      await act(async () => checkbox().closest('label')!.click());
      expect(checkbox().getAttribute('aria-checked')).toBe('true');
      await act(async () =>
        checkbox()
          .closest('form')!
          .dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })),
      );
      expect(submitted[1]).toMatchObject({
        tool_ids: ['get_user_prefs', CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT],
        mcp_bindings: bindings,
      });
    } finally {
      await act(async () => root.unmount());
      await dom.cleanup();
    }
  });

  it('syncs bot list, composer draft, history cursors, bot creation opening, and proactive matter fallback across navigation', async () => {
    const profile = `/profile?bot_id=${a}&conversation_id=${cid}`;
    const browser = new Window({
      url: `${base}${profile}`,
      settings: { device: { prefersReducedMotion: 'reduce' } },
    });
    Object.defineProperty(browser, 'navigation', { value: new browser.EventTarget() });
    Object.assign(browser.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
    const dom = createDomHarness();
    dom.installWindow(browser, { IntersectionObserver: browser.IntersectionObserver });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    try {
      const { AppShell } = await import('../src/shell/view/app-shell');
      const { AssistantScreen } =
        await import('../src/features/conversations/view/assistant-screen');
      const { AppTheme } = await import('../src/shared/ui/app-theme');
      let bot: PersonalBot = { ...botA, config: { ...botA.config, avatar: smallJpegAvatar } };
      let listReads = 0;
      let switchedAccount = false;
      let created = false;
      let newBot: PersonalBot | null = null;
      let openingPending = true;
      let matterUnavailable = true;
      const historyCursors: (string | null)[] = [];
      const navigations: string[] = [];
      const creationKeys: (string | null)[] = [];
      const firstThread = '66666666-6666-4666-8666-666666666666';
      const matterCid = '77777777-7777-4777-8777-777777777777';
      const openingText = '想先从哪一种食材聊起？';

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), base);
        const { pathname } = url;
        if (pathname === '/api/v1/me') return ok(me);
        if (pathname === '/api/v1/model-providers')
          return ok({ items: [], default_selection: null });
        if (pathname === '/api/v1/workspaces') return ok({ items: [] });
        if (pathname === '/api/v1/followup-notices') return ok({ notices: [] });
        if (pathname === '/api/v1/skills' || pathname === `/api/v1/bots/${a}/skills`)
          return ok(empty);
        if (pathname === '/api/v1/bots') {
          if (init?.method === 'POST') {
            creationKeys.push(new Headers(init.headers).get('idempotency-key'));
            if (creationKeys.length === 1) return rejected(503, 'NOT_READY');
            newBot = { id: key, revision: 1, config: JSON.parse(String(init.body)) };
            return ok({ ...newBot, format: 'avatars-v1', opening_conversation_id: firstThread });
          }
          listReads++;
          return ok({
            format: 'avatars-v1',
            items: newBot ? [botB, newBot] : [switchedAccount ? botB : bot],
          });
        }
        if (pathname === `/api/v1/bots/${a}`) {
          if (init?.method === 'POST') {
            const { revision, ...cfg } = JSON.parse(String(init.body)) as {
              revision: number;
            } & PersonalBot['config'];
            bot = { ...bot, config: cfg, revision: revision + 1 };
          }
          return ok({ ...bot, format: 'avatars-v1' });
        }
        if (pathname === `/api/v1/bots/${a}/conversations`) {
          if (init?.method === 'POST') {
            created = true;
            return ok({ conversation_id: secondCid });
          }
          const cursor = url.searchParams.get('cursor');
          historyCursors.push(cursor);
          return ok(
            cursor
              ? empty
              : {
                  items: created ? [listing(secondCid), listing(cid)] : [listing(cid)],
                  next_cursor: 'older',
                },
          );
        }
        if (pathname === `/api/v1/bots/${key}`) return ok({ ...newBot, format: 'avatars-v1' });
        if (pathname === `/api/v1/bots/${key}/conversations`)
          return ok({ items: [listing(firstThread)], next_cursor: null });
        if (pathname.endsWith('/opening')) {
          const current = pathname === `/api/v1/bots/${key}/opening`;
          return ok({
            conversation_id: current ? firstThread : null,
            pending: current && openingPending,
            memory_status: current && !openingPending ? 'available' : null,
            memory_refs: current && !openingPending ? [] : null,
          });
        }
        if (pathname === `/api/v1/proactive-service/conversations/${matterCid}`) {
          if (matterUnavailable) return rejected(503, 'NOT_READY');
          return ok({
            id: key,
            conversationId: matterCid,
            status: 'open',
            availability: 'available',
            title: '核对新版安排',
            summary: '请查看',
            whyNow: '已更新',
            waitingFor: null,
            draftRevision: null,
            deadline: null,
            delivery: null,
            citations: [],
            replies: [],
          });
        }
        if (pathname === `/api/v1/conversations/${firstThread}/bot`)
          return ok({ bot_id: key, kind: 'ordinary' });
        if (pathname === `/api/v1/conversations/${matterCid}/bot`)
          return ok({ bot_id: a, kind: 'proactive' });
        if (pathname === `/api/v1/conversations/${firstThread}/messages`) {
          return ok(
            openingPending
              ? empty
              : {
                  items: [
                    {
                      message_id: firstThread,
                      role: 'assistant',
                      content: openingText,
                      created_at: '2026-11-26T12:00:00.000000Z',
                    },
                  ],
                  next_cursor: null,
                },
          );
        }
        if (pathname.endsWith('/bot')) return ok({ bot_id: a, kind: 'ordinary' });
        if (pathname.endsWith('/messages') || pathname.endsWith('/runs')) return ok(empty);
        throw new Error(`unexpected: ${url}`);
      }) as typeof fetch;

      const router = {
        push: (href: string) => {
          navigations.push(href);
          render(href);
        },
        replace: (href: string) => {
          navigations.push(href);
          render(href);
        },
        back() {},
        forward() {},
        refresh() {},
        prefetch() {},
        bfcacheId: 'test',
      };
      function render(href: string) {
        const { pathname, searchParams } = new URL(href, base);
        browser.history.replaceState(null, '', href);
        root.render(
          createElement(AppRouterContext, {
            value: router,
            children: createElement(PathnameContext, {
              value: pathname,
              children: createElement(SearchParamsContext, {
                value: searchParams,
                children: createElement(AppTheme, {
                  initialMode: 'light',
                  children: createElement(AppShell, {
                    ownerId: switchedAccount ? a : me.user.id,
                    displayName: 'Owner',
                    userAvatar: null,
                    children: pathname === '/profile' ? createElement(AssistantScreen) : null,
                  }),
                }),
              }),
            }),
          }),
        );
      }
      const click = async (label: string) => {
        const btn = [...document.querySelectorAll('button')].find(
          (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label,
        );
        if (!btn || btn.disabled) throw new Error(`Missing button: ${label}`);
        await act(async () => btn.click());
      };

      await act(async () => render(profile));
      const composer = container.querySelector<HTMLTextAreaElement>('#task-message')!;
      await typeInto(composer, '保留草稿');
      await click(`编辑 ${bot.config.name}`);
      const name = document.querySelector<HTMLInputElement>(
        '[data-testid="bot-settings-panel"] input[id$="-name"]',
      )!;
      await typeInto(name, 'Alpha renamed');
      await click('移除头像');
      await act(async () =>
        name.form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })),
      );
      expect(listReads).toBe(2);
      expect(composer.value).toBe('保留草稿');
      expect(container.querySelector('nav[aria-label="Bot 列表"] a')?.textContent).toContain(
        'Alpha renamed',
      );

      await act(async () => render(botHref(a, cid)));
      await click('继续读取会话列表');
      await click('新对话');
      expect(historyCursors).toEqual([null, 'older', null]);
      expect(navigations).toEqual([botHref(a, secondCid)]);

      // Account switch refreshes bot list; new bot creation retries idempotently and reveals opening on focus
      await act(async () => render('/login'));
      switchedAccount = true;
      await act(async () => render('/profile'));
      expect(listReads).toBe(3);
      await click('新建 Bot');
      const newName = document.querySelector<HTMLInputElement>(
        '[role="dialog"] input[id$="-name"]',
      )!;
      await typeInto(newName, '周末厨房');
      await act(async () =>
        newName.form!.dispatchEvent(
          new window.Event('submit', { bubbles: true, cancelable: true }),
        ),
      );
      await act(async () =>
        newName.form!.dispatchEvent(
          new window.Event('submit', { bubbles: true, cancelable: true }),
        ),
      );
      expect(creationKeys).toEqual([expect.any(String), creationKeys[0]]);
      expect(navigations.at(-1)).toBe(botHref(key, firstThread));
      expect(container.textContent).toContain('正在准备第一句话');
      openingPending = false;
      await act(async () => window.dispatchEvent(new window.Event('focus')));
      expect(container.textContent).toContain(openingText);

      // Proactive matter must not fall through to ordinary composer
      await act(async () => render(botHref(a, matterCid)));
      expect(container.querySelector('#task-message')).toBeNull();
      matterUnavailable = false;
      await click('重试读取事项');
      expect(container.querySelector('[aria-label="主动事项内容"] h2')?.textContent).toBe(
        '核对新版安排',
      );
    } finally {
      await act(async () => root.unmount());
      await dom.cleanup();
    }
  });
});

it.each([
  {
    newsEditionId: secondCid,
    withSkill: false,
    withFiles: true,
    toolIds: [CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT],
  },
  {
    newsEditionId: undefined,
    withSkill: true,
    withFiles: true,
    toolIds: [CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT],
  },
])(
  'handles ordinary sends, news-edition file guard, and skill revision 409 refresh (skill=$withSkill)',
  async ({ newsEditionId, withSkill, withFiles, toolIds }) => {
    const text = '今天有哪些值得关注的公开新闻？';
    const dom = createDomHarness();
    const browser = dom.install({ url: `${base}${botHref(a, cid)}` });
    const submitted: Record<string, unknown>[] = [];
    let available = {
      id: key,
      name: 'weekly-report',
      description: 'Notes',
      revision: 1,
      disabled_at: null,
    };
    let archived: Record<string, unknown> | undefined;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), base);
      if (init?.method === 'POST' && url.pathname === '/api/v1/conversations/messages') {
        submitted.push(JSON.parse(String(init.body)));
        if (!withSkill) return rejected(403, 'FORBIDDEN');
        if (submitted.length === 1) {
          available = { ...available, revision: 2 };
          return rejected(409, 'STATE_CONFLICT', { reason: 'SKILL_REVISION_CHANGED' });
        }
        archived = {
          message_id: b,
          role: 'user',
          content: text,
          created_at: '2026-11-26T12:00:00.000000Z',
          skill: { id: key, name: available.name, revision: 2 },
        };
        const sse = [
          {
            type: 'thread.started',
            payload: {
              stream_protocol_version: 'v2',
              ruleset_id: 'rules-v1',
              tzdb_version: '2026a',
              authorization_revision: 'delegation/1',
              execution_lifecycle: 'server-owned',
            },
          },
          {
            type: 'thread.completed',
            payload: {
              approval_id: null,
              goal_result: {
                status: 'completed',
                outcomes: [{ description: '完成', status: 'achieved', receipt_refs: [] }],
                clarification: null,
                answer: '已完成',
              },
            },
          },
        ]
          .map(
            ({ type, payload }, i) =>
              `data: ${JSON.stringify({ protocol_version: 'v2', seq: i + 1, type, payload: { conversation_id: cid, run_id: secondCid, ...payload }, request_id: 'web-bots' })}\n\n`,
          )
          .join('');
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/api/v1/me') return ok(me);
      if (url.pathname === `/api/v1/bots/${a}/skills`)
        return ok({ items: [{ ...available, allowed_tools: null }] });
      if (url.pathname === `/api/v1/conversations/${cid}/runs`) return ok(empty);
      if (url.pathname === `/api/v1/conversations/${cid}/messages`)
        return ok({ ...empty, items: archived ? [archived] : [] });
      if (url.pathname === `/api/v1/conversations/${cid}/runs/${secondCid}`)
        return ok({
          run_id: secondCid,
          conversation_id: cid,
          execution: 'harness',
          model_selection: { state: 'legacy_unavailable' },
          status: 'done',
          attempt_id: b,
          attempt_no: 1,
          waiting: null,
          can_resume: false,
        });
      throw new Error(`unexpected: ${url}`);
    }) as typeof fetch;

    const root = createRoot(document.createElement('div'));
    let task!: ConversationTask;
    function Consumer() {
      task = useConversationTask({
        botId: a,
        conversationId: cid,
        newsEditionId,
        workspaceIds: [],
        toolIds,
        skillIds: withSkill ? [key] : [],
      });
      return null;
    }
    try {
      await act(async () => root.render(createElement(Consumer)));
      await act(async () => {
        task.setInput(text);
        if (withSkill) task.setSkill({ id: key, name: available.name, revision: 1 });
      });
      if (withFiles) {
        await act(async () => {
          await task.addFiles([new File(['仅用于本地处理'], 'note.txt')]);
        });
        if (newsEditionId) expect(task.fileError?.message).toContain('新闻简报');
      }
      await act(async () => {
        await task.send();
      });
      expect(submitted[0]).toMatchObject({ conversation_id: cid, raw_text: text });
      expect(submitted[0]).not.toHaveProperty('web_search');
      expect(submitted[0]).not.toHaveProperty('model_selection');
      if (newsEditionId) expect(submitted[0]).toHaveProperty('news_edition_id', newsEditionId);
      if (!withSkill) return;

      expect(task.error).toContain('请刷新技能');
      await act(async () => browser.dispatchEvent(new browser.Event(skillCatalogChanged)));
      await act(async () => task.setSkill({ id: key, name: available.name, revision: 2 }));
      await act(async () => {
        await task.send();
      });
      expect(submitted[1]?.skill).toEqual({ id: key, revision: 2 });
      expect(task.messages[0]?.skill).toEqual({ id: key, name: available.name, revision: 2 });
    } finally {
      await act(async () => root.unmount());
      await dom.cleanup();
    }
  },
);
