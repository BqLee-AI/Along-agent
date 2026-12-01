import { expect, it, spyOn } from 'bun:test';
import { act, createElement } from 'react';
import { Window } from 'happy-dom';

it('saves, removes and restores a custom news topic and region after reopening', async () => {
  const window = new Window({ url: 'http://localhost/news' });
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = Object.getOwnPropertyDescriptors(globalThis);
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, value });
  let prefs = {
    topics: [] as string[],
    region: null as string | null,
    enabled: false,
    binding_id: null,
  };
  const writes: (typeof prefs)[] = [];
  const responder = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    let data: unknown;
    if (url.pathname.endsWith('/subscription')) {
      if (init?.method === 'PUT') {
        prefs = JSON.parse(String(init.body));
        writes.push(prefs);
      }
      data = { ...prefs, timezone_id: 'Asia/Shanghai' };
    } else if (url.pathname.endsWith('/wechat')) data = { binding_id: null };
    else if (url.pathname.endsWith('/editions')) data = { items: [] };
    else if (url.pathname.endsWith('/me'))
      data = {
        user: { id: '11111111-1111-4111-8111-111111111111', display_name: 'Owner' },
        csrf_token: 'csrf',
        confirmed_timezone: null,
      };
    else throw new Error(url.pathname);
    return Response.json({ code: 0, msg: 'ok', request_id: 'test', data });
  };
  const fetcher = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(responder, { preconnect: fetch.preconnect }),
  );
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
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        value,
      );
      input.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
    });
  const save = () =>
    act(async () => {
      document
        .querySelector('form')!
        .dispatchEvent(
          new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event,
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
    fetcher.mockRestore();
    await window.happyDOM.abort();
    for (const key of Object.keys(globals)) {
      const descriptor = originals[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
