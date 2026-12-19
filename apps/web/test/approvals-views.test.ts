import { describe, expect, it } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApprovalPage } from '../src/features/approvals/model/approval';
import ApprovalList from '../src/features/approvals/view/approval-list';
import { ApprovalStatusFilter } from '../src/features/approvals/view/approval-status-filter';
import { WorkspaceNavigationContext } from '../src/shell/viewmodel/workspace-navigation-context';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const convId = '11111111-1111-4111-8111-111111111111';
const approval1 = '22222222-2222-4222-8222-222222222222';
const approval2 = '33333333-3333-4333-8333-333333333333';

const item1: ApprovalPage['items'][number] = {
  approval_id: approval1,
  status: 'pending',
  title: '周五 09:00 提醒交周报',
  created_at: '2026-12-16T01:00:00Z',
  expires_at: '2026-12-17T01:00:00Z',
};

const item2: ApprovalPage['items'][number] = {
  approval_id: approval2,
  status: 'pending',
  title: '周六 10:00 提醒体检',
  created_at: '2026-12-16T00:00:00Z',
  expires_at: '2026-12-17T00:00:00Z',
};

describe('ApprovalStatusFilter', () => {
  it('preserves active workspace conversation query inside a GET filter form', () => {
    const markup = renderToStaticMarkup(
      createElement(
        WorkspaceNavigationContext.Provider,
        { value: (href) => `${href}?conversation_id=${convId}` },
        createElement(ApprovalStatusFilter, { status: 'pending' }),
      ),
    );
    expect(markup).toContain('action="/approvals"');
    expect(markup).toContain(`name="conversation_id" value="${convId}"`);
    expect(markup).toContain('id="approval-status"');
  });
});

describe('ApprovalList pagination, error retention, and empty states', () => {
  it('renders initial approvals with links and expires_at time elements, retains items on failed next-page GET, and recovers on retry', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let failNextPage = true;

    await withTestDom(
      {
        url: 'http://web.test/approvals?status=pending',
        fetch: (async (input, init) => {
          const url = String(input);
          calls.push({ url, method: init?.method ?? 'GET' });
          if (failNextPage) return errorEnvelope(503, 'NOT_READY', '审批列表暂不可用');
          return okEnvelope({ items: [item2], next_cursor: null });
        }) as typeof fetch,
      },
      async ({ dom }) => {
        const { container } = await dom.mount(
          createElement(ApprovalList, {
            status: 'pending',
            initial: { items: [item1], next_cursor: 'cursor-page-2' },
            initialError: null,
          }),
        );

        const renderedHrefs = () =>
          [...container.querySelectorAll('ul > li h3 a')].map((a) => a.getAttribute('href'));
        expect(renderedHrefs()).toEqual([`/approvals/${approval1}`]);
        expect(container.querySelector('time')?.getAttribute('datetime')).toBe(item1.expires_at);

        // Next page fails -> preserves exact item1 identity and shows retry alert using GET only
        await clickButtonByText(container, '继续读取提醒确认');
        expect(calls[0]!.method).toBe('GET');
        expect(calls[0]!.url).toContain('status=pending');
        expect(calls[0]!.url).toContain('cursor=cursor-page-2');
        expect(renderedHrefs()).toEqual([`/approvals/${approval1}`]);
        expect(container.querySelector('[role="alert"]') !== null).toBe(true);

        // Retry succeeds -> preserves item1 and appends item2 in order without duplicates, clears alert
        failNextPage = false;
        await clickButtonByText(container, '重试后续页');
        expect(calls[1]!.method).toBe('GET');
        expect(calls[1]!.url).toContain('status=pending');
        expect(calls[1]!.url).toContain('cursor=cursor-page-2');
        expect(renderedHrefs()).toEqual([`/approvals/${approval1}`, `/approvals/${approval2}`]);
        expect(container.querySelector('[role="alert"]') === null).toBe(true);
        expect(
          [...container.querySelectorAll('button')].some((b) =>
            b.textContent?.includes('继续读取提醒确认'),
          ),
        ).toBe(false);
      },
    );
  });

  it('renders empty state cleanly when initial page is loaded with zero items', async () => {
    await withTestDom({ url: 'http://web.test/approvals?status=rejected' }, async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(ApprovalList, {
          status: 'rejected',
          initial: { items: [], next_cursor: null },
          initialError: null,
        }),
      );
      expect(container.querySelector('ul') === null).toBe(true);
      expect(container.querySelector('[role="status"]') !== null).toBe(true);
    });
  });
});
