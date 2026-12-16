import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkspaceNavigationContext } from '../src/shell/viewmodel/workspace-navigation-context';
import WorkspaceLink from '../src/shell/view/workspace-link';
import { WorkspaceFilterForm } from '../src/shell/view/workspace-filter-form';
import { withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const convId = '11111111-1111-4111-8111-111111111111';
const noticeId = '22222222-2222-4222-8222-222222222222';

describe('shell workspace navigation components', () => {
  it('WorkspaceLink applies WorkspaceNavigationContext resolver to string hrefs and falls back when unprovided', () => {
    const resolver = (href: string) => `${href}?conversation_id=${convId}`;
    const withCtx = renderToStaticMarkup(
      createElement(
        WorkspaceNavigationContext.Provider,
        { value: resolver },
        createElement(WorkspaceLink, { href: '/approvals' }, 'Approvals'),
      ),
    );
    expect(withCtx).toContain(`href="/approvals?conversation_id=${convId}"`);

    const withoutCtx = renderToStaticMarkup(
      createElement(WorkspaceLink, { href: '/approvals' }, 'Approvals'),
    );
    expect(withoutCtx).toContain('href="/approvals"');
    expect(withoutCtx).not.toContain(convId);
  });

  it('WorkspaceFilterForm preserves context query parameters as hidden inputs without altering form pathname', () => {
    const resolver = (href: string) => `${href}?conversation_id=${convId}&bot_id=bot-1`;
    const markup = renderToStaticMarkup(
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
    expect(markup).toContain('action="/approvals"');
    expect(markup).toContain(`name="conversation_id" value="${convId}"`);
    expect(markup).toContain('name="bot_id" value="bot-1"');
  });
});

describe('FollowupNoticesControl lifecycle and access boundaries', () => {
  it('loads accepted notices, updates trigger aria-label count, renders conversation link, and clears on 401', async () => {
    let unauthorized = false;
    let abortedOnUnmount = false;
    const inflight = Promise.withResolvers<Response>();
    let requests = 0;

    await withTestDom(
      {
        url: 'http://web.test/conversations',
        fetch: ((input, init) => {
          expect(String(input)).toContain('/api/v1/followup-notices');
          requests += 1;
          if (requests === 1) {
            return Promise.resolve(
              okEnvelope({
                notices: [
                  {
                    notice_id: noticeId,
                    conversation_id: convId,
                    condition: '机票价格低于 1200 元',
                    accepted_at: '2026-12-16T08:00:00Z',
                  },
                ],
              }),
            );
          }
          if (unauthorized) {
            return Promise.resolve(errorEnvelope(401, 'UNAUTHENTICATED', '请登录'));
          }
          init?.signal?.addEventListener('abort', () => {
            abortedOnUnmount = true;
          });
          return inflight.promise;
        }) as typeof fetch,
      },
      async ({ page, dom }) => {
        // Import after DOM installation so Base UI Dialog detects the document for its portal.
        const { FollowupNoticesControl } = await import('../src/shell/view/followup-notices');
        const { container } = await dom.mount(
          createElement(FollowupNoticesControl, { className: 'nav-btn' }),
        );
        const trigger = () => container.querySelector<HTMLButtonElement>('button')!;
        expect(trigger().getAttribute('aria-label')).toBe('复查通知，最近 1 条');

        // Open dialog and inspect notice link + <time datetime>
        await act(async () => {
          trigger().click();
        });
        const dialogLink = document.querySelector<HTMLAnchorElement>(
          `a[href="/conversations?conversation_id=${convId}"]`,
        );
        expect(dialogLink !== null).toBe(true);
        expect(document.querySelector('time')?.getAttribute('datetime')).toBe(
          '2026-12-16T08:00:00Z',
        );

        // 401 on window focus refresh must clear cached notices and announce status failure
        unauthorized = true;
        await act(async () => {
          page.dispatchEvent(new page.Event('focus'));
        });
        expect(trigger().getAttribute('aria-label')).toBe('复查通知');
        expect(document.querySelector('[role="status"]') !== null).toBe(true);

        // Start a 3rd in-flight request then unmount -> signal must abort cleanly
        unauthorized = false;
        await act(async () => {
          page.dispatchEvent(new page.Event('focus'));
        });
      },
    );
    expect(abortedOnUnmount).toBe(true);
  });
});
