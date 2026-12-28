import { Window } from 'happy-dom';
import { act, createElement, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { notifyManager, type QueryClient } from '@tanstack/react-query';
import { AppQueryProvider, createAppQueryClient } from '../../src/shared/http/query-client';

// Flush React Query notifications as microtasks in unit tests so `await act(...)`
// deterministically observes settled query states without arbitrary macrotask sleeps.
notifyManager.setScheduler((callback) => queueMicrotask(callback));

export type TestFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Response | Promise<Response>;

export interface InstallDomOptions {
  url?: string;
  fetch?: TestFetch | typeof globalThis.fetch;
  globals?: Record<string, unknown>;
}

/**
 * Per-test happy-dom + globalThis isolation harness.
 *
 * Every test file creates its own instance (no module-level shared DOM state)
 * so closing windows and restoring `globalThis` descriptors keeps file-level
 * isolation intact under Bun's test runner.
 */
export interface TestDomHarness {
  readonly window: Window | undefined;
  install(options?: InstallDomOptions): Window;
  installWindow(page: Window, extraGlobals?: Record<string, unknown>): Window;
  setGlobal(key: string, value: unknown): void;
  setFetch(implementation: TestFetch | typeof globalThis.fetch): void;
  mount(
    element: ReactElement,
    container?: HTMLDivElement,
  ): Promise<{
    root: Root;
    container: HTMLDivElement;
  }>;
  unmountAll(): Promise<void>;
  cleanup(): Promise<void>;
}

function windowGlobals(page: Window): Record<string, unknown> {
  return {
    window: page,
    document: page.document,
    navigator: page.navigator,
    location: page.location,
    localStorage: page.localStorage,
    sessionStorage: page.sessionStorage,
    Node: page.Node,
    Element: page.Element,
    HTMLElement: page.HTMLElement,
    HTMLInputElement: page.HTMLInputElement,
    HTMLButtonElement: page.HTMLButtonElement,
    HTMLTextAreaElement: page.HTMLTextAreaElement,
    HTMLSelectElement: page.HTMLSelectElement,
    HTMLFormElement: page.HTMLFormElement,
    SVGElement: page.SVGElement,
    DOMParser: page.DOMParser,
    Event: page.Event,
    CustomEvent: page.CustomEvent,
    MouseEvent: page.MouseEvent,
    KeyboardEvent: page.KeyboardEvent,
    MutationObserver: page.MutationObserver,
    ResizeObserver: page.ResizeObserver,
    // LumenProvider probes scrollbar support through the browser global CSS.supports.
    CSS: page.CSS,
    matchMedia: page.matchMedia.bind(page),
    getComputedStyle: page.getComputedStyle.bind(page),
    requestAnimationFrame: page.requestAnimationFrame.bind(page),
    cancelAnimationFrame: page.cancelAnimationFrame.bind(page),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
}

export function createDomHarness(): TestDomHarness {
  const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
  const windows: Window[] = [];
  const roots: Root[] = [];
  const queryClients: QueryClient[] = [];
  let currentWindow: Window | undefined;

  function setGlobal(key: string, value: unknown) {
    if (!originalGlobals.has(key)) {
      originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }

  function installWindow(page: Window, extraGlobals?: Record<string, unknown>): Window {
    if (!windows.includes(page)) windows.push(page);
    currentWindow = page;
    // Always snapshot `fetch` so direct `globalThis.fetch = ...` assignments are restored on cleanup.
    if (!originalGlobals.has('fetch')) {
      originalGlobals.set('fetch', Object.getOwnPropertyDescriptor(globalThis, 'fetch'));
    }
    for (const [key, value] of Object.entries(windowGlobals(page))) {
      setGlobal(key, value);
    }
    if (extraGlobals) {
      for (const [key, value] of Object.entries(extraGlobals)) {
        setGlobal(key, value);
      }
    }
    return page;
  }

  function install(options: InstallDomOptions = {}): Window {
    const page = new Window({ url: options.url ?? 'http://web.test/' });
    installWindow(page, options.globals);
    if (options.fetch) setGlobal('fetch', options.fetch);
    return page;
  }

  function setFetch(implementation: TestFetch | typeof globalThis.fetch) {
    setGlobal('fetch', implementation);
  }

  async function mount(element: ReactElement, existing?: HTMLDivElement) {
    // Load `react-dom/client` lazily after the test DOM is installed so React
    // detects browser input-event support on module evaluation.
    const { createRoot } = await import('react-dom/client');
    const container = existing ?? globalThis.document.createElement('div');
    if (!existing && !container.isConnected) {
      globalThis.document.body.append(container);
    }
    const rawRoot = createRoot(container);
    const queryClient = createAppQueryClient({ gcTime: 0 });
    const wrap = (node: ReactNode) =>
      createElement(AppQueryProvider, { client: queryClient }, node);
    const root: Root = {
      render(children) {
        rawRoot.render(wrap(children));
      },
      unmount() {
        rawRoot.unmount();
      },
    };
    roots.push(root);
    queryClients.push(queryClient);
    await act(async () => {
      root.render(element);
    });
    return { root, container };
  }

  async function unmountAll() {
    let firstError: unknown;
    for (const root of roots.splice(0).reverse()) {
      try {
        await act(async () => {
          root.unmount();
        });
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    for (const client of queryClients.splice(0).reverse()) {
      client.clear();
    }
    if (firstError !== undefined) throw firstError;
  }

  async function cleanup() {
    let firstError: unknown;
    try {
      await unmountAll();
    } catch (error) {
      firstError = error;
    }
    for (const page of windows.splice(0).reverse()) {
      try {
        await page.happyDOM.close();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
    currentWindow = undefined;
    for (const [key, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    originalGlobals.clear();
    if (firstError !== undefined) throw firstError;
  }

  return {
    get window() {
      return currentWindow;
    },
    install,
    installWindow,
    setGlobal,
    setFetch,
    mount,
    unmountAll,
    cleanup,
  };
}

/** Runs an async test body inside a fresh isolated happy-dom environment and cleans up in `finally`. */
export async function withTestDom<T>(
  options: InstallDomOptions,
  run: (ctx: { page: Window; dom: TestDomHarness }) => Promise<T>,
): Promise<T> {
  const dom = createDomHarness();
  try {
    const page = dom.install(options);
    return await run({ page, dom });
  } finally {
    await dom.cleanup();
  }
}

/** Finds a button by trimmed visible text inside `scope` and clicks it inside React `act`. */
export async function clickButtonByText(scope: ParentNode, label: string): Promise<void> {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent?.trim() === label,
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  await act(async () => {
    button.click();
  });
}

/** Sets a controlled input/textarea/select value through the happy-dom prototype setter and fires input+change inside React `act`. */
export async function setControlValue(
  page: Window,
  element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): Promise<void> {
  const proto =
    element instanceof page.HTMLSelectElement
      ? page.HTMLSelectElement.prototype
      : element instanceof page.HTMLTextAreaElement
        ? page.HTMLTextAreaElement.prototype
        : page.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
