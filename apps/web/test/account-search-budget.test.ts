import { describe, expect, it } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { SEARCH_BUDGET_MAX_SETTING } from '@along/contracts';
import { AccountSearchBudget } from '../src/features/account/view/AccountSearchBudget';

const personal = {
  backend: 'baidu',
  dailyUsage: Array.from({ length: 7 }, (_, index) => ({
    date: `2026-12-${String(7 - index).padStart(2, '0')}`,
    searches: 2,
    pages: index,
  })),
  personal: { used: 2, limit: 10, remaining: 8 },
  resetsAt: '2026-12-01T16:00:00.000Z',
  resetsAtDisplay: '2026/12/02 00:00',
};
const admin = {
  personalDailyLimit: 10,
  freeDailyCalls: 50,
  paidDailyBudgetFen: 60,
  used: 51,
  limit: 66,
  remaining: 15,
  estimatedPaidMilliYuan: 36,
};
const envelope = (data: unknown) =>
  Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'web-search-budget' });
const rejected = (status: number) =>
  Response.json(
    {
      code: status,
      data: null,
      msg: 'failed',
      error: { code: 'REJECTED', message: 'failed', request_id: 'web-search-budget' },
      request_id: 'web-search-budget',
    },
    { status },
  );

async function withPanel(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  verify: (ui: {
    open: () => Promise<void>;
    close: () => Promise<void>;
    container: HTMLElement;
    click: (label: string) => Promise<void>;
    edit: (field: string, value: string) => Promise<void>;
    navigations: string[];
    storage: Storage;
  }) => Promise<void>,
) {
  const browser = new Window({ url: 'http://web.test/account?section=search-budget' });
  const navigations: string[] = [];
  Object.defineProperty(browser.location, 'replace', {
    value: (target: string) => navigations.push(target),
  });
  const globals = {
    window: browser,
    document: browser.document,
    HTMLElement: browser.HTMLElement,
    HTMLButtonElement: browser.HTMLButtonElement,
    HTMLInputElement: browser.HTMLInputElement,
    HTMLTextAreaElement: browser.HTMLTextAreaElement,
    HTMLSelectElement: browser.HTMLSelectElement,
    MutationObserver: browser.MutationObserver,
    navigator: browser.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const original = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => handler(String(input), init)) as typeof fetch;
  let root: Root | undefined;
  try {
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await verify({
      open: () =>
        act(async () => root!.render(createElement(AccountSearchBudget, { csrfToken: 'csrf' }))),
      close: () => act(async () => root!.render(null)),
      container,
      navigations,
      storage: window.sessionStorage,
      click: (label) =>
        act(async () => {
          const button = Array.from(container.querySelectorAll('button')).find(
            (element) => (element.getAttribute('aria-label') ?? element.textContent) === label,
          );
          if (!button) throw new Error(`Missing button: ${label}`);
          if (button.type === 'submit' && !button.disabled) {
            button.form!.dispatchEvent(
              new window.Event('submit', { bubbles: true, cancelable: true }),
            );
          } else {
            button.click();
          }
        }),
      edit: (field, value) =>
        act(async () => {
          const input = container.querySelector<HTMLInputElement>(`#search-budget-${field}`)!;
          input.value = value;
          input.dispatchEvent(new window.Event('input', { bubbles: true }));
        }),
    });
  } finally {
    if (root) await act(async () => root?.unmount());
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await browser.happyDOM.close();
  }
}

describe('account search budget settings', () => {
  it('reads only when opened, updates usage on refresh and displays the Beijing reset', async () => {
    let reads = 0;
    await withPanel(
      (url, init) => {
        expect(url).toBe('/api/v1/me/search-budget');
        expect(init?.cache).toBe('no-store');
        expect(init?.credentials).toBe('same-origin');
        const used = ++reads;
        return envelope({ ...personal, personal: { used, limit: 10, remaining: 10 - used } });
      },
      async ({ open, close, click, container }) => {
        expect(reads).toBe(0);
        await open();
        expect(container.textContent).toContain('今日剩余9 次');
        expect(container.querySelector(`time[datetime="${personal.resetsAt}"]`)?.textContent).toBe(
          personal.resetsAtDisplay,
        );
        expect(container.textContent).toContain('北京时间 UTC+8');
        expect(container.querySelector('form')).toBeNull();
        await click('刷新用量');
        expect(container.textContent).toContain('今日剩余8 次');
        await close();
        await open();
        expect(reads).toBe(3);
        expect(container.textContent).toContain('今日剩余7 次');
      },
    );
  });

  it('shows personal search and page read counts without provider branding or quota controls', async () => {
    await withPanel(
      () => envelope({ ...personal, backend: 'deepseek', admin }),
      async ({ open, container }) => {
        await open();
        expect(container.textContent).toMatch(/今日搜索2 次.*今日网页读取0 页/);
        const oldest = container.querySelector('tbody tr:last-child');
        expect(oldest?.querySelector('time')?.dateTime).toBe('2026-12-01');
        expect([...oldest!.querySelectorAll('td')].map((cell) => cell.textContent)).toEqual([
          '2',
          '6',
        ]);
        expect(container.textContent).not.toMatch(/DeepSeek|百度/);
        expect(container.querySelector('form')).toBeNull();
      },
    );
  });

  it('shows server-granted admin controls, validates and restores drafts, and saves exact integer fen', async () => {
    const writes: unknown[] = [];
    let includeAdmin = true;
    await withPanel(
      (url, init) => {
        if (url === '/api/v1/me/search-budget') {
          return envelope(includeAdmin ? { ...personal, admin } : personal);
        }
        expect(url).toBe('/api/v1/admin/search-budget');
        expect(init?.method).toBe('PUT');
        expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
        const body = JSON.parse(String(init?.body));
        writes.push(body);
        return envelope({
          ...personal,
          personal: { used: 2, limit: 12, remaining: 10 },
          admin: { ...admin, ...body, estimatedPaidMilliYuan: 72 },
        });
      },
      async ({ open, click, edit, container }) => {
        await open();
        const money = container.querySelector<HTMLInputElement>(
          '#search-budget-paidDailyBudgetFen',
        )!;
        const limit = container.querySelector<HTMLInputElement>(
          '#search-budget-personalDailyLimit',
        )!;
        expect(money.value).toBe('0.60');
        expect(container.textContent).toContain('¥0.036');
        expect(container.textContent).toContain('实际费用以服务账单为准');
        await edit('personalDailyLimit', '10.5');
        await edit('paidDailyBudgetFen', '1.235');
        await click('保存额度设置');
        expect(limit.getAttribute('aria-invalid')).toBe('true');
        expect(money.getAttribute('aria-invalid')).toBe('true');
        await edit('personalDailyLimit', String(SEARCH_BUDGET_MAX_SETTING + 1));
        await edit('paidDailyBudgetFen', ((SEARCH_BUDGET_MAX_SETTING + 1) / 100).toFixed(2));
        await click('保存额度设置');
        expect(limit.getAttribute('aria-invalid')).toBe('true');
        expect(money.getAttribute('aria-invalid')).toBe('true');
        expect(writes).toEqual([]);
        await click('放弃修改');
        expect(limit.value).toBe('10');
        expect(money.value).toBe('0.60');
        expect(money.getAttribute('aria-invalid')).toBeNull();
        await edit('personalDailyLimit', '12');
        await edit('paidDailyBudgetFen', '1.23');
        await click('保存额度设置');
        expect(writes).toEqual([
          { personalDailyLimit: 12, freeDailyCalls: 50, paidDailyBudgetFen: 123 },
        ]);
        expect(container.querySelector('[role=status]')?.textContent).toBe('搜索额度已保存。');
        expect(container.textContent).toContain('今日剩余10 次');
        expect(container.textContent).toContain('¥0.072');
        includeAdmin = false;
        await click('刷新用量');
        expect(container.querySelector('form')).toBeNull();
        expect(container.textContent).not.toContain('预估付费');
      },
    );
  });

  it('recovers a protected GET 401 with an account return destination and clears action retries', async () => {
    const calls: string[] = [];
    await withPanel(
      (url, init) => {
        calls.push(`${init?.method} ${url}`);
        return rejected(401);
      },
      async ({ open, navigations, storage }) => {
        storage.setItem('run-cancel:conversation:run', 'old-key');
        storage.setItem('unrelated', 'keep');
        await open();
        expect(calls).toEqual(['GET /api/v1/me/search-budget']);
        expect(navigations).toEqual(['/login?returnTo=%2Faccount%3Fsection%3Dsearch-budget']);
        expect(storage.getItem('run-cancel:conversation:run')).toBeNull();
        expect(storage.getItem('unrelated')).toBe('keep');
      },
    );
  });

  it.each([401, 403])('uses one protected GET after a denied PUT %i', async (status) => {
    const calls: string[] = [];
    await withPanel(
      (url, init) => {
        calls.push(`${init?.method} ${url}`);
        if (calls.length === 1) return envelope({ ...personal, admin });
        if (init?.method === 'PUT') return rejected(status);
        return envelope({
          ...personal,
          personal: { used: 2, limit: 11, remaining: 9 },
          admin: { ...admin, personalDailyLimit: 11 },
        });
      },
      async ({ open, edit, click, container, navigations }) => {
        await open();
        await edit('personalDailyLimit', '12');
        await click('保存额度设置');
        expect(calls).toEqual([
          'GET /api/v1/me/search-budget',
          'PUT /api/v1/admin/search-budget',
          'GET /api/v1/me/search-budget',
        ]);
        expect(navigations).toEqual([]);
        expect(
          container.querySelector<HTMLInputElement>('#search-budget-personalDailyLimit')?.value,
        ).toBe('11');
        expect(container.textContent).toContain('今日剩余9 次');
        expect(container.querySelector('[role=alert]')?.textContent).toContain('本次保存被拒绝');
        expect(container.textContent).not.toContain('搜索额度已保存。');
      },
    );
  });

  it('removes admin controls when the readback after a rejected PUT reports lost access', async () => {
    let reads = 0;
    let writes = 0;
    await withPanel(
      (_url, init) => {
        if (init?.method === 'PUT') {
          writes++;
          return rejected(403);
        }
        return envelope(++reads === 1 ? { ...personal, admin } : personal);
      },
      async ({ open, edit, click, container }) => {
        await open();
        await edit('personalDailyLimit', '12');
        await click('保存额度设置');
        expect(writes).toBe(1);
        expect(reads).toBe(2);
        expect(container.querySelector('form')).toBeNull();
        expect(container.textContent).toContain('今日剩余8 次');
        expect(container.querySelector('[role=alert]')?.textContent).toContain('本次保存被拒绝');
      },
    );
  });

  it.each([503, 200])(
    'keeps a PUT %i without a matching receipt unconfirmed after readback',
    async (status) => {
      let reads = 0;
      let writes = 0;
      await withPanel(
        (_url, init) => {
          if (init?.method === 'PUT') {
            writes++;
            return status === 200 ? envelope({ ...personal, admin }) : rejected(status);
          }
          const current = ++reads === 1 ? admin : { ...admin, personalDailyLimit: 12 };
          return envelope({ ...personal, admin: current });
        },
        async ({ open, edit, click, container }) => {
          await open();
          await edit('personalDailyLimit', '12');
          await click('保存额度设置');
          expect(writes).toBe(1);
          expect(reads).toBe(1);
          expect(container.querySelector('[role=alert]')?.textContent).toContain(
            '无法确认保存结果',
          );
          await click('刷新用量');
          expect(writes).toBe(1);
          expect(reads).toBe(2);
          expect(container.textContent).not.toContain('搜索额度已保存。');
        },
      );
    },
  );
});
