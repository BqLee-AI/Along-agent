import { afterEach, describe, expect, it } from 'bun:test';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiReadError } from '../src/shared/http/client';
import { ModelCatalogProvider } from '../src/features/model-settings/viewmodel/model-catalog-context';
import {
  BotPermissionGuideBanner,
  extractMissingPermissionRejection,
  filterUnresolvedMissingPermissions,
} from '../src/features/conversations/view/bot-permission-guide';
import type { PersonalBot } from '../src/features/conversations/model/personal-bot';
import { createDomHarness } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const dom = createDomHarness();
afterEach(async () => {
  await dom.cleanup();
});

const base = 'http://ux-p1.test';
const botId = '11111111-1111-4111-8111-111111111111';
const convId = '33333333-3333-4333-8333-333333333333';
const runId = '44444444-4444-4444-8444-444444444444';
const attemptId = '55555555-5555-4555-8555-555555555555';
const empty = { items: [], next_cursor: null };

function meWithBrowser(enabled: boolean) {
  return okEnvelope({
    user: { id: '22222222-2222-4222-8222-222222222222', display_name: 'Owner' },
    csrf_token: 'csrf-token',
    confirmed_timezone: null,
    interactive_browser_enabled: enabled,
  });
}

describe('P1-4 new Bot default permissions (Task 4.2)', () => {
  it('computes default new Bot tool IDs with and without browserEnabled using only valid unique IDs', async () => {
    dom.install({ url: base });
    const { DEFAULT_NEW_BOT_CORE_TOOL_IDS, defaultNewBotToolIds } =
      await import('../src/features/conversations/view/personal-bot-settings');
    const withoutBrowser = defaultNewBotToolIds(false);
    const withBrowser = defaultNewBotToolIds(true);

    expect(withoutBrowser).toEqual([...DEFAULT_NEW_BOT_CORE_TOOL_IDS]);
    expect(withoutBrowser).toContain('create_reminder');
    expect(withoutBrowser).toContain('list_tasks');
    expect(withoutBrowser).toContain('get_user_prefs');
    expect(withoutBrowser).toContain('read_run_observation');
    expect(withoutBrowser).toContain(CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT);
    expect(withoutBrowser).toContain('browser_read_public_page');
    expect(withoutBrowser).not.toContain('browser_use');

    expect(withBrowser).toEqual([...DEFAULT_NEW_BOT_CORE_TOOL_IDS, 'browser_use']);
    expect(new Set(withBrowser).size).toBe(withBrowser.length);
    for (const id of withBrowser) {
      expect(id).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(id.startsWith('mcp__')).toBe(false);
      expect(id).not.toBe('load_skill');
    }
  });

  it('pre-selects core tools for a new Bot and auto-adds browser_use when browserEnabled resolves true', async () => {
    const createdConfigs: PersonalBot['config'][] = [];
    dom.install({
      url: base,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input), base);
        if (pathname === '/api/v1/me') return meWithBrowser(true);
        if (pathname === '/api/v1/model-providers')
          return okEnvelope({ items: [], default_selection: null });
        if (pathname === '/api/v1/workspaces') return okEnvelope({ items: [] });
        if (pathname === '/api/v1/skills') return okEnvelope(empty);
        if (pathname === '/api/v1/bots' && init?.method === 'POST') {
          const config = JSON.parse(String(init.body)) as PersonalBot['config'];
          createdConfigs.push(config);
          return okEnvelope({ id: botId, revision: 1, config, format: 'avatars-v1' });
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
    });
    const { PersonalBotSettings, defaultNewBotToolIds } =
      await import('../src/features/conversations/view/personal-bot-settings');

    await dom.mount(
      createElement(ModelCatalogProvider, {
        children: createElement(PersonalBotSettings, {
          bot: null,
          inDialog: false,
          onClose: () => undefined,
          onSaved: () => undefined,
        }),
      }),
    );

    const form = document.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createdConfigs).toHaveLength(1);
    expect(createdConfigs[0]?.tool_ids).toEqual(defaultNewBotToolIds(true));
  });

  it('does not overwrite user manual tool edits when useBrowserEnabled resolves later', async () => {
    const meDeferred = Promise.withResolvers<Response>();
    let meCalls = 0;
    const createdConfigs: PersonalBot['config'][] = [];
    dom.install({
      url: base,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input), base);
        if (pathname === '/api/v1/me') {
          meCalls++;
          // First call is useBrowserEnabled(); subsequent calls (on save) resolve immediately.
          return meCalls === 1 ? meDeferred.promise : meWithBrowser(true);
        }
        if (pathname === '/api/v1/model-providers')
          return okEnvelope({ items: [], default_selection: null });
        if (pathname === '/api/v1/workspaces') return okEnvelope({ items: [] });
        if (pathname === '/api/v1/skills') return okEnvelope(empty);
        if (pathname === '/api/v1/bots' && init?.method === 'POST') {
          const config = JSON.parse(String(init.body)) as PersonalBot['config'];
          createdConfigs.push(config);
          return okEnvelope({ id: botId, revision: 1, config, format: 'avatars-v1' });
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
    });
    const { PersonalBotSettings } =
      await import('../src/features/conversations/view/personal-bot-settings');

    await dom.mount(
      createElement(ModelCatalogProvider, {
        children: createElement(PersonalBotSettings, {
          bot: null,
          inDialog: false,
          onClose: () => undefined,
          onSaved: () => undefined,
        }),
      }),
    );

    // User manually toggles a permission checkbox BEFORE /api/v1/me finishes
    for (const detail of document.querySelectorAll('details')) detail.open = true;
    const reminderLabel = document.querySelector<HTMLLabelElement>(
      'label[for$="-create_reminder"]',
    )!;
    await act(async () => {
      reminderLabel.click();
    });

    // Now async useBrowserEnabled() resolves true — must NOT auto-add browser_use after user touched tools
    await act(async () => {
      meDeferred.resolve(meWithBrowser(true));
      await Promise.resolve();
    });

    const form = document.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createdConfigs).toHaveLength(1);
    expect(createdConfigs[0]?.tool_ids).not.toContain('create_reminder');
    expect(createdConfigs[0]?.tool_ids).not.toContain('browser_use');
  });

  it('never alters existing saved Bot tool_ids even when browserEnabled is true', async () => {
    const existingBot: PersonalBot = {
      id: botId,
      revision: 3,
      config: {
        name: 'Legacy Bot',
        introduction: '旧助理',
        role: '旧角色',
        instructions: '旧指令',
        model_selection: null,
        tool_ids: ['get_user_prefs'],
        workspace_ids: [],
      },
    };
    const savedConfigs: PersonalBot['config'][] = [];
    dom.install({
      url: base,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input), base);
        if (pathname === '/api/v1/me') return meWithBrowser(true);
        if (pathname === '/api/v1/model-providers')
          return okEnvelope({ items: [], default_selection: null });
        if (pathname === '/api/v1/workspaces') return okEnvelope({ items: [] });
        if (pathname === '/api/v1/skills') return okEnvelope(empty);
        if (pathname === `/api/v1/bots/${botId}`) {
          if (init?.method === 'POST') {
            const payload = JSON.parse(String(init.body)) as {
              revision: number;
            } & PersonalBot['config'];
            const { revision, ...config } = payload;
            savedConfigs.push(config);
            return okEnvelope({
              ...existingBot,
              revision: revision + 1,
              config,
              format: 'avatars-v1',
            });
          }
          return okEnvelope(existingBot);
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
    });
    const { PersonalBotSettings } =
      await import('../src/features/conversations/view/personal-bot-settings');

    await dom.mount(
      createElement(ModelCatalogProvider, {
        children: createElement(PersonalBotSettings, {
          bot: existingBot,
          inDialog: false,
          onClose: () => undefined,
          onSaved: () => undefined,
        }),
      }),
    );

    const form = document.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(savedConfigs).toHaveLength(1);
    expect(savedConfigs[0]?.tool_ids).toEqual(['get_user_prefs']);
  });
});

describe('P1-4 missing-permission guide banner & ConversationPane integration (Tasks 4.1 & 4.3)', () => {
  it('extracts structured BOT_TOOL_PERMISSION_REQUIRED 403 details and ignores unrelated errors', () => {
    const valid = new ApiReadError(403, 'FORBIDDEN', 'req-1', 'forbidden', {
      reason: 'BOT_TOOL_PERMISSION_REQUIRED',
      missing_permissions: [{ tool_id: 'browser_use', label: '交互式操作网页' }],
    });
    expect(extractMissingPermissionRejection(valid)).toEqual([
      { tool_id: 'browser_use', label: '交互式操作网页' },
    ]);

    expect(
      extractMissingPermissionRejection(
        new ApiReadError(403, 'FORBIDDEN', 'req-2', 'forbidden', { reason: 'CSRF_MISMATCH' }),
      ),
    ).toBeNull();
    expect(
      extractMissingPermissionRejection(new ApiReadError(500, 'INTERNAL', 'req-3', 'err')),
    ).toBeNull();
    expect(extractMissingPermissionRejection(new Error('plain error'))).toBeNull();
  });

  it('filters out permissions once granted on the live Bot config', () => {
    const missing = [
      { tool_id: 'browser_use', label: '交互式操作网页' },
      { tool_id: 'workspace_read', label: '访问受管资料' },
    ];
    expect(
      filterUnresolvedMissingPermissions(missing, { tool_ids: [], workspace_ids: [] }),
    ).toEqual(missing);
    expect(
      filterUnresolvedMissingPermissions(missing, {
        tool_ids: ['browser_use', 'workspace_read'],
        workspace_ids: [],
      }),
    ).toEqual([{ tool_id: 'workspace_read', label: '访问受管资料' }]);
    expect(
      filterUnresolvedMissingPermissions(missing, {
        tool_ids: ['browser_use', 'workspace_read'],
        workspace_ids: ['ws-1'],
      }),
    ).toEqual([]);
  });

  it('renders missing permission labels, invokes onEditBot on click, and renders nothing when empty', async () => {
    expect(
      renderToStaticMarkup(
        createElement(BotPermissionGuideBanner, {
          permissions: [],
          onEditBot: () => undefined,
        }),
      ),
    ).toBe('');

    dom.install({ url: base });
    let opened = 0;
    const mounted = await dom.mount(
      createElement(BotPermissionGuideBanner, {
        permissions: [
          { tool_id: 'browser_use', label: '交互式操作网页' },
          { tool_id: 'create_reminder', label: '创建提醒' },
        ],
        onEditBot: () => {
          opened += 1;
        },
      }),
    );
    expect(mounted.container.textContent).toContain('交互式操作网页');
    expect(mounted.container.textContent).toContain('创建提醒');
    const button = mounted.container.querySelector<HTMLButtonElement>('button');
    expect(button?.textContent).toContain('前往 Bot 设置开启权限');
    await act(async () => {
      button?.click();
    });
    expect(opened).toBe(1);
  });

  it('shows BotPermissionGuideBanner in ConversationPane when RunView has missing_permissions and calls onEditBot on click', async () => {
    const bot: PersonalBot = {
      id: botId,
      revision: 1,
      config: {
        name: '通用助理',
        introduction: '简介',
        role: '角色',
        instructions: '指令',
        model_selection: null,
        tool_ids: [],
        workspace_ids: [],
      },
    };
    dom.installWindow(
      new Window({ url: base, settings: { device: { prefersReducedMotion: 'reduce' } } }),
    );
    dom.setFetch(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), base);
      if (pathname === '/api/v1/me') return meWithBrowser(true);
      if (pathname === `/api/v1/conversations/${convId}/runs`) {
        return okEnvelope({
          items: [
            {
              run_id: runId,
              conversation_id: convId,
              execution: 'harness',
              model_selection: { state: 'legacy_unavailable' },
              status: 'done',
              created_at: '2026-12-24T08:00:00.000000Z',
              ended_at: '2026-12-24T08:00:05.000000Z',
              original: { state: 'legacy_unavailable' },
            },
          ],
          next_cursor: null,
        });
      }
      if (pathname === `/api/v1/conversations/${convId}`) {
        return okEnvelope({
          conversation_id: convId,
          status: 'open',
          confirmed_timezone_id: null,
          anchor_received_at_utc: null,
          events: [],
          next_after_seq: null,
        });
      }
      if (pathname === `/api/v1/conversations/${convId}/runs/${runId}`) {
        return okEnvelope({
          run_id: runId,
          conversation_id: convId,
          execution: 'harness',
          model_selection: { state: 'legacy_unavailable' },
          status: 'done',
          missing_permissions: [{ tool_id: 'browser_use', label: '交互式操作网页' }],
          attempt_id: attemptId,
          attempt_no: 1,
          waiting: null,
          can_resume: false,
        });
      }
      if (pathname === `/api/v1/conversations/${convId}/messages`) {
        return okEnvelope({
          items: [
            {
              message_id: attemptId,
              role: 'assistant',
              content: '当前助理尚未开启「交互式操作网页」权限。',
              created_at: '2026-12-24T08:00:05.000000Z',
              reply_run_id: runId,
            },
          ],
          next_cursor: null,
        });
      }
      if (pathname === `/api/v1/bots/${botId}/opening`) {
        return okEnvelope({
          conversation_id: null,
          pending: false,
          memory_status: null,
          memory_refs: null,
        });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'not found');
    });
    const { default: ConversationPane } =
      await import('../src/features/conversations/view/conversation-pane');
    let editClicks = 0;
    const mounted = await dom.mount(
      createElement(ConversationPane, {
        bot,
        conversationId: convId,
        conversationKind: 'ordinary',
        runId,
        initialIntent: 'chat',
        creatingConversation: false,
        header: () => null,
        onEditBot: () => {
          editClicks += 1;
        },
      }),
    );

    const banner = mounted.container.querySelector('[data-testid="bot-permission-guide"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('交互式操作网页');
    const btn = mounted.container.querySelector<HTMLButtonElement>(
      '[data-testid="open-bot-permission-settings"]',
    );
    expect(btn?.textContent).toContain('前往 Bot 设置开启权限');
    await act(async () => {
      btn?.click();
    });
    expect(editClicks).toBe(1);
  });

  it('auto-renders BrowserTaskPanel when an ordinary chat Run returns browser_use: true', async () => {
    const bot: PersonalBot = {
      id: botId,
      revision: 1,
      config: {
        name: '通用助理',
        introduction: '简介',
        role: '角色',
        instructions: '指令',
        model_selection: null,
        tool_ids: ['browser_use'],
        workspace_ids: [],
      },
    };
    dom.installWindow(
      new Window({ url: base, settings: { device: { prefersReducedMotion: 'reduce' } } }),
    );
    dom.setFetch(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), base);
      if (pathname === '/api/v1/me') return meWithBrowser(true);
      if (pathname === `/api/v1/conversations/${convId}/runs`) {
        return okEnvelope({
          items: [
            {
              run_id: runId,
              conversation_id: convId,
              execution: 'harness',
              model_selection: { state: 'legacy_unavailable' },
              status: 'running',
              browser_use: true,
              created_at: '2026-12-24T08:00:00.000000Z',
              ended_at: null,
              original: { state: 'legacy_unavailable' },
            },
          ],
          next_cursor: null,
        });
      }
      if (pathname === `/api/v1/conversations/${convId}`) {
        return okEnvelope({
          conversation_id: convId,
          status: 'open',
          confirmed_timezone_id: null,
          anchor_received_at_utc: null,
          events: [],
          next_after_seq: null,
        });
      }
      if (pathname === `/api/v1/conversations/${convId}/runs/${runId}`) {
        return okEnvelope({
          run_id: runId,
          conversation_id: convId,
          execution: 'harness',
          model_selection: { state: 'legacy_unavailable' },
          status: 'running',
          browser_use: true,
          attempt_id: attemptId,
          attempt_no: 1,
          waiting: null,
          can_resume: false,
        });
      }
      if (pathname === `/api/v1/conversations/${convId}/messages`) {
        return okEnvelope(empty);
      }
      if (pathname === `/api/v1/conversations/runs/${runId}/browser`) {
        return okEnvelope({ state: 'model', origin: 'https://example.com', files: [] });
      }
      if (pathname === `/api/v1/bots/${botId}/opening`) {
        return okEnvelope({
          conversation_id: null,
          pending: false,
          memory_status: null,
          memory_refs: null,
        });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'not found');
    });
    const { default: ConversationPane } =
      await import('../src/features/conversations/view/conversation-pane');
    const mounted = await dom.mount(
      createElement(ConversationPane, {
        bot,
        conversationId: convId,
        conversationKind: 'ordinary',
        runId,
        initialIntent: 'chat',
        creatingConversation: false,
        header: () => null,
      }),
    );

    expect(mounted.container.textContent).toContain('浏览器任务');
    expect(mounted.container.textContent).toContain('https://example.com');
  });
});
