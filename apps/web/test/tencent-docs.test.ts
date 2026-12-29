import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { useTencentDocs } from '../src/features/capabilities/viewmodel/use-tencent-docs';
import { isSettingsPath } from '../src/features/capabilities/model/capabilities';
import { workspaceHref } from '../src/shell/model/navigation';
import { clickButtonByText, createDomHarness, setControlValue } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const endpoint = '/api/v1/office/tencent-docs';
const createPath = `${endpoint}/create`;
const summaryPath = '/api/v1/model-providers/actions/summarize-notes';
const id = '11111111-1111-4111-8111-111111111111';
const otherOwner = '22222222-2222-4222-8222-222222222222';
const space = { id: 'space-a', title: '项目协作空间' };
const disconnected = { connected: false, revision: null } as const;
const connected = { connected: true as const, revision: 'space-revision-a', space };
const meeting = { id: 'source-a', title: '项目会议' };
const other = { id: 'source-b', title: '项目会议跟进' };
const receiptUrl = 'https://docs.qq.com/aio/p/doc-id?p=section';

const ok = (data: unknown) => okEnvelope(data);
const statusFor = (connection: object, ownerId = id) => ok({ ...connection, ownerId });
const signedIn = (ownerId = id, csrf: string | null = 'csrf') =>
  meEnvelope({ id: ownerId, csrfToken: csrf });
const failure = (status: number, code: string, reason?: string) =>
  errorEnvelope(status, code, 'error', { reason, requestId: 'test' });
const run = (fn: () => unknown) => act(async () => void (await fn()));

type Call = { path: string; body: unknown; csrf: string | null };
let browser: Window | undefined;
const dom = createDomHarness();

afterEach(async () => {
  browser = undefined;
  await dom.cleanup();
});

async function mount(
  handle: (call: Call, signal: AbortSignal | null | undefined) => Response | Promise<Response>,
  getMe: () => Response | Promise<Response> = signedIn,
) {
  const url = 'http://web.test/connectors?app=tencent-docs';
  browser = dom.installWindow(new Window({ url }));
  const calls: Call[] = [];
  dom.setFetch((async (input, init) => {
    const path = String(input);
    if (path === '/api/v1/me') return getMe();
    const call: Call = {
      path,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      csrf: new Headers(init?.headers).get('x-csrf-token'),
    };
    calls.push(call);
    return handle(call, init?.signal);
  }) as typeof fetch);
  let vm!: ReturnType<typeof useTencentDocs>;
  function Probe() {
    vm = useTencentDocs();
    return null;
  }
  async function remount(reload = false) {
    await dom.unmountAll();
    if (reload && browser) {
      const next = new Window({ url });
      for (let i = 0; i < browser.sessionStorage.length; i++) {
        const key = browser.sessionStorage.key(i);
        if (key !== null) next.sessionStorage.setItem(key, browser.sessionStorage.getItem(key)!);
      }
      browser = dom.installWindow(next);
    }
    await dom.mount(createElement(Probe));
  }
  await remount();
  return {
    get vm() {
      return vm;
    },
    calls,
    remount,
  };
}

function draftRead(call: Call) {
  if (call.path === `${endpoint}/read`) return ok({ text: '选择的会议正文' });
  if (call.path === summaryPath) return ok({ summary: '## 行动项\n- 核对排期' });
  return null;
}

async function prepareDraft(model: Awaited<ReturnType<typeof mount>>) {
  await run(() => model.vm.select(meeting));
  await run(() => model.vm.generate());
}

describe('Tencent Docs connectors screen', () => {
  it('registers settings route, preserves conversation context, and opens onboarding dialog', async () => {
    browser = dom.installWindow(new Window({ url: 'http://web.test/connectors' }));
    // Dialog portals need the test DOM installed before loading the connector route.
    const { default: ConnectorsPage } = await import('../src/app/connectors/page');
    const pendingStatus = Promise.withResolvers<Response>();
    let statusReads = 0;
    dom.setFetch((async (input) => {
      if (String(input) === endpoint) {
        statusReads++;
        return pendingStatus.promise;
      }
      if (String(input) !== '/api/v1/office/feishu/bot') throw new Error('Unexpected');
      return ok({ state: 'idle' });
    }) as typeof fetch);
    const { container, root } = await dom.mount(
      await ConnectorsPage({ searchParams: Promise.resolve({}) }),
    );
    expect(container.querySelector('article[aria-label="飞书"]')).not.toBeNull();
    await run(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="连接腾讯文档"]')!.click(),
    );
    const dialog = document.querySelector('[data-testid="tencent-docs-onboarding-dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(statusReads).toBe(1);
    await run(() => pendingStatus.resolve(statusFor(connected)));
    expect(container.querySelector('[aria-label="管理腾讯文档"]')).not.toBeNull();
    expect(container.textContent).toContain(space.title);
    await clickButtonByText(dialog, '同意边界并继续');
    expect(dialog.textContent).toContain(space.title);
    expect(statusReads).toBe(1);
    await run(() => root.unmount());
    expect(isSettingsPath('/connectors')).toBe(true);
    expect(
      workspaceHref('/connectors?app=tencent-docs', {
        botId: null,
        conversationId: id,
        runId: null,
        initialIntent: null,
      }),
    ).toBe(`/connectors?app=tencent-docs&conversation_id=${id}`);
    expect(
      renderToStaticMarkup(
        await ConnectorsPage({ searchParams: Promise.resolve({ app: 'tencent-docs' }) }),
      ),
    ).toContain('腾讯文档');
  });

  it.each([
    { entry: 'catalog dialog', dialog: true, bindLabel: '确认并连接空间' },
    { entry: 'management page', dialog: false, bindLabel: '确认连接' },
  ])(
    'recovers and binds an explicitly chosen space from the $entry',
    async ({ dialog, bindLabel }) => {
      const page = dom.install({
        url: `http://web.test/connectors${dialog ? '' : '?app=tencent-docs'}`,
      });
      // Import after installing the test DOM so the dialog can use its portal.
      const { default: ConnectorsPage } = await import('../src/app/connectors/page');
      const revision = 'previous-revision';
      let statusReads = 0;
      let firstReads = 0;
      const connections: unknown[] = [];
      dom.setFetch(async (input, init) => {
        const path = String(input);
        if (path === '/api/v1/me') return signedIn();
        if (path === '/api/v1/office/feishu/bot') return ok({ state: 'idle' });
        if (path === endpoint)
          return ++statusReads === 1
            ? failure(502, 'BAD_GATEWAY')
            : statusFor({ connected: false, revision });
        if (path === `${endpoint}/spaces`) {
          const body = JSON.parse(String(init?.body));
          if (body.page === 1) return ok({ spaces: [space], nextPage: null });
          return ++firstReads === 1
            ? failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE')
            : ok({ spaces: [], nextPage: 1 });
        }
        if (path === `${endpoint}/connect`) {
          connections.push(JSON.parse(String(init?.body)));
          return ok(connected);
        }
        return Response.error();
      });
      const { container } = await dom.mount(
        await ConnectorsPage({
          searchParams: Promise.resolve(dialog ? {} : { app: 'tencent-docs' }),
        }),
      );
      let scope: Element = container;
      if (dialog) {
        await run(() =>
          container.querySelector<HTMLButtonElement>('button[aria-label="连接腾讯文档"]')!.click(),
        );
        scope = document.querySelector('[data-testid="tencent-docs-onboarding-dialog"]')!;
        await clickButtonByText(scope, '同意边界并继续');
      }
      await clickButtonByText(scope, '重新查看连接状态');

      const passwordInput = 'input[type="password"]';
      async function submitToken() {
        await setControlValue(
          page,
          scope.querySelector<HTMLInputElement>(passwordInput)!,
          'space-token',
        );
        await clickButtonByText(scope, dialog ? '验证并列出空间' : '列出空间');
      }

      await submitToken();
      expect(scope.textContent).toContain('腾讯文档暂时无法完成操作');
      if (dialog) {
        expect(scope.querySelector<HTMLInputElement>(passwordInput)?.value).toBe('');
        await submitToken();
      } else {
        expect(scope.querySelector(passwordInput)).toBeNull();
        await clickButtonByText(scope, '重新列出空间');
      }
      expect(scope.textContent).toContain('暂无可访问的空间');
      expect(scope.querySelector('input[type="radio"]')).toBeNull();

      await clickButtonByText(scope, '加载下一页');
      const radio = scope.querySelector<HTMLInputElement>('input[type="radio"]')!;
      expect(radio.closest('label')?.textContent?.trim()).toBe(space.title);
      expect(radio.checked).toBe(false);
      await clickButtonByText(scope, bindLabel);
      expect(connections).toEqual([]);
      await run(() => radio.click());
      await clickButtonByText(scope, bindLabel);
      expect(connections).toEqual([
        { token: 'space-token', revision, spaceId: space.id, spacePage: 1 },
      ]);
      expect(scope.textContent).toContain(space.title);
    },
  );

  it('paginates spaces with retry/CSRF, requires explicit selection, and aborts listing on unmount', async () => {
    let p0 = 0,
      p1 = 0,
      connects = 0;
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor({ connected: false, revision: 'prev-rev' });
      if (call.path === `${endpoint}/spaces`) {
        const { token, page } = call.body as { token: string; page: number };
        if (token === 'old')
          return ++p0 === 1
            ? failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE')
            : ok({ spaces: [], nextPage: null });
        if (page === 0) return ok({ spaces: [], nextPage: 1 });
        return ++p1 === 1
          ? failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE')
          : ok({ spaces: [space], nextPage: null });
      }
      if (call.path === `${endpoint}/connect`)
        return ++connects === 1
          ? failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE')
          : ok(connected);
      return Response.error();
    });
    await run(() => model.vm.loadSpaces('old'));
    expect(model.vm.error).toBeTruthy();
    await run(() => model.vm.loadSpaces());
    await run(() => model.vm.editToken());
    await run(() => model.vm.loadSpaces('  new  '));
    await run(() => model.vm.loadSpaces(undefined, true));
    await run(() => model.vm.loadSpaces(undefined, true));
    await run(() => model.vm.connect());
    expect(connects).toBe(0);
    await run(() => model.vm.setSpaceId(space.id));
    await run(() => model.vm.connect());
    await run(() => model.vm.connect());
    expect(model.vm.connection).toEqual(connected);
    expect(
      model.calls
        .filter(({ path }) => path === `${endpoint}/connect`)
        .every((c) => c.csrf === 'csrf'),
    ).toBe(true);
    expect(browser?.localStorage.length).toBe(0);
    expect(browser?.sessionStorage.length).toBe(0);

    const listing = Promise.withResolvers<Response>();
    let listingSignal: AbortSignal | null | undefined;
    const m2 = await mount((call, signal) =>
      call.path === endpoint
        ? statusFor(disconnected)
        : call.path === `${endpoint}/spaces`
          ? ((listingSignal = signal), listing.promise)
          : Response.error(),
    );
    await run(() => m2.vm.loadSpaces('temp-token'));
    await m2.remount();
    expect(listingSignal?.aborted).toBe(true);
    await run(() => listing.resolve(ok({ spaces: [space], nextPage: null })));
    expect(m2.vm.spaces).toBeNull();
  });

  it('discards token/selection and search/source when owner switches during preflight or summarize', async () => {
    const preflight = Promise.withResolvers<Response>();
    let ownerId = id;
    let holdMe = false;
    const m1 = await mount(
      (call) => {
        if (call.path === endpoint) return statusFor(disconnected, ownerId);
        if (call.path === `${endpoint}/spaces`) return ok({ spaces: [space], nextPage: null });
        if (call.path === `${endpoint}/connect`) return ok(connected);
        return Response.error();
      },
      () => (holdMe ? preflight.promise : signedIn(ownerId, ownerId === id ? 'csrf' : 'csrf-b')),
    );
    await run(() => m1.vm.loadSpaces('owner-a-token'));
    await run(() => m1.vm.setSpaceId(space.id));
    holdMe = true;
    await run(() => m1.vm.connect());
    ownerId = otherOwner;
    holdMe = false;
    await run(() => preflight.resolve(signedIn(ownerId, 'csrf-b')));
    expect(m1.calls.filter(({ path }) => path === `${endpoint}/connect`)).toHaveLength(0);
    expect(m1.vm.spaces).toBeNull();
    await run(() => m1.vm.loadSpaces('owner-b-token'));
    expect(m1.calls.at(-1)).toMatchObject({ path: `${endpoint}/spaces`, csrf: 'csrf-b' });

    ownerId = id;
    const otherConn = {
      ...connected,
      revision: 'rev-b',
      space: { id: 'space-b', title: 'B 空间' },
    };
    const m2 = await mount(
      (call) => {
        if (call.path === endpoint)
          return statusFor(ownerId === id ? connected : otherConn, ownerId);
        if (call.path === `${endpoint}/search`) return ok({ documents: [meeting], nextPage: null });
        return draftRead(call) ?? Response.error();
      },
      () => signedIn(ownerId, ownerId === id ? 'csrf' : 'csrf-b'),
    );
    await run(() => m2.vm.setQuery('项目会议'));
    await run(() => m2.vm.searchTitle());
    await run(() => m2.vm.select(meeting));
    ownerId = otherOwner;
    await run(() => m2.vm.generate());
    expect(m2.calls.filter(({ path }) => path === summaryPath)).toHaveLength(0);
    expect(m2.vm.connection).toEqual(otherConn);
    expect(m2.vm.source).toBeNull();
  });

  it('paginates/deduplicates search, suppresses concurrent create, and isolates secrets from storage', async () => {
    const created = Promise.withResolvers<Response>();
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === `${endpoint}/search`) {
        const { page } = call.body as { page: number };
        if (page === 0) return ok({ documents: [], nextPage: 1 });
        if (page === 1) return ok({ documents: [meeting], nextPage: 2 });
        return ok({ documents: [{ ...meeting, title: '重复' }, other], nextPage: null });
      }
      if (call.path === `${endpoint}/disconnect`) return ok(disconnected);
      if (call.path === createPath) return created.promise;
      return draftRead(call) ?? Response.error();
    });
    await run(() => model.vm.setQuery('项目会议'));
    await run(() => model.vm.searchTitle());
    await run(() => model.vm.setQuery('未提交'));
    await run(() => model.vm.searchTitle(true));
    await run(() => model.vm.searchTitle(true));
    expect(model.vm.search).toEqual({
      query: '项目会议',
      documents: [meeting, other],
      nextPage: null,
    });
    await prepareDraft(model);
    await run(() => model.vm.editDraft('title', '已核对的跟进'));
    await run(() => model.vm.editDraft('markdown', '- 发布更新'));
    await run(() => {
      model.vm.create();
      model.vm.create();
      model.vm.select(other);
    });
    expect(model.calls.filter(({ path }) => path === createPath)).toEqual([
      {
        path: createPath,
        body: { revision: connected.revision, title: '已核对的跟进', markdown: '- 发布更新' },
        csrf: 'csrf',
      },
    ]);
    await run(() => created.resolve(ok({ url: receiptUrl })));
    expect(model.vm.publication).toEqual({
      kind: 'created',
      title: '已核对的跟进',
      url: receiptUrl,
    });
    await run(() => model.vm.disconnect());
    const saved = browser!.sessionStorage.getItem(browser!.sessionStorage.key(0)!)!;
    expect(saved).toContain('已核对的跟进');
    expect(saved).not.toContain('选择的会议正文');
    expect(saved).not.toContain('- 发布更新');
  });

  it('handles 502/413/409/indeterminate/storage-blocked and recovers in-flight receipts across remount/reload', async () => {
    let creates = 0;
    const m1 = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === createPath) {
        creates++;
        if (creates === 1) return failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE');
        if (creates === 2) return new Response('Payload Too Large', { status: 413 });
        if (creates === 3) return failure(409, 'STATE_CONFLICT');
        if (creates === 4) return failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_CREATE_INDETERMINATE');
        return ok({ url: receiptUrl });
      }
      return draftRead(call) ?? Response.error();
    });
    await prepareDraft(m1);
    for (let i = 0; i < 3; i++) {
      await run(() => m1.vm.create());
      expect(m1.vm.publication).toBeUndefined();
    }
    await run(() => m1.vm.create());
    expect(m1.vm.publication).toMatchObject({ kind: 'indeterminate' });
    await run(() => m1.vm.confirmNotCreated(meeting.id));
    await run(() => m1.vm.create());
    expect(m1.vm.publication).toMatchObject({ kind: 'created', url: receiptUrl });

    let revision = connected.revision;
    const m2 = await mount((call) => {
      if (call.path === endpoint) return statusFor({ ...connected, revision });
      if (call.path === createPath)
        return failure(409, 'STATE_CONFLICT', 'TENCENT_DOCS_CONNECTION_CHANGED');
      return draftRead(call) ?? Response.error();
    });
    await prepareDraft(m2);
    revision = 'space-revision-b';
    await run(() => m2.vm.create());
    expect(m2.vm.connection?.revision).toBe(revision);
    expect(m2.vm.source).toBeNull();

    // In-flight recovery across remount & reload, isolated by revision, and storage-blocked fail-closed
    let conn: { connected: boolean; revision: string | null; space?: typeof space } = connected;
    const pending = Promise.withResolvers<Response>();
    const m3 = await mount((call, signal) => {
      if (call.path === endpoint) return statusFor(conn);
      if (call.path === createPath) {
        expect(signal).toBeUndefined();
        return pending.promise;
      }
      return draftRead(call) ?? Response.error();
    });
    await prepareDraft(m3);
    await run(() => m3.vm.editDraft('title', '自定义纪要标题'));
    await run(() => m3.vm.create());
    await m3.remount();
    expect(m3.vm.receipts?.get(meeting.id)).toEqual({ kind: 'pending', title: '自定义纪要标题' });
    await m3.remount(true);
    expect(m3.vm.receipts?.get(meeting.id)).toEqual({
      kind: 'indeterminate',
      title: '自定义纪要标题',
    });
    conn = { ...connected, revision: 'different-revision' };
    await m3.remount();
    expect(m3.vm.receipts?.size).toBe(0);
    await run(() => pending.resolve(ok({ url: receiptUrl })));
    expect(m3.vm.receipts?.size).toBe(0);

    await prepareDraft(m3);
    Object.defineProperty(browser!, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    await run(() => m3.vm.create());
    expect(m3.vm.error).toBeTruthy();
    expect(m3.calls.filter(({ path }) => path === createPath)).toHaveLength(1);
  });

  it.each([
    { label: 'missing CSRF', unauthorized: false },
    { label: 'HTTP 401', unauthorized: true },
  ])('clears draft and receipts on unsigned session ($label)', async ({ unauthorized }) => {
    let signedOut = false;
    const noSession = () => failure(401, 'UNAUTHENTICATED');
    const model = await mount(
      (call) =>
        call.path === endpoint
          ? signedOut
            ? noSession()
            : statusFor(connected)
          : (draftRead(call) ?? ok({ url: receiptUrl })),
      () => (signedOut ? (unauthorized ? noSession() : signedIn(id, null)) : signedIn()),
    );
    await prepareDraft(model);
    signedOut = true;
    await run(() => model.vm.create());
    expect(model.vm.error).toBe('请先登录 Along。');
    expect(model.vm.connection).toBeNull();
    expect(model.vm.source).toBeNull();
  });

  it.each([
    'https://docs.qq.com.evil.test/doc/p/abc',
    'https://user:pass@docs.qq.com/doc/p/abc',
    'blob:https://docs.qq.com/abc',
    'http://docs.qq.com/doc/p/abc',
  ])('treats unsafe create receipt URL as indeterminate: %s', async (url) => {
    const model = await mount((call) =>
      call.path === endpoint
        ? statusFor(connected)
        : call.path === createPath
          ? ok({ url })
          : (draftRead(call) ?? Response.error()),
    );
    await prepareDraft(model);
    await run(() => model.vm.create());
    expect(model.vm.publication).toMatchObject({ kind: 'indeterminate' });
  });
});
