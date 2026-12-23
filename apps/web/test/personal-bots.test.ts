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
import { smallJpegAvatar } from './personal-bot-avatar-fixture';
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

function listing(id: string) {
  return {
    conversation_id: id,
    status: 'open',
    title: '',
    title_message_id: null,
    created_at: '2026-11-26T12:00:00.000000Z',
    last_activity_at: null,
  };
}

describe('Bot navigation and settings over the Web proxy', () => {
  it('reads old-style deep links by an authenticated parent lookup, and refuses a mismatched explicit parent', async () => {
    const requests: string[] = [];
    const client = createBrowserApi(async (input, init) => {
      expect(init?.method).toBe('GET');
      const url = String(input);
      requests.push(url);
      if (url === `/api/v1/conversations/${cid}/bot?include_kind=1`)
        return ok({ bot_id: a, kind: 'proactive' });
      if (url === `/api/v1/bots/${a}?format=avatars-v1`) return ok(botA);
      throw new Error(`unexpected request: ${url}`);
    });
    await expect(readBotSelection(null, cid, signal(), client)).resolves.toEqual({
      bot: botA,
      conversationKind: 'proactive',
    });
    await expect(readBotSelection(b, cid, signal(), client)).rejects.toThrow(
      '此会话不属于所选的 Bot',
    );
    expect(requests).toEqual([
      `/api/v1/conversations/${cid}/bot?include_kind=1`,
      `/api/v1/bots/${a}?format=avatars-v1`,
      `/api/v1/conversations/${cid}/bot?include_kind=1`,
    ]);
    expect(botHref(a, cid)).toBe(`/conversations?bot_id=${a}&conversation_id=${cid}`);
  });

  it('scopes every history page to the selected Bot, forwarding the opaque cursor and abort signal', async () => {
    const pageCursor = 'opaque+cursor/=& ?';
    const controller = new AbortController();
    const calls: [string, string | null][] = [];
    const client = createBrowserApi(async (input, init) => {
      const url = new URL(String(input), base);
      const cursor = url.searchParams.get('cursor');
      calls.push([url.pathname, cursor]);
      expect(init?.method).toBe('GET');
      expect(init?.signal).toBe(controller.signal);
      if (url.pathname === `/api/v1/bots/${a}/conversations`) {
        return ok(
          cursor
            ? { ...empty, items: [listing(secondCid)] }
            : { items: [listing(cid)], next_cursor: pageCursor },
        );
      }
      if (url.pathname === `/api/v1/bots/${b}/conversations`) return ok(empty);
      throw new Error(`unexpected request: ${url}`);
    });
    const first = await readBotConversations(a, null, controller.signal, client);
    expect(first.items.map((item) => item.conversation_id)).toEqual([cid]);
    const next = await readBotConversations(a, first.next_cursor, controller.signal, client);
    expect(next.items.map((item) => item.conversation_id)).toEqual([secondCid]);
    expect(await readBotConversations(b, null, controller.signal, client)).toEqual(empty);
    expect(calls).toEqual([
      [`/api/v1/bots/${a}/conversations`, null],
      [`/api/v1/bots/${a}/conversations`, pageCursor],
      [`/api/v1/bots/${b}/conversations`, null],
    ]);
  });

  it('only creates an empty conversation on explicit submit and keeps the same key for a deliberate retry', async () => {
    const posts: string[] = [];
    const client = createBrowserApi(async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return ok(me);
      if (url === `/api/v1/bots/${a}/conversations?limit=20` && init?.method === 'GET')
        return ok(empty);
      if (url !== `/api/v1/bots/${a}/conversations` || init?.method !== 'POST')
        throw new Error(`unexpected request: ${url}`);
      expect(JSON.parse(String(init.body))).toEqual({});
      const headers = new Headers(init.headers);
      expect(headers.get('x-csrf-token')).toBe('csrf');
      posts.push(headers.get('idempotency-key') ?? 'missing');
      if (posts.length === 1) throw new Error('connection interrupted after send');
      return ok({ conversation_id: cid });
    });
    await readBotConversations(a, null, signal(), client);
    expect(posts).toEqual([]);
    await expect(createBotConversation(a, key, signal(), client)).rejects.toThrow(
      'connection interrupted',
    );
    expect(posts).toEqual([key]);
    await expect(createBotConversation(a, key, signal(), client)).resolves.toBe(cid);
    expect(posts).toEqual([key, key]);
  });

  it('writes a complete config with the edited Bot revision, never updating or replaying through another Bot', async () => {
    let alpha = botA;
    let writes = 0;
    const client = createBrowserApi(async (input, init) => {
      const url = String(input);
      if (url === '/api/v1/me') return ok(me);
      if (url === '/api/v1/bots?format=avatars-v1' && init?.method === 'GET')
        return ok({ format: 'avatars-v1', items: [alpha, botB] });
      if (url === `/api/v1/bots/${a}?format=avatars-v1` && init?.method === 'POST') {
        writes++;
        expect(new Headers(init.headers).get('x-csrf-token')).toBe('csrf');
        const { revision, ...config } = JSON.parse(String(init.body));
        if (revision !== alpha.revision) return rejected(409, 'STATE_CONFLICT');
        alpha = { id: a, revision: revision + 1, config };
        return ok({ ...alpha, format: 'avatars-v1' });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const config = {
      ...botA.config,
      role: '另一个角色',
      model_selection: { provider_id: b, model_id: 'chosen' },
      tool_ids: ['workspace_read'],
      workspace_ids: [key],
      skill_ids: [secondCid],
    };
    await expect(saveBot(botA, config, signal(), client)).resolves.toEqual({
      id: a,
      config,
      revision: 2,
    });
    await expect(saveBot(botA, botA.config, signal(), client)).rejects.toMatchObject({
      status: 409,
    });
    expect(writes).toBe(2);
    expect((await readBots(null, signal(), client)).items).toEqual([alpha, botB]);
  });

  it('keeps both legacy search grants inactive until the contextual checkbox is enabled and saved', async () => {
    const dom = createDomHarness();
    dom.install({ url: base });
    // Base UI decides whether it can mount a portal when the module is loaded.
    const { PersonalBotSettings } =
      await import('../src/features/conversations/view/personal-bot-settings');
    let bot = {
      ...botA,
      config: { ...botA.config, tool_ids: [...legacySearch, 'get_user_prefs'] },
    };
    const writes: string[][] = [];
    globalThis.fetch = (async (input, init) => {
      const { pathname } = new URL(String(input), base);
      if (pathname === '/api/v1/me') return ok(me);
      if (pathname === '/api/v1/model-providers') return ok({ items: [], default_selection: null });
      if (pathname === '/api/v1/workspaces') return ok({ items: [] });
      if (pathname === '/api/v1/skills') return ok(empty);
      if (pathname === `/api/v1/bots/${a}`) {
        if (init?.method === 'POST') {
          const { revision, ...config } = JSON.parse(String(init.body)) as {
            revision: number;
          } & PersonalBot['config'];
          writes.push(config.tool_ids);
          bot = { ...bot, config, revision: revision + 1 };
        }
        return ok(bot);
      }
      throw new Error(`unexpected request: ${pathname}`);
    }) as typeof fetch;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const render = (key: string) =>
      root.render(
        createElement(ModelCatalogProvider, {
          children: createElement(PersonalBotSettings, {
            bot,
            key,
            onClose: () => undefined,
            onSaved: () => undefined,
          }),
        }),
      );
    const checkbox = () =>
      document.querySelector<HTMLElement>(
        `label[for$="-${CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT}"] [role="checkbox"]`,
      )!;
    const submit = () => {
      const form = checkbox().closest('form')!;
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    };
    try {
      await act(async () => render('original'));
      expect(document.querySelector('[data-testid="bot-settings-panel"]')).not.toBeNull();
      expect(checkbox().getAttribute('aria-checked')).toBe('false');
      const description = document.getElementById(checkbox().getAttribute('aria-describedby')!);
      expect(description?.textContent).toContain('本轮及前文由你提出的公开主题');
      expect(description?.textContent).toContain('重新勾选并保存');
      await act(async () => submit());
      expect(writes).toEqual([[...legacySearch, 'get_user_prefs']]);

      await act(async () => render('upgrade'));
      for (const detail of document.querySelectorAll('details')) detail.open = true;
      await act(async () => checkbox().closest('label')!.click());
      expect(checkbox().getAttribute('aria-checked')).toBe('true');
      expect(writes).toHaveLength(1);
      await act(async () => submit());
      expect(writes.at(-1)).toEqual(['get_user_prefs', CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT]);
    } finally {
      await act(async () => root.unmount());
      await dom.cleanup();
    }
  });

  it('refreshes same-Bot history and keeps the workspace and chat lists in sync across navigation', async () => {
    const profile = `/profile?bot_id=${a}&conversation_id=${cid}`;
    // This DOM test exercises navigation and data, not Happy DOM's animation simulation.
    const browser = new Window({
      url: `${base}${profile}`,
      settings: { device: { prefersReducedMotion: 'reduce' } },
    });
    // Model a browser with the Navigation API so the shell does not install its
    // document-lifetime history shim in this disposable test window.
    Object.defineProperty(browser, 'navigation', { value: new browser.EventTarget() });
    // React DOM loads before Happy DOM and may use its legacy change-event path.
    const legacyEvents = ['attachEvent', 'detachEvent'].map(
      (name) =>
        [name, Object.getOwnPropertyDescriptor(browser.HTMLElement.prototype, name)] as const,
    );
    Object.assign(browser.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
    const dom = createDomHarness();
    dom.installWindow(browser, { IntersectionObserver: browser.IntersectionObserver });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      // Base UI must first evaluate with a document to mount the settings portal.
      const { AppShell } = await import('../src/shell/view/app-shell');
      const { AssistantScreen } =
        await import('../src/features/conversations/view/assistant-screen');
      const { AppTheme } = await import('../src/shared/ui/app-theme');
      let bot: PersonalBot = { ...botA, config: { ...botA.config, avatar: smallJpegAvatar } };
      let listReads = 0;
      let switchedAccount = false;
      let created = false;
      const historyCursors: (string | null)[] = [];
      const navigations: string[] = [];
      const newBotId = key;
      const firstThread = '66666666-6666-4666-8666-666666666666';
      let newBot: PersonalBot | null = null;
      let openingPending = true;
      const creationKeys: (string | null)[] = [];
      const openingText = '想先从哪一种食材聊起？';
      const matterCid = '77777777-7777-4777-8777-777777777777';
      const matterReads: string[] = [];
      let matterUnavailable = true;
      const relation = (botId: string, url: URL, kind: 'ordinary' | 'proactive' = 'ordinary') =>
        ok({ bot_id: botId, ...(url.searchParams.get('include_kind') === '1' ? { kind } : {}) });
      globalThis.fetch = (async (input, init) => {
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
            newBot = { id: newBotId, revision: 1, config: JSON.parse(String(init.body)) };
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
            const { revision, ...config } = JSON.parse(String(init.body)) as {
              revision: number;
            } & PersonalBot['config'];
            bot = { ...bot, config, revision: revision + 1 };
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
        if (pathname === `/api/v1/bots/${newBotId}`) return ok({ ...newBot, format: 'avatars-v1' });
        if (pathname.endsWith('/opening')) {
          const current = pathname === `/api/v1/bots/${newBotId}/opening`;
          return ok({
            conversation_id: current ? firstThread : null,
            pending: current && openingPending,
            memory_status: current && !openingPending ? 'available' : null,
            memory_refs: current && !openingPending ? [] : null,
          });
        }
        if (
          [firstThread, cid, secondCid, matterCid].some(
            (id) => pathname === `/api/v1/proactive-service/conversations/${id}`,
          )
        ) {
          matterReads.push(pathname);
          if (matterUnavailable || !pathname.endsWith(`/${matterCid}`))
            return rejected(503, 'NOT_READY');
          return ok({
            id: key,
            conversationId: matterCid,
            status: 'open',
            availability: 'available',
            title: '核对新版安排',
            summary: '请查看调整后的事项。',
            whyNow: '安排已更新',
            waitingFor: null,
            draftRevision: null,
            deadline: null,
            delivery: null,
            citations: [],
            replies: [],
          });
        }
        if (pathname === `/api/v1/bots/${newBotId}/conversations`)
          return ok({
            items: [listing(firstThread)],
            next_cursor: null,
          });
        if (pathname === `/api/v1/conversations/${firstThread}/bot`) return relation(newBotId, url);
        if (pathname === `/api/v1/conversations/${matterCid}/bot`)
          return relation(a, url, 'proactive');
        if (pathname === `/api/v1/conversations/${firstThread}/runs`) return ok(empty);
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
        for (const id of [cid, secondCid]) {
          if (pathname === `/api/v1/conversations/${id}/bot`) return relation(a, url);
          if (
            pathname === `/api/v1/conversations/${id}/messages` ||
            pathname === `/api/v1/conversations/${id}/runs`
          )
            return ok(empty);
        }
        throw new Error(`unexpected request: ${url}`);
      }) as typeof fetch;
      const router = {
        push(href: string) {
          navigations.push(href);
          render(href);
        },
        back() {},
        forward() {},
        refresh() {},
        replace(href: string) {
          navigations.push(href);
          render(href);
        },
        prefetch() {},
        bfcacheId: 'workspace-test',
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
      const sidebarBot = () => container.querySelector('nav[aria-label="Bot 列表"] a');
      const workspaceBot = () => container.querySelector('ul[aria-label="我的 Bot"] a');
      const historyLink = (id: string) =>
        container.querySelector(`[data-testid="conversation-sidebar"] a[href="${botHref(a, id)}"]`);
      const click = async (label: string) => {
        const button = [...document.querySelectorAll('button')].find(
          (item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label,
        );
        if (!button || button.disabled) throw new Error(`Missing enabled button: ${label}`);
        await act(async () => button.click());
      };
      async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
        await act(async () => {
          element.focus();
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(
            element,
            value,
          );
          element.dispatchEvent(new window.Event('input', { bubbles: true }));
          element.dispatchEvent(new window.KeyboardEvent('keyup', { bubbles: true }));
          element.blur();
        });
      }

      await act(async () => render(profile));
      const noticesTrigger = () => container.querySelector('button[aria-label^="复查通知"]');
      expect(noticesTrigger()?.closest('nav')?.getAttribute('aria-label')).toBe('工作区工具');
      expect(listReads).toBe(1);
      expect(sidebarBot()?.querySelector('img')?.getAttribute('src')).toBe(smallJpegAvatar);
      expect(workspaceBot()?.querySelector('img')?.getAttribute('src')).toBe(smallJpegAvatar);

      const composer = container.querySelector<HTMLTextAreaElement>('#task-message')!;
      expect(composer).not.toBeNull();
      expect(matterReads).toEqual([]);
      const draft = '不应因列表更新而丢失的草稿';
      await typeInto(composer, draft);
      await click('新建 Bot');
      expect(document.querySelector('[role="dialog"] input[id$="-name"]')).not.toBeNull();
      await click('取消');
      expect(listReads).toBe(1);
      expect(navigations).toEqual([]);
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
      for (const link of [sidebarBot(), workspaceBot()]) {
        expect(link?.textContent).toContain('Alpha renamed');
        expect(link?.querySelector('img')).toBeNull();
      }
      expect(container.querySelector('#task-message')).toBe(composer);
      expect(composer.getAttribute('aria-label')).toBe('发给 Alpha renamed 的消息');
      expect(composer.value).toBe(draft);
      expect(navigations).toEqual([]);

      await act(async () => render(botHref(a, cid)));
      expect(historyLink(cid)?.getAttribute('aria-current')).toBe('page');
      await click('继续读取会话列表');
      expect(historyCursors).toEqual([null, 'older']);
      await click('新对话');
      expect(navigations).toEqual([botHref(a, secondCid)]);
      expect(historyCursors).toEqual([null, 'older', null]);
      expect(historyLink(secondCid)?.getAttribute('aria-current')).toBe('page');
      expect(historyLink(cid)).not.toBeNull();

      await act(async () => render(`/profile?bot_id=${a}&conversation_id=${secondCid}`));
      expect(workspaceBot()?.textContent).toContain('Alpha renamed');
      expect(listReads).toBe(2);

      await act(async () => render('/login'));
      expect(noticesTrigger()).toBeNull();
      switchedAccount = true;
      await act(async () => render('/profile'));
      expect(listReads).toBe(3);
      expect(sidebarBot()?.textContent).toContain('Beta');
      expect(sidebarBot()?.textContent).not.toContain('Alpha');
      expect(workspaceBot()?.textContent).toContain('Beta');

      await click('新建 Bot');
      const newName = document.querySelector<HTMLInputElement>(
        '[role="dialog"] input[id$="-name"]',
      )!;
      await typeInto(newName, '周末厨房');
      const createSubmit = () =>
        newName.form!.dispatchEvent(
          new window.Event('submit', { bubbles: true, cancelable: true }),
        );
      await act(async () => {
        createSubmit();
      });
      expect(navigations).toEqual([botHref(a, secondCid)]);
      await act(async () => {
        createSubmit();
      });
      expect(creationKeys).toEqual([expect.any(String), creationKeys[0]]);
      expect(navigations.at(-1)).toBe(botHref(newBotId, firstThread));
      expect(container.textContent).toContain('正在准备第一句话');
      expect(container.textContent).not.toContain(openingText);
      openingPending = false;
      await act(async () => {
        window.dispatchEvent(new window.Event('focus'));
      });
      expect(container.textContent).toContain(openingText);
      await act(async () => render(botHref(newBotId)));
      expect(navigations.at(-1)).toBe(botHref(newBotId, firstThread));
      expect(container.textContent).toContain(openingText);

      // A true matter must not fall through to the general-purpose composer.
      await act(async () => render(botHref(a, matterCid)));
      expect(container.querySelector('#task-message')).toBeNull();
      expect(container.textContent).toContain('重试读取事项');
      expect(matterReads).toEqual([`/api/v1/proactive-service/conversations/${matterCid}`]);
      matterUnavailable = false;
      await click('重试读取事项');
      const matterViewport = container.querySelector('[aria-label="主动事项内容"]');
      expect(matterViewport?.querySelector('h2')?.textContent).toBe('核对新版安排');
      expect(matterViewport?.querySelector('textarea')?.labels?.[0]?.textContent).toBe(
        '回复这件事',
      );
      expect(matterViewport?.querySelector('[aria-label="新对话"]')).toBeNull();
      expect(container.querySelector('button[aria-label="新对话"]')).not.toBeNull();
      expect(container.querySelector('#task-message')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      for (const [name, descriptor] of legacyEvents)
        if (descriptor) Object.defineProperty(browser.HTMLElement.prototype, name, descriptor);
        else Reflect.deleteProperty(browser.HTMLElement.prototype, name);
      await dom.cleanup();
    }
  });
});

it.each([
  { newsEditionId: undefined, withSkill: false, withFiles: false, toolIds: [] },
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
  {
    newsEditionId: undefined,
    withSkill: false,
    withFiles: false,
    toolIds: [CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT],
  },
])(
  'uses ordinary sends and preserves draft choices (edition $newsEditionId, skill $withSkill, files $withFiles, tools $toolIds)',
  async ({ newsEditionId, withSkill, withFiles, toolIds }) => {
    const text = '今天有哪些值得关注的公开新闻？';
    const dom = createDomHarness();
    const browser = dom.install({ url: `${base}${botHref(a, cid)}` });
    const submitted: Record<string, unknown>[] = [];
    let available = {
      id: key,
      name: 'weekly-report',
      description: 'Organize notes',
      revision: 1,
      disabled_at: null,
    };
    let archived: Record<string, unknown> | undefined;
    globalThis.fetch = (async (input, init) => {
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
          skill: { id: key, name: available.name, revision: available.revision },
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
                outcomes: [{ description: '完成任务', status: 'achieved', receipt_refs: [] }],
                clarification: null,
                answer: '已完成',
              },
            },
          },
        ]
          .map(
            ({ type, payload }, index) =>
              `data: ${JSON.stringify({
                protocol_version: 'v2',
                seq: index + 1,
                type,
                payload: { conversation_id: cid, run_id: secondCid, ...payload },
                request_id: 'web-bots',
              })}\n\n`,
          )
          .join('');
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/api/v1/me') return ok(me);
      if (url.pathname === `/api/v1/bots/${a}/skills`) {
        expect(url.searchParams.get('format')).toBe('tools-v1');
        return ok({ items: [{ ...available, allowed_tools: null }] });
      }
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
      throw new Error(`unexpected request: ${url}`);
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
      await act(async () => {
        root.render(createElement(Consumer));
      });
      expect(task.reading).toBe(false);
      expect(task.messages).toEqual([]);
      expect(task.runs).toEqual([]);
      expect(task.pendingNewsEditionId).toBe(newsEditionId ?? null);
      if (!newsEditionId && !withSkill && toolIds.length) {
        await act(async () => {
          task.setInput(text.repeat(10));
        });
        expect(task.eligibility.allowed).toBe(true);
      }
      await act(async () => {
        task.setInput(text);
        if (withSkill) {
          const { id, name, revision } = task.availableSkills[0]!;
          task.setSkill({ id, name, revision });
        }
      });
      const files =
        withFiles && !newsEditionId ? [{ name: 'note.txt', text: '仅用于本地处理' }] : [];
      if (withFiles) {
        await act(async () => {
          await task.addFiles([new File(['仅用于本地处理'], 'note.txt')]);
        });
        expect(task.files).toEqual(files);
        if (newsEditionId) expect(task.fileError?.message).toContain('新闻简报');
      }
      expect(task.compactAvailable).toBe(true);
      expect(submitted).toEqual([]);
      await act(async () => {
        await task.send();
      });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ conversation_id: cid, raw_text: text });
      expect(submitted[0]).not.toHaveProperty('model_selection');
      expect(submitted[0]).not.toHaveProperty('web_search');
      expect(submitted[0]).not.toHaveProperty('query');
      if (files.length) expect(submitted[0]).toHaveProperty('files', files);
      else expect(submitted[0]).not.toHaveProperty('files');
      if (newsEditionId) expect(submitted[0]).toHaveProperty('news_edition_id', newsEditionId);
      else expect(submitted[0]).not.toHaveProperty('news_edition_id');
      expect(task.messages).toEqual([]);
      expect(task.sendUncertain).toBe(false);
      expect(task.eligibility.allowed).toBe(true);
      expect(task.input).toBe(text);
      expect(task.files).toEqual(files);
      if (!withSkill) {
        expect(submitted[0]).not.toHaveProperty('skill');
        return;
      }
      expect(submitted[0]?.skill).toEqual({ id: key, revision: 1 });
      expect(task.skill).toEqual({ id: key, name: 'weekly-report', revision: 1 });
      expect(task.error).toContain('请刷新技能');
      await act(async () => {
        browser.dispatchEvent(new browser.Event(skillCatalogChanged));
      });
      expect(task.skill?.revision).toBe(1);
      expect(task.availableSkills[0]?.revision).toBe(2);
      await act(async () => {
        const { id, name, revision } = task.availableSkills[0]!;
        task.setSkill({ id, name, revision });
      });
      await act(async () => {
        await task.send();
      });
      expect(submitted[1]?.skill).toEqual({ id: key, revision: 2 });
      expect(submitted[1]).not.toHaveProperty('web_search');
      expect(submitted[1]).toHaveProperty('files', files);
      expect(task.input).toBe('');
      expect(task.files).toEqual([]);
      expect(task.skill).toBeNull();
      expect(task.messages[0]?.skill).toEqual({ id: key, name: 'weekly-report', revision: 2 });
    } finally {
      await act(async () => {
        root.unmount();
      });
      await dom.cleanup();
    }
  },
);

describe('Bot MCP bindings backward compatibility in Web model and settings', () => {
  it('parses mixed /api/v1/bots responses containing plain, empty, and non-empty mcp_bindings and preserves mcp_bindings when editing name in PersonalBotSettings', async () => {
    const serverId = '66666666-6666-4666-8666-666666666666';
    const bindings = [
      {
        server_id: serverId,
        catalog_revision: 3,
        allowed_tools: ['docs_search', 'docs_fetch'],
      },
    ];
    const botWithEmptyMcp: PersonalBot = {
      id: a,
      revision: 1,
      config: { name: 'Empty MCP', ...scope, mcp_bindings: [] },
    };
    const botWithBindings: PersonalBot = {
      id: b,
      revision: 2,
      config: { name: 'Bound MCP', ...scope, avatar: smallJpegAvatar, mcp_bindings: bindings },
    };

    const listClient = createBrowserApi(async (input) => {
      if (String(input) === '/api/v1/bots?format=avatars-v1') {
        return ok({
          format: 'avatars-v1',
          items: [botA, botWithEmptyMcp, botWithBindings],
        });
      }
      throw new Error(`unexpected request: ${String(input)}`);
    });
    const list = await readBots(null, signal(), listClient);
    expect(list.items).toEqual([botA, botWithEmptyMcp, botWithBindings]);

    // Verify saveBot and PersonalBotSettings edit preserve mcp_bindings verbatim without clearing them.
    const browser = new Window({ url: `${base}/conversations` });
    Object.assign(browser.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
    const dom = createDomHarness();
    dom.installWindow(browser);
    const submittedBodies: Array<Record<string, unknown>> = [];
    let savedBot: PersonalBot | null = null;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString(), base);
        const method = init?.method ?? 'GET';
        if (url.pathname === '/api/v1/me') return ok(me);
        if (url.pathname === '/api/v1/model-providers')
          return ok({ items: [], default_selection: null });
        if (url.pathname === '/api/v1/workspaces') return ok({ items: [] });
        if (url.pathname === '/api/v1/skills') return ok({ items: [], next_cursor: null });
        if (url.pathname === '/api/v1/mcp-servers') return ok({ items: [] });
        if (url.pathname === '/api/v1/browser-use/config') return ok({ enabled: false });
        if (url.pathname === `/api/v1/bots/${b}` && method === 'GET') {
          return ok({ ...botWithBindings, format: 'avatars-v1' });
        }
        if (url.pathname === `/api/v1/bots/${b}` && method === 'POST') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          submittedBodies.push(parsed);
          return ok({
            format: 'avatars-v1',
            id: b,
            revision: 3,
            config: {
              ...botWithBindings.config,
              name: parsed.name,
            },
          });
        }
        throw new Error(`unexpected request: ${method} ${url.pathname}`);
      }) as typeof fetch;

      const { PersonalBotSettings } =
        await import('../src/features/conversations/view/personal-bot-settings');
      await act(async () => {
        root.render(
          createElement(ModelCatalogProvider, {
            children: createElement(PersonalBotSettings, {
              bot: botWithBindings,
              inDialog: false,
              onClose: () => {},
              onSaved: (next) => {
                savedBot = next;
              },
            }),
          }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(container.textContent).toContain('docs_search');
      expect(container.textContent).toContain('docs_fetch');
      expect(container.textContent).toContain('已失效');
      expect(
        [...container.querySelectorAll('button')].some((button) =>
          button.textContent?.includes('移除绑定'),
        ),
      ).toBe(true);
      const nameInput = container.querySelector<HTMLInputElement>('input[id$="-name"]');
      expect(nameInput).not.toBeNull();
      await act(async () => {
        nameInput!.focus();
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nameInput!), 'value')!.set!.call(
          nameInput,
          'Renamed Bound MCP',
        );
        nameInput!.dispatchEvent(new window.Event('input', { bubbles: true }));
        nameInput!.dispatchEvent(new window.KeyboardEvent('keyup', { bubbles: true }));
        nameInput!.blur();
      });

      const form = container.querySelector('form');
      expect(form).not.toBeNull();
      await act(async () => {
        form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });

      expect(submittedBodies).toHaveLength(1);
      expect(submittedBodies[0]).toMatchObject({
        revision: 2,
        name: 'Renamed Bound MCP',
        mcp_bindings: bindings,
      });
      expect(savedBot).toMatchObject({
        id: b,
        revision: 3,
        config: {
          name: 'Renamed Bound MCP',
          mcp_bindings: bindings,
        },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      await dom.cleanup();
    }
  });
});
