import { afterEach, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { AppRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { useWorkspaceShell } from '../src/shell/viewmodel/use-workspace-shell';
import { createDomHarness } from './helpers/dom';

const dom = createDomHarness();
afterEach(() => dom.cleanup());

function Shell() {
  useWorkspaceShell();
  return null;
}

async function switchWorkspace(streaming: boolean) {
  const page = dom.install();
  const router = {
    push() {},
    replace() {},
    back() {},
    forward() {},
    refresh() {},
    prefetch() {},
    bfcacheId: 'workspace-focus',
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
  // Pin both visits in DOM order without depending on the duration of Motion's exit frames.
  const drawer = document.createElement('section');
  drawer.id = 'assistant-workspace';
  drawer.innerHTML = `<div data-testid="workspace-body" tabindex="-1">
    <div data-workspace-module inert><h1 tabindex="-1">行迹</h1></div>
    <div data-workspace-module><button>打开详情</button></div>
  </div>`;
  document.body.append(drawer);
  const body = drawer.querySelector<HTMLElement>('[data-testid="workspace-body"]')!;
  const active = body.querySelector<HTMLElement>('[data-workspace-module]:not([inert])')!;
  const heading = document.createElement('h1');
  heading.tabIndex = -1;
  heading.textContent = '提醒';
  if (!streaming) active.append(heading);
  await act(async () => root.render(render('/tasks')));
  return { page, body, active, heading };
}

it('focuses the active workspace heading past the inert outgoing heading', async () => {
  const { heading } = await switchWorkspace(false);
  expect(document.activeElement).toBe(heading);
});

it.each([false, true])(
  'hands off focus to a streamed heading unless the user moved it (moved: %s)',
  async (moved) => {
    const { page, body, active, heading } = await switchWorkspace(true);
    expect(document.activeElement).toBe(body);
    const button = active.querySelector('button')!;
    if (moved) button.focus();
    active.append(heading);
    await page.happyDOM.waitUntilComplete();
    expect(document.activeElement).toBe(moved ? button : heading);
  },
);
