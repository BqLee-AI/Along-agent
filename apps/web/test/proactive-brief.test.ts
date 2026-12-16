import { expect, test } from 'bun:test';
import { act, createElement } from 'react';
import { ProactiveBrief } from '../src/features/proactive-service/view/proactive-brief';
import { withTestDom } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

const first = {
  id: '11111111-1111-4111-8111-111111111111',
  botId: '22222222-2222-4222-8222-222222222222',
  conversationId: '33333333-3333-4333-8333-333333333333',
  title: '准备会议材料',
  summary: '带上上次讨论的纪要。',
  waitingFor: null,
  status: 'todo',
  availableAt: '2026-12-13T08:00:00.000Z',
};

function brief(items: (typeof first)[]) {
  return okEnvelope(items, { requestId: 'proactive-brief-test' });
}

test('visible brief refresh preserves a focused retry and the last successful list', async () => {
  let visible = true;
  const pending: ((response: Response) => void)[] = [];
  await withTestDom(
    {
      url: 'http://brief.test/',
      fetch: () => {
        const { promise, resolve } = Promise.withResolvers<Response>();
        pending.push(resolve);
        return promise;
      },
    },
    async ({ page, dom }) => {
      Object.defineProperty(page.document, 'visibilityState', {
        get: () => (visible ? 'visible' : 'hidden'),
      });
      async function respond(response: Response) {
        const resolve = pending.shift();
        if (!resolve) throw new Error('No brief request to resolve');
        await act(async () => resolve(response));
      }
      const { container } = await dom.mount(createElement(ProactiveBrief));
      await respond(brief([first]));
      const time = container.querySelector('time');
      expect(time?.dateTime).toBe(first.availableAt);
      expect(time?.textContent).toBe(
        new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(
          Date.parse(first.availableAt),
        ),
      );

      visible = false;
      await act(async () => {
        page.document.dispatchEvent(new page.Event('visibilitychange'));
        page.dispatchEvent(new page.Event('focus'));
      });
      expect(pending).toHaveLength(0);

      visible = true;
      await act(async () => {
        page.document.dispatchEvent(new page.Event('visibilitychange'));
        page.dispatchEvent(new page.Event('focus'));
      });
      expect(pending).toHaveLength(1);
      await respond(new Response(null, { status: 503 }));
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.textContent).toContain(first.title);
      const retry = container.querySelector('button')!;
      await act(async () => {
        retry.focus();
        retry.click();
        retry.click();
      });
      expect(pending).toHaveLength(1);
      expect(document.activeElement).toBe(retry);
      expect(container.textContent).toContain(first.title);
      await respond(brief([]));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).toContain('暂无主动事项与待办');
      expect(document.activeElement).toBe(retry);
    },
  );
});
