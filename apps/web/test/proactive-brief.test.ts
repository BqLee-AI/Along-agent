import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { ProactiveBrief } from '../src/features/proactive-service/view/proactive-brief';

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
  return Response.json({ code: 0, data: items, msg: 'ok', request_id: 'proactive-brief-test' });
}

test('visible brief refresh preserves a focused retry and the last successful list', async () => {
  const page = new Window({ url: 'http://brief.test/' });
  let visible = true;
  Object.defineProperty(page.document, 'visibilityState', {
    get: () => (visible ? 'visible' : 'hidden'),
  });
  const saved = Object.getOwnPropertyDescriptors(globalThis);
  const pending: ((response: Response) => void)[] = [];
  const globals = {
    window: page,
    document: page.document,
    HTMLElement: page.HTMLElement,
    HTMLButtonElement: page.HTMLButtonElement,
    MutationObserver: page.MutationObserver,
    requestAnimationFrame: page.requestAnimationFrame.bind(page),
    cancelAnimationFrame: page.cancelAnimationFrame.bind(page),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: () => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      pending.push(resolve);
      return promise;
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  async function respond(response: Response) {
    const resolve = pending.shift();
    if (!resolve) throw new Error('No brief request to resolve');
    await act(async () => resolve(response));
  }
  try {
    await act(async () => root.render(createElement(ProactiveBrief)));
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
  } finally {
    await act(async () => root.unmount());
    await page.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
