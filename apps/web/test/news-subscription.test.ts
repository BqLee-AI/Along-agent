import { expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { withTestDom } from './helpers/dom';
import { meEnvelope, okEnvelope } from './helpers/envelopes';

it('saves, removes and restores a custom news topic and region after reopening', async () => {
  let prefs = {
    topics: [] as string[],
    region: null as string | null,
    enabled: false,
    binding_id: null,
  };
  const writes: (typeof prefs)[] = [];
  await withTestDom(
    {
      url: 'http://localhost/news',
      fetch: (async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          window.location.href,
        );
        if (url.pathname.endsWith('/subscription')) {
          if (init?.method === 'PUT') {
            prefs = JSON.parse(String(init.body));
            writes.push(prefs);
          }
          return okEnvelope({ ...prefs, timezone_id: 'Asia/Shanghai' });
        }
        if (url.pathname.endsWith('/wechat')) return okEnvelope({ binding_id: null });
        if (url.pathname.endsWith('/editions')) return okEnvelope({ items: [] });
        if (url.pathname.endsWith('/me')) return meEnvelope({ csrfToken: 'csrf' });
        throw new Error(url.pathname);
      }) as typeof fetch,
    },
    async ({ page: win }) => {
      // React DOM detects browser input events when its module loads.
      const { createRoot } = await import('react-dom/client');
      const { NewsScreen } = await import('../src/features/news/view/news-screen');
      const root = createRoot(document.body.appendChild(document.createElement('main')));
      const reopen = (key: number) =>
        act(async () => {
          root.render(createElement(NewsScreen, { key }));
        });
      const enter = (id: string, value: string) =>
        act(() => {
          const input = document.querySelector<HTMLInputElement>(id)!;
          Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(
            input,
            value,
          );
          input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        });
      const save = () =>
        act(async () => {
          document
            .querySelector('form')!
            .dispatchEvent(
              new win.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event,
            );
        });
      try {
        await reopen(0);
        for (const key of [1, 2]) {
          enter('#news-custom-topic', '半导体');
          enter('#news-region', '剑桥郡');
          await save();
          expect(writes.at(-1)).toMatchObject({ topics: ['半导体'], region: '剑桥郡' });
          await reopen(key);
          const topic = Array.from(document.querySelectorAll('label')).find(
            (label) => label.textContent?.trim() === '半导体',
          )!;
          act(() => {
            document.getElementById(topic.htmlFor)!.click();
          });
          enter('#news-region', '');
          await save();
          expect(writes.at(-1)).toMatchObject({ topics: [], region: null });
          await reopen(key + 10);
        }
      } finally {
        await act(async () => root.unmount());
      }
    },
  );
});
