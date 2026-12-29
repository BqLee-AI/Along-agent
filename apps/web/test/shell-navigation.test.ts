import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { shellLocation, workspaceHref } from '../src/shell/model/navigation';
import { WorkspaceNavigationContext } from '../src/shell/viewmodel/workspace-navigation-context';
import { useWorkspaceShell } from '../src/shell/viewmodel/use-workspace-shell';
import WorkspaceLink from '../src/shell/view/workspace-link';
import { WorkspaceFilterForm } from '../src/shell/view/workspace-filter-form';
import { withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const convId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const botId = '44444444-4444-4444-8444-444444444444';
const newsEditionId = '55555555-5555-4555-8555-555555555555';
const selection = { botId, conversationId: convId, runId, initialIntent: null };

describe('workspace URL ownership and shell location', () => {
  it('preserves conversation/bot/run/edition, filters, opaque cursors and hash without overwriting explicit identity', () => {
    const target = new URL(
      workspaceHref('/tasks?state=cancel_pending&cursor=original%2B%2F%3D#events', selection),
      'http://local.test',
    );
    expect([
      target.pathname,
      target.searchParams.get('cursor'),
      target.searchParams.get('bot_id'),
      target.searchParams.get('conversation_id'),
      target.searchParams.get('run_id'),
      target.hash,
    ]).toEqual(['/tasks', 'original+/=', botId, convId, runId, '#events']);

    const explicit = '/tasks?conversation_id=33333333-3333-4333-8333-333333333333';
    expect([
      workspaceHref(explicit, selection),
      workspaceHref('/tasks?run_id=bad', selection),
      workspaceHref(`/tasks?bot_id=${botId}`, selection),
    ]).toEqual([explicit, '/tasks?run_id=bad', `/tasks?bot_id=${botId}`]);
    const editionLoc = shellLocation(
      '/conversations',
      `bot_id=${botId}&conversation_id=${convId}&news_edition_id=${newsEditionId}`,
    );
    expect(workspaceHref('/news', editionLoc.selection)).toBe(
      `/news?bot_id=${botId}&conversation_id=${convId}&news_edition_id=${newsEditionId}`,
    );
  });

  it.each([
    '/conversations',
    '/conversations?intent=document',
    '/login?returnTo=%2Ftasks',
    '/sign-up/verify#token=secret',
    '/logout',
    'https://external.test/tasks',
    '//external.test/tasks',
    '/api/v1/tasks',
  ])('leaves auth/external/api/new destinations untouched: %s', (href) => {
    expect(workspaceHref(href, selection)).toBe(href);
  });

  it.each([
    'bot_id=invalid',
    `bot_id=${botId}&bot_id=${botId}`,
    `run_id=${runId}`,
    'conversation_id=invalid',
    `conversation_id=${convId}&conversation_id=${convId}`,
    `conversation_id=${convId}&run_id=${runId}&run_id=${runId}`,
    `news_edition_id=${newsEditionId}`,
    `conversation_id=${convId}&news_edition_id=invalid`,
  ])('rejects ambiguous or invalid identity query: %s', (query) => {
    const loc = shellLocation('/conversations', query);
    expect(loc.invalid).toBe(true);
    expect(loc.selection).toMatchObject({ botId: null, conversationId: null, runId: null });
  });

  it('distinguishes auth pages, home chat vs workspace overview, bookmarked daily views, and retained bots', () => {
    expect(shellLocation('/sign-up/verify', '').authPage).toBe(true);
    expect(shellLocation('/', `conversation_id=${convId}`).workspaceOpen).toBe(false);
    expect(shellLocation('/', 'date=2026-11-27&timezone=Asia%2FShanghai').workspaceOpen).toBe(true);
    expect(
      shellLocation('/', 'date=2026-11-27&timezone=Asia%2FShanghai&surface=chat').workspaceOpen,
    ).toBe(false);
    expect(shellLocation('/tasks', 'surface=chat')).toMatchObject({
      explicit: false,
      workspaceOpen: false,
    });
    const botOnly = shellLocation('/conversations', `bot_id=${botId}&intent=document`);
    expect(botOnly).toMatchObject({
      invalid: false,
      explicit: true,
      selection: { botId, conversationId: null, runId: null, initialIntent: 'document' },
    });
    expect(workspaceHref('/tasks', botOnly.selection)).toBe(
      `/tasks?bot_id=${botId}&intent=document`,
    );
  });
});

describe('shell components, followup notices, and workspace focus handoff', () => {
  it('WorkspaceLink and WorkspaceFilterForm apply WorkspaceNavigationContext without altering pathname', () => {
    const resolver = (href: string) => `${href}?conversation_id=${convId}&bot_id=bot-1`;
    expect(
      renderToStaticMarkup(
        createElement(
          WorkspaceNavigationContext.Provider,
          { value: resolver },
          createElement(WorkspaceLink, { href: '/approvals' }, 'Approvals'),
        ),
      ),
    ).toContain(`href="/approvals?conversation_id=${convId}&amp;bot_id=bot-1"`);
    expect(
      renderToStaticMarkup(createElement(WorkspaceLink, { href: '/approvals' }, 'Approvals')),
    ).toContain('href="/approvals"');
    const formHtml = renderToStaticMarkup(
      createElement(
        WorkspaceNavigationContext.Provider,
        { value: resolver },
        createElement(
          WorkspaceFilterForm,
          { action: '/approvals' },
          createElement('button', { type: 'submit' }, 'Filter'),
        ),
      ),
    );
    expect(formHtml).toContain('action="/approvals"');
    expect(formHtml).toContain(`name="conversation_id" value="${convId}"`);
    expect(formHtml).toContain('name="bot_id" value="bot-1"');
  });

  it('FollowupNoticesControl loads notices, clears on 401 focus refresh, and aborts in-flight fetch on unmount', async () => {
    let unauthorized = false;
    let aborted = false;
    let requests = 0;
    const inflight = Promise.withResolvers<Response>();

    await withTestDom(
      {
        url: 'http://web.test/conversations',
        fetch: ((_input, init) => {
          if (++requests === 1)
            return Promise.resolve(
              okEnvelope({
                notices: [
                  {
                    notice_id: runId,
                    conversation_id: convId,
                    condition: '机票价格低于 1200 元',
                    accepted_at: '2026-12-16T08:00:00Z',
                  },
                ],
              }),
            );
          if (unauthorized) return Promise.resolve(errorEnvelope(401, 'UNAUTHENTICATED', '请登录'));
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
          });
          return inflight.promise;
        }) as typeof fetch,
      },
      async ({ page, dom }) => {
        const { FollowupNoticesControl } = await import('../src/shell/view/followup-notices');
        const { container } = await dom.mount(
          createElement(FollowupNoticesControl, { className: 'nav-btn' }),
        );
        const trigger = () => container.querySelector<HTMLButtonElement>('button')!;
        expect(trigger().getAttribute('aria-label')).toBe('复查通知，最近 1 条');
        await act(async () => trigger().click());
        expect(
          document.querySelector(`a[href="/conversations?conversation_id=${convId}"]`),
        ).not.toBeNull();
        expect(document.querySelector('time')?.getAttribute('datetime')).toBe(
          '2026-12-16T08:00:00Z',
        );

        unauthorized = true;
        await act(async () => page.dispatchEvent(new page.Event('focus')));
        expect([
          trigger().getAttribute('aria-label'),
          document.querySelector('[role="status"]') !== null,
        ]).toEqual(['复查通知', true]);

        unauthorized = false;
        await act(async () => page.dispatchEvent(new page.Event('focus')));
      },
    );
    expect(aborted).toBe(true);
  });

  it.each([
    { streaming: false, moved: false },
    { streaming: true, moved: false },
    { streaming: true, moved: true },
  ])(
    'useWorkspaceShell focuses active heading past inert outgoing module (streaming=$streaming, moved=$moved)',
    async ({ streaming, moved }) => {
      function Shell() {
        useWorkspaceShell();
        return null;
      }
      await withTestDom({}, async ({ page, dom }) => {
        const router = {
          push() {},
          replace() {},
          back() {},
          forward() {},
          refresh() {},
          prefetch() {},
          bfcacheId: 'focus',
        };
        const render = (pathname: string) =>
          createElement(AppRouterContext, {
            value: router,
            children: createElement(PathnameContext, {
              value: pathname,
              children: createElement(SearchParamsContext, {
                value: new URLSearchParams(),
                children: createElement(Shell),
              }),
            }),
          });
        const { root } = await dom.mount(render('/activity'));
        const drawer = document.createElement('section');
        drawer.id = 'assistant-workspace';
        drawer.innerHTML = `<div data-testid="workspace-body" tabindex="-1"><div data-workspace-module inert><h1 tabindex="-1">行迹</h1></div><div data-workspace-module><button>打开详情</button></div></div>`;
        document.body.append(drawer);
        const body = drawer.querySelector<HTMLElement>('[data-testid="workspace-body"]')!;
        const active = body.querySelector<HTMLElement>('[data-workspace-module]:not([inert])')!;
        const heading = document.createElement('h1');
        heading.tabIndex = -1;
        heading.textContent = '提醒';
        if (!streaming) active.append(heading);
        await act(async () => root.render(render('/tasks')));
        if (!streaming) {
          expect(document.activeElement).toBe(heading);
          return;
        }
        expect(document.activeElement).toBe(body);
        const button = active.querySelector('button')!;
        if (moved) button.focus();
        active.append(heading);
        await page.happyDOM.waitUntilComplete();
        expect(document.activeElement).toBe(moved ? button : heading);
      });
    },
  );
});
