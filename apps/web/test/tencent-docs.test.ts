import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import ConnectorsPage from '../src/app/connectors/page';
import { useTencentDocs } from '../src/features/capabilities/viewmodel/use-tencent-docs';
import { isSettingsPath } from '../src/features/capabilities/model/capabilities';
import { workspaceHref } from '../src/shell/model/navigation';

const endpoint = '/api/v1/office/tencent-docs';
const id = '11111111-1111-4111-8111-111111111111';
const otherOwner = '22222222-2222-4222-8222-222222222222';
const disconnected = { connected: false, revision: null } as const;
const space = { id: 'space-a', title: '项目协作空间' };
const connected = { connected: true as const, revision: 'space-revision-a', space };
const meeting = { id: 'source-a', title: '项目会议' };
const other = { id: 'source-b', title: '项目会议跟进' };
const receiptUrl = 'https://docs.qq.com/aio/p/doc-id?p=section';
const createPath = `${endpoint}/create`;
const summaryPath = '/api/v1/model-providers/actions/summarize-notes';
const originalFetch = globalThis.fetch;
const ok = (data: unknown) =>
  Response.json({ code: 0, msg: 'ok', data, error: null, request_id: 'test' });
const statusFor = (connection: object, ownerId = id) => ok({ ...connection, ownerId });
const signedIn = (ownerId = id, csrf: string | null = 'csrf') =>
  ok({ user: { id: ownerId, display_name: 'Owner' }, csrf_token: csrf, confirmed_timezone: null });
function failure(status: number, code: string, reason?: string) {
  return Response.json(
    {
      code: status,
      msg: 'error',
      data: null,
      error: {
        code,
        message: 'error',
        request_id: 'test',
        details: reason ? { reason } : undefined,
      },
      request_id: 'test',
    },
    { status },
  );
}

type Call = { path: string; body: unknown; csrf: string | null };
let browser: Window | undefined;
const windows: Window[] = [];
let root: Root | undefined;
const originalGlobals = new Map<string, PropertyDescriptor | undefined>();

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  for (const page of windows.splice(0)) await page.happyDOM.close();
  browser = undefined;
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  originalGlobals.clear();
  globalThis.fetch = originalFetch;
});

function installWindow(page: Window) {
  windows.push(page);
  browser = page;
  for (const [key, value] of Object.entries({
    window: browser,
    document: browser.document,
    navigator: browser.navigator,
    Node: browser.Node,
    Element: browser.Element,
    HTMLElement: browser.HTMLElement,
    HTMLButtonElement: browser.HTMLButtonElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    if (!originalGlobals.has(key))
      originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
}

async function mount(
  handle: (call: Call, signal: AbortSignal | null | undefined) => Response | Promise<Response>,
  getMe: () => Response | Promise<Response> = signedIn,
) {
  const url = 'http://web.test/connectors?app=tencent-docs';
  installWindow(new Window({ url }));
  const calls: Call[] = [];
  globalThis.fetch = (async (input, init) => {
    const path = String(input);
    if (path === '/api/v1/me') return getMe();
    const call: Call = {
      path,
      body: init?.body ? JSON.parse(String(init.body)) : null,
      csrf: new Headers(init?.headers).get('x-csrf-token'),
    };
    calls.push(call);
    return handle(call, init?.signal);
  }) as typeof fetch;
  let vm!: ReturnType<typeof useTencentDocs>;
  function Probe() {
    vm = useTencentDocs();
    return null;
  }
  async function remount(reload = false) {
    if (root) await act(async () => root?.unmount());
    if (reload && browser) {
      // A fresh Window drops the previous document's memory while preserving the tab's storage.
      const next = new Window({ url });
      const stored = browser.sessionStorage;
      for (let index = 0; index < stored.length; index++) {
        const key = stored.key(index);
        if (key !== null) next.sessionStorage.setItem(key, stored.getItem(key)!);
      }
      installWindow(next);
    }
    root = createRoot(document.createElement('div'));
    await act(async () => root?.render(createElement(Probe)));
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

describe('Tencent Docs connectors screen', () => {
  it('registers the settings destination, preserves conversation context, and keeps both cards', async () => {
    const page = await ConnectorsPage({ searchParams: Promise.resolve({}) });
    installWindow(new Window({ url: 'http://web.test/connectors' }));
    globalThis.fetch = (async (input) => {
      if (String(input) !== '/api/v1/office/feishu/bot') throw new Error('Unexpected request');
      return ok({ state: 'idle' });
    }) as typeof fetch;
    const list = document.createElement('div');
    root = createRoot(list);
    await act(async () => root?.render(page));
    expect(list.querySelector('button[aria-label="连接飞书"]')).not.toBeNull();
    expect(list.querySelector('a[aria-label="连接腾讯文档"]')?.getAttribute('href')).toBe(
      '/connectors?app=tencent-docs',
    );
    expect(isSettingsPath('/connectors')).toBe(true);
    const href = workspaceHref('/connectors?app=tencent-docs', {
      botId: null,
      conversationId: id,
      runId: null,
      initialIntent: null,
    });
    expect(href).toBe(`/connectors?app=tencent-docs&conversation_id=${id}`);
    const feishu = renderToStaticMarkup(
      await ConnectorsPage({ searchParams: Promise.resolve({ app: 'feishu' }) }),
    );
    expect(feishu).toContain('连接我的飞书');
    expect(feishu).toContain('飞书机器人');
    expect(feishu).toContain('正在检查连接');
    expect(feishu).toContain('href="/connectors"');
    expect(feishu).toContain('返回连接应用');
    const screen = renderToStaticMarkup(
      await ConnectorsPage({
        searchParams: Promise.resolve({ app: 'tencent-docs' }),
      }),
    );
    expect(screen).toContain('腾讯文档');
    expect(screen).toContain('返回连接应用');
  });

  it('requires explicit selection after listing and supports empty pages, retry, and replacing the token', async () => {
    const initial = { connected: false, revision: 'previous-revision' } as const;
    const listedSpace = { ...space, title: '列表中的名称' };
    let pageZeroAttempts = 0;
    let pageOneAttempts = 0;
    let connects = 0;
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(initial);
      if (call.path === `${endpoint}/spaces`) {
        const { token, page } = call.body as { token: string; page: number };
        if (token === 'old-token') {
          if (++pageZeroAttempts === 1)
            return failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE');
          return ok({ spaces: [], nextPage: null });
        }
        if (page === 0) return ok({ spaces: [], nextPage: 1 });
        if (++pageOneAttempts === 1) return failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE');
        return ok({ spaces: [listedSpace, { id: 'space-b', title: '另一空间' }], nextPage: null });
      }
      if (call.path === `${endpoint}/connect`) {
        if (++connects === 1) return failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE');
        return ok(connected);
      }
      return Response.error();
    });
    await act(async () => model.vm.loadSpaces('old-token'));
    expect(model.vm.error).toContain('稍后重试');
    expect(model.vm.spaces).toBeNull();
    await act(async () => model.vm.loadSpaces());
    expect(model.vm.spaces).toEqual({ options: [], nextPage: null });
    await act(async () => model.vm.editToken());
    expect(model.vm.listingSpaces).toBe(false);
    expect(model.vm.spaces).toBeNull();
    await act(async () => model.vm.loadSpaces());
    await act(async () => model.vm.loadSpaces('  new-token  '));
    expect(model.vm.spaces).toEqual({ options: [], nextPage: 1 });
    await act(async () => model.vm.loadSpaces(undefined, true));
    expect(model.vm.error).toContain('稍后重试');
    expect(model.vm.spaces?.nextPage).toBe(1);
    await act(async () => model.vm.loadSpaces(undefined, true));
    expect(model.vm.spaces?.options[0]).toEqual({ ...listedSpace, page: 1 });
    await act(async () => model.vm.connect());
    expect(connects).toBe(0);
    await act(async () => model.vm.setSpaceId(space.id));
    expect(connects).toBe(0);
    await act(async () => model.vm.connect());
    expect(model.vm.error).toContain('稍后重试');
    expect(model.vm.selectedSpace?.id).toBe(space.id);
    await act(async () => model.vm.connect());
    expect(model.vm.connection).toEqual(connected);
    expect(model.vm.listingSpaces).toBe(false);
    expect(model.vm.spaces).toBeNull();
    expect(model.vm.selectedSpace).toBeUndefined();
    expect(
      model.calls
        .filter(({ path }) => path === `${endpoint}/spaces`)
        .map(({ body, csrf }) => ({ body, csrf })),
    ).toEqual([
      { body: { token: 'old-token', page: 0 }, csrf: 'csrf' },
      { body: { token: 'old-token', page: 0 }, csrf: 'csrf' },
      { body: { token: 'new-token', page: 0 }, csrf: 'csrf' },
      { body: { token: 'new-token', page: 1 }, csrf: 'csrf' },
      { body: { token: 'new-token', page: 1 }, csrf: 'csrf' },
    ]);
    const connectBody = {
      token: 'new-token',
      revision: initial.revision,
      spaceId: space.id,
      spacePage: 1,
    };
    expect(model.calls.filter(({ path }) => path === `${endpoint}/connect`)).toEqual([
      { path: `${endpoint}/connect`, body: connectBody, csrf: 'csrf' },
      { path: `${endpoint}/connect`, body: connectBody, csrf: 'csrf' },
    ]);
    expect(browser?.localStorage.length).toBe(0);
    expect(browser?.sessionStorage.length).toBe(0);
    expect(browser?.location.search).toBe('?app=tencent-docs');
  });

  it('cancels listing on leave and requires a fresh token when returning', async () => {
    const listing = Promise.withResolvers<Response>();
    let listingSignal: AbortSignal | null | undefined;
    const model = await mount((call, signal) => {
      if (call.path === endpoint) return statusFor(disconnected);
      if (call.path === `${endpoint}/spaces`) {
        listingSignal = signal;
        return listing.promise;
      }
      return Response.error();
    });
    await act(async () => model.vm.loadSpaces('test-personal-token'));
    expect(model.vm.pending).toBe('spaces');
    await model.remount();
    expect(listingSignal?.aborted).toBe(true);
    await act(async () => listing.resolve(ok({ spaces: [space], nextPage: null })));
    expect(model.vm.spaces).toBeNull();
    expect(model.vm.listingSpaces).toBe(false);
    await act(async () => model.vm.loadSpaces());
    expect(model.calls.filter(({ path }) => path === `${endpoint}/spaces`)).toHaveLength(1);
  });

  it('discards the listed token and selection when the owner changes during connect preflight', async () => {
    const preflight = Promise.withResolvers<Response>();
    let ownerId = id;
    let checkingConnect = false;
    const model = await mount(
      (call) => {
        if (call.path === endpoint) return statusFor(disconnected, ownerId);
        if (call.path === `${endpoint}/spaces`) return ok({ spaces: [space], nextPage: null });
        if (call.path === `${endpoint}/connect`) return ok(connected);
        return Response.error();
      },
      () =>
        checkingConnect ? preflight.promise : signedIn(ownerId, ownerId === id ? 'csrf' : 'csrf-b'),
    );

    await act(async () => model.vm.loadSpaces('owner-a-token'));
    await act(async () => model.vm.setSpaceId(space.id));
    expect(model.vm.selectedSpace?.id).toBe(space.id);
    checkingConnect = true;
    await act(async () => model.vm.connect());
    expect(model.vm.pending).toBe('connect');
    ownerId = otherOwner;
    checkingConnect = false;
    await act(async () => preflight.resolve(signedIn(ownerId, 'csrf-b')));

    expect(model.calls.filter(({ path }) => path === `${endpoint}/connect`)).toHaveLength(0);
    expect(model.calls.filter(({ path }) => path === endpoint)).toHaveLength(2);
    expect(model.vm.connection).toEqual(disconnected);
    expect(model.vm.error).toContain('帐号已更改');
    expect(model.vm.listingSpaces).toBe(false);
    expect(model.vm.spaces).toBeNull();
    expect(model.vm.selectedSpace).toBeUndefined();
    await act(async () => model.vm.loadSpaces());
    await act(async () => model.vm.connect());
    expect(model.calls.filter(({ path }) => path === `${endpoint}/spaces`)).toHaveLength(1);
    expect(model.calls.filter(({ path }) => path === `${endpoint}/connect`)).toHaveLength(0);
    await act(async () => model.vm.loadSpaces('owner-b-token'));
    expect(model.calls.at(-1)).toEqual({
      path: `${endpoint}/spaces`,
      csrf: 'csrf-b',
      body: { token: 'owner-b-token', page: 0 },
    });
  });

  it('discards search and source when the owner switches before sending notes to the default model', async () => {
    let ownerId = id;
    const current = {
      ...connected,
      revision: 'space-revision-b',
      space: { id: 'space-b', title: 'B 的空间' },
    };
    const model = await mount(
      (call) => {
        if (call.path === endpoint) return statusFor(ownerId === id ? connected : current, ownerId);
        if (call.path === `${endpoint}/search`) return ok({ documents: [meeting], nextPage: null });
        return draftRead(call) ?? Response.error();
      },
      () => signedIn(ownerId, ownerId === id ? 'csrf' : 'csrf-b'),
    );

    await act(async () => model.vm.setQuery('项目会议'));
    await act(async () => model.vm.searchTitle());
    await act(async () => model.vm.select(meeting));
    expect(model.vm.search?.documents).toEqual([meeting]);
    expect(model.vm.source?.text).toBe('选择的会议正文');
    ownerId = otherOwner;
    await act(async () => model.vm.generate());

    expect(model.calls.filter(({ path }) => path === summaryPath)).toHaveLength(0);
    expect(model.calls.filter(({ path }) => path === endpoint)).toHaveLength(2);
    expect(model.vm.connection).toEqual(current);
    expect(model.vm.error).toContain('帐号已更改');
    expect(model.vm.query).toBe('');
    expect(model.vm.search).toBeNull();
    expect(model.vm.source).toBeNull();
    await act(async () => model.vm.generate());
    expect(model.calls.filter(({ path }) => path === summaryPath)).toHaveLength(0);
  });

  it('paginates from an empty page, deduplicates IDs, summarizes the selected text, and suppresses concurrent create', async () => {
    const created = Promise.withResolvers<Response>();
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(disconnected);
      if (call.path === `${endpoint}/spaces`) return ok({ spaces: [space], nextPage: null });
      if (call.path === `${endpoint}/connect`) return ok(connected);
      if (call.path === `${endpoint}/search`) {
        const { page } = call.body as { page: number };
        if (page === 0) return ok({ documents: [], nextPage: 1 });
        if (page === 1) return ok({ documents: [meeting], nextPage: 2 });
        return ok({ documents: [{ ...meeting, title: '重复条目' }, other], nextPage: null });
      }
      if (call.path === `${endpoint}/disconnect`) return ok(disconnected);
      if (call.path === createPath) return created.promise;
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.loadSpaces('test-personal-token'));
    await act(async () => model.vm.setSpaceId(space.id));
    await act(async () => model.vm.connect());
    expect(model.vm.connection).toEqual(connected);
    await act(async () => model.vm.setQuery('项目会议'));
    await act(async () => model.vm.searchTitle());
    expect(model.vm.search).toMatchObject({ documents: [], nextPage: 1 });
    await act(async () => model.vm.setQuery('还未提交的新词'));
    await act(async () => model.vm.searchTitle(true));
    await act(async () => model.vm.searchTitle(true));
    expect(model.vm.search).toEqual({
      query: '项目会议',
      documents: [meeting, other],
      nextPage: null,
    });
    expect(
      model.calls.filter(({ path }) => path.endsWith('/search')).map(({ body }) => body),
    ).toEqual([0, 1, 2].map((page) => ({ revision: connected.revision, query: '项目会议', page })));
    await act(async () => model.vm.select(meeting));
    expect(model.calls.some(({ path }) => path === summaryPath)).toBe(false);
    await act(async () => model.vm.generate());
    expect(model.calls.find(({ path }) => path === summaryPath)?.body).toEqual({
      notes: '选择的会议正文',
    });
    expect(model.calls.some(({ path }) => path === createPath)).toBe(false);
    await act(async () => model.vm.editDraft('title', '已核对的跟进'));
    await act(async () => model.vm.editDraft('markdown', '- 发布更新'));
    await act(async () => {
      model.vm.create();
      model.vm.create();
      model.vm.select(other);
    });
    expect(model.vm.pending).toBe('create');
    expect(model.vm.source?.document).toEqual(meeting);
    expect(model.calls.filter(({ path }) => path === createPath)).toEqual([
      {
        path: createPath,
        body: { revision: connected.revision, title: '已核对的跟进', markdown: '- 发布更新' },
        csrf: 'csrf',
      },
    ]);
    await act(async () => created.resolve(ok({ url: receiptUrl })));
    expect(model.vm.publication).toEqual({
      kind: 'created',
      title: '已核对的跟进',
      url: receiptUrl,
    });
    await act(async () => model.vm.select(other));
    expect(model.vm.publication).toBeUndefined();
    expect(model.vm.source?.draft).toBeNull();
    await act(async () => model.vm.disconnect());
    expect(model.vm.connection).toEqual(disconnected);
    expect(model.vm.search).toBeNull();
    expect(model.vm.source).toBeNull();
    expect(model.calls.find(({ path }) => path.endsWith('/connect'))).toEqual({
      path: `${endpoint}/connect`,
      body: { token: 'test-personal-token', revision: null, spaceId: space.id, spacePage: 0 },
      csrf: 'csrf',
    });
    expect(browser?.localStorage.length).toBe(0);
    expect(model.vm.receipts?.size).toBe(0);
    const storage = browser!.sessionStorage;
    const saved = storage.getItem(storage.key(0)!)!;
    expect(saved).toContain('已核对的跟进');
    expect(saved).not.toContain('项目会议');
    expect(saved).not.toContain('选择的会议正文');
    expect(saved).not.toContain('- 发布更新');
    expect(saved).not.toContain('test-personal-token');
  });

  it('separates failed search and known publish rejection from an unknown create outcome', async () => {
    let creates = 0;
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === `${endpoint}/search`)
        return failure(502, 'BAD_GATEWAY', 'TENCENT_DOCS_UNAVAILABLE');
      if (call.path === createPath) {
        creates++;
        if (creates === 3) return ok({ url: receiptUrl });
        return failure(
          502,
          'BAD_GATEWAY',
          creates === 1 ? 'TENCENT_DOCS_UNAVAILABLE' : 'TENCENT_DOCS_CREATE_INDETERMINATE',
        );
      }
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.setQuery('项目'));
    await act(async () => model.vm.searchTitle());
    expect(model.vm.search).toBeNull();
    expect(model.vm.error).toContain('暂时无法完成');
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    await act(async () => model.vm.create());
    expect(model.vm.error).toContain('稍后重试');
    expect(model.vm.publication).toBeUndefined();
    await act(async () => model.vm.editDraft('markdown', '- 已修订'));
    expect(model.vm.source?.draft?.markdown).toBe('- 已修订');
    await act(async () => model.vm.create());
    expect(model.vm.publication).toMatchObject({ kind: 'indeterminate' });
    await act(async () => model.vm.create());
    expect(creates).toBe(2);
    await act(async () => model.vm.confirmNotCreated(meeting.id));
    expect(creates).toBe(2);
    expect(model.vm.publication).toBeUndefined();
    expect(model.vm.source?.draft?.markdown).toBe('- 已修订');
    await act(async () => model.vm.create());
    expect(creates).toBe(3);
    expect(model.vm.publication).toMatchObject({ kind: 'created', url: receiptUrl });
  });

  it('clears source and draft after a stale-revision conflict', async () => {
    let revision = connected.revision;
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor({ ...connected, revision });
      if (call.path === createPath)
        return failure(409, 'STATE_CONFLICT', 'TENCENT_DOCS_CONNECTION_CHANGED');
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    revision = 'space-revision-b';
    await act(async () => model.vm.create());
    expect(model.vm.connection?.revision).toBe(revision);
    expect(model.vm.source).toBeNull();
    expect(model.vm.error).toContain('连接已更改');
    expect(model.calls.filter(({ path }) => path === createPath)).toHaveLength(1);
  });

  it('keeps the draft editable after a non-binding conflict without reloading the connection', async () => {
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === createPath) return failure(409, 'STATE_CONFLICT');
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    await act(async () => model.vm.create());
    expect(model.vm.error).toContain('创建纪要失败');
    expect(model.vm.publication).toBeUndefined();
    expect(model.calls.filter(({ path }) => path === endpoint)).toHaveLength(1);
    await act(async () => model.vm.editDraft('title', '保留草稿'));
    expect(model.vm.source?.draft?.title).toBe('保留草稿');
  });

  it('unlocks editing and submission after a plain HTTP 413', async () => {
    let creates = 0;
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === createPath)
        return ++creates === 1
          ? new Response('Payload Too Large', { status: 413 })
          : ok({ url: receiptUrl });
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    await act(async () => model.vm.create());
    expect(model.vm.error).toContain('提交内容过大');
    expect(model.vm.publication).toBeUndefined();
    expect(model.vm.receipts?.size).toBe(0);
    await act(async () => model.vm.editDraft('markdown', '- 精简'));
    await act(async () => model.vm.create());
    expect(model.calls.filter(({ path }) => path === createPath)[1]?.body).toMatchObject({
      markdown: '- 精简',
    });
    expect(model.vm.publication).toMatchObject({ kind: 'created', url: receiptUrl });
  });

  it('recovers an in-flight publication on return and shows its real receipt without selecting a source', async () => {
    const response = Promise.withResolvers<Response>();
    const model = await mount((call, signal) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === createPath) {
        expect(signal).toBeUndefined();
        return response.promise;
      }
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    await act(async () => model.vm.editDraft('title', '自定义纪要标题'));
    await act(async () => model.vm.create());
    await model.remount();
    expect(model.vm.source).toBeNull();
    expect(model.vm.receipts?.get(meeting.id)).toEqual({
      kind: 'pending',
      title: '自定义纪要标题',
    });
    await act(async () => model.vm.confirmNotCreated(meeting.id));
    expect(model.vm.receipts?.get(meeting.id)).toEqual({
      kind: 'pending',
      title: '自定义纪要标题',
    });
    expect(model.calls.filter(({ path }) => path === createPath)).toHaveLength(1);
    await act(async () => response.resolve(ok({ url: receiptUrl })));
    expect(model.vm.receipts?.get(meeting.id)).toEqual({
      kind: 'created',
      title: '自定义纪要标题',
      url: receiptUrl,
    });
    await model.remount();
    expect(model.vm.receipts?.get(meeting.id)).toMatchObject({ kind: 'created', url: receiptUrl });
    await act(async () => model.vm.select(meeting));
    await act(async () => {
      model.vm.generate();
      model.vm.create();
    });
    expect(model.calls.filter(({ path }) => path === summaryPath)).toHaveLength(1);
    expect(model.calls.filter(({ path }) => path === createPath)).toHaveLength(1);
  });

  it('recovers the submitted title after reloading the page and isolates it by connected revision', async () => {
    let connection: { connected: boolean; revision: string | null; space?: typeof space } =
      connected;
    const response = Promise.withResolvers<Response>();
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connection);
      if (call.path === createPath) return response.promise;
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    await act(async () => model.vm.editDraft('title', '待确认的自定义标题'));
    await act(async () => model.vm.create());
    await model.remount(true);
    expect(model.vm.source).toBeNull();
    expect(model.vm.receipts?.get(meeting.id)).toEqual({
      kind: 'indeterminate',
      title: '待确认的自定义标题',
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => {
      model.vm.generate();
      model.vm.create();
    });
    expect(model.vm.source?.draft).toBeNull();
    expect(model.calls.filter(({ path }) => path === createPath)).toHaveLength(1);
    connection = { connected: false, revision: 'disconnected-revision' };
    await model.remount();
    expect(model.vm.receipts?.size).toBe(0);
    connection = { ...connected, revision: 'different-connected-revision' };
    await model.remount();
    expect(model.vm.receipts?.size).toBe(0);
    await act(async () => response.resolve(ok({ url: receiptUrl })));
    expect(model.vm.receipts?.size).toBe(0);
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    expect(model.vm.source?.draft).not.toBeNull();
  });

  it.each([false, true])(
    'clears the draft and receipt view on unsigned session (HTTP 401: %s)',
    async (unauthorized) => {
      let signedOut = false;
      const noSession = () => failure(401, 'UNAUTHENTICATED');
      const model = await mount(
        (call) => {
          if (call.path === endpoint) return signedOut ? noSession() : statusFor(connected);
          if (call.path === createPath) return ok({ url: receiptUrl });
          return draftRead(call) ?? Response.error();
        },
        () => (signedOut ? (unauthorized ? noSession() : signedIn(id, null)) : signedIn()),
      );
      await act(async () => model.vm.select(meeting));
      await act(async () => model.vm.generate());
      expect(model.vm.source?.draft).not.toBeNull();
      signedOut = true;
      await act(async () => model.vm.create());
      expect(model.vm.error).toBe('请先登录 Along。');
      expect(model.vm.connection).toBeNull();
      expect(model.vm.source).toBeNull();
      expect(model.vm.receipts?.size).toBe(0);
      signedOut = false;
      await act(async () => model.vm.loadStatus());
      await act(async () => model.vm.create());
      expect(model.calls.filter(({ path }) => path === createPath)).toHaveLength(0);
      await act(async () => model.vm.select(meeting));
      await act(async () => model.vm.generate());
      await act(async () => model.vm.create());
      expect(model.vm.publication).toMatchObject({ kind: 'created', url: receiptUrl });
    },
  );

  it('fails closed and keeps the draft when the browser cannot persist the guard', async () => {
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    Object.defineProperty(browser!, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('Storage blocked');
      },
    });
    await act(async () => model.vm.create());
    expect(model.vm.error).toContain('会话存储');
    expect(model.vm.publication).toBeUndefined();
    expect(model.calls.filter(({ path }) => path === createPath)).toHaveLength(0);
    await act(async () => model.vm.editDraft('title', '仍可修改'));
    expect(model.vm.source?.draft?.title).toBe('仍可修改');
  });

  it.each([
    'https://docs.qq.com.evil.test/doc/p/abc',
    'https://user:pass@docs.qq.com/doc/p/abc',
    'blob:https://docs.qq.com/abc',
    'http://docs.qq.com/doc/p/abc',
  ])('treats an unsafe create receipt as indeterminate: %s', async (url) => {
    const model = await mount((call) => {
      if (call.path === endpoint) return statusFor(connected);
      if (call.path === createPath) return ok({ url });
      return draftRead(call) ?? Response.error();
    });
    await act(async () => model.vm.select(meeting));
    await act(async () => model.vm.generate());
    await act(async () => model.vm.create());
    expect(model.vm.publication).toMatchObject({ kind: 'indeterminate' });
  });
});
