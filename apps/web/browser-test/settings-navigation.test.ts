import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';

test('快速重访设置子页时，退场内容不可交互且焦点跟随最新标题', async () => {
  // Playwright's Chrome launch pipe on Windows needs Node; keep the test in bun:test.
  const driver = spawn(
    'node',
    [
      '--input-type=module',
      '-e',
      `
        import { chromium } from 'playwright-core';
        const server = await chromium.launchServer({ channel: 'chrome', timeout: 6000 });
        console.log(server.wsEndpoint());
        process.stdin.resume();
        process.stdin.once('end', () => server.close());
      `,
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const output = createInterface({ input: driver.stdout });
  try {
    const { value: endpoint } = await output[Symbol.asyncIterator]().next();
    if (!endpoint) throw new Error('Chrome did not start');
    const browser = await chromium.connect(endpoint, { timeout: 5000 });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'no-preference',
    });
    page.setDefaultTimeout(5000);
    // The conversation shell also loads these catalogs. Isolate settings navigation from account data.
    await page.route(/\/api\/v1\/(?:bots|model-providers)(?:\?|$)/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const data = new URL(route.request().url()).pathname.endsWith('/bots')
        ? { format: 'avatars-v1', items: [] }
        : { items: [], default_selection: null };
      await route.fulfill({
        json: { code: 0, msg: 'ok', data, error: null, request_id: 'settings-navigation' },
      });
    });
    const browserTime = Date.UTC(2025, 0, 1);
    await page.clock.install({ time: browserTime });
    await page.goto(
      new URL('/materials', process.env.WEB_PREVIEW_URL ?? 'http://127.0.0.1:3100').href,
    );

    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    const nav = settings.getByRole('navigation', { name: '设置', exact: true });
    const modules = settings.locator('[data-settings-module]');
    const active = settings.locator('[data-settings-module]:not([inert])');
    const leaving = settings.locator('[data-settings-module][inert]');
    await active.getByRole('heading', { level: 1, name: '资料', exact: true }).waitFor();

    // Freeze animation frames, not navigation. Neither link waits for the old page to exit.
    await page.clock.pauseAt(browserTime + 60_000);
    async function switchTo(name: '资料' | '设备') {
      await nav.getByRole('link', { name, exact: true }).press('Enter');
      await active.locator('h1:focus').filter({ hasText: name }).waitFor({ state: 'attached' });
      expect(await active.count()).toBe(1);
      const headings = await modules.locator('h1').allTextContents();
      expect(headings.filter((heading) => heading.trim() === name)).toHaveLength(1);
    }

    await switchTo('设备');
    const leavingMaterials = leaving.filter({
      has: page.locator('h1').filter({ hasText: /^资料$/ }),
    });
    expect(await leavingMaterials.locator('h1').textContent()).toBe('资料');
    const pointerEvents = await leavingMaterials.evaluate(
      (module) => getComputedStyle(module).pointerEvents,
    );
    expect(pointerEvents).toBe('none');

    await switchTo('资料');
    expect(new URL(page.url()).pathname).toBe('/materials');
    // The second navigation committed while the previous page was still leaving.
    expect(await leaving.locator('h1').allTextContents()).toEqual(['设备']);
  } finally {
    output.close();
    driver.stdin.end();
  }
}, 20_000);
