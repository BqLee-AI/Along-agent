import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import test from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { InteractiveBrowser, viewport } from '../interactive.mjs';
import { fetchInteractive, interactiveAuthority } from '../interactive-egress.mjs';
import { readProcessUsage } from '../render.mjs';

const source = 'https://site.example';
const cdn = 'https://cdn.example';
const outside = 'https://other.example';
const csvText = 'order,total\r\n184,9\r\n';
const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRhwAAAAASUVORK5CYII=',
  'base64',
);
const code = (status, message) => (error) => error.status === status && error.message === message;
const isLinux = process.platform === 'linux';

// Cross-platform Playwright mock fixture
class MockPage extends EventEmitter {
  constructor(handlers = {}) {
    super();
    this.handlers = handlers;
    this.currentUrl = 'about:blank';
    this.history = [];
    this.historyIndex = -1;
    this.calls = [];
    this.closed = false;
    this.marker = 'page';
    this.elements = [{ role: 'button', name: 'Action' }];
    this.mouse = {
      move: async (x, y) => this.calls.push({ op: 'mouse.move', x, y }),
      click: async (x, y) => this.calls.push({ op: 'mouse.click', x, y }),
      wheel: async (deltaX, deltaY) => this.calls.push({ op: 'mouse.wheel', deltaX, deltaY }),
    };
    this.keyboard = {
      press: async (key) => this.calls.push({ op: 'keyboard.press', key }),
      insertText: async (text) => this.calls.push({ op: 'keyboard.insertText', text }),
    };
    this._main = {
      page: () => this,
      url: () => this.currentUrl,
      evaluate: (fn, arg) => this.evaluate(fn, arg),
      locator: (sel) => this.locator(sel),
    };
  }
  url() {
    return this.currentUrl;
  }
  mainFrame() {
    return this._main;
  }
  frames() {
    return [this._main];
  }
  async bringToFront() {
    this.calls.push({ op: 'bringToFront' });
  }
  async reload() {
    this.calls.push({ op: 'reload' });
  }
  async goto(url) {
    this.calls.push({ op: 'goto', url });
    this.currentUrl = url;
    this.history = [...this.history.slice(0, this.historyIndex + 1), url];
    this.historyIndex = this.history.length - 1;
    this.emit('domcontentloaded');
    this.emit('framenavigated', this._main);
    return { status: () => 200 };
  }
  async goBack() {
    if (this.historyIndex <= 0) return null;
    this.currentUrl = this.history[--this.historyIndex];
    this.emit('domcontentloaded');
    return { status: () => 200 };
  }
  async goForward() {
    if (this.historyIndex >= this.history.length - 1) return null;
    this.currentUrl = this.history[++this.historyIndex];
    this.emit('domcontentloaded');
    return { status: () => 200 };
  }
  async evaluate(fn, arg) {
    if (fn?.name === 'scanFrameDom') {
      return {
        title: this.marker,
        text: this.marker,
        textTotal: this.marker.length,
        elements: this.elements.map((el, i) => ({ ...el, attrValue: `${arg.version}:${i + 1}` })),
        omittedElements: 0,
        privateView: false,
      };
    }
    if (fn?.name === 'extractFrameDom') {
      const map = {
        tables: { tables: [{ headers: ['A'], rows: [['1']] }] },
        links: { links: [{ text: 'Home', href: `${source}/` }] },
        lists: { lists: [['one', 'two']] },
      };
      return {
        extract_kind: arg.kind,
        title: this.marker,
        ...map[arg.kind],
        truncated: false,
        total: 1,
      };
    }
    return true;
  }
  locator(selector) {
    return {
      click: async () => (
        this.calls.push({ op: 'locator.click', selector }),
        await this.handlers.click?.(selector, this)
      ),
      hover: async () => this.calls.push({ op: 'locator.hover', selector }),
      fill: async (value) => this.calls.push({ op: 'locator.fill', selector, value }),
      selectOption: async (value) =>
        this.calls.push({ op: 'locator.selectOption', selector, value }),
      press: async (key) => this.calls.push({ op: 'locator.press', selector, key }),
      evaluate: async () => true,
      scrollIntoViewIfNeeded: async () => {},
      boundingBox: async () => ({ x: 100, y: 200, width: 40, height: 20 }),
      isVisible: async () => false,
      count: async () => 1,
    };
  }
  async screenshot() {
    return png1x1;
  }
  async close() {
    if (!this.closed) {
      this.closed = true;
      this.emit('close');
    }
  }
}

class MockBrowser extends EventEmitter {
  constructor(handlers = {}) {
    super();
    this.handlers = handlers;
    this.contexts = [];
    this.closed = false;
  }
  async newContext() {
    const ctx = Object.assign(new EventEmitter(), {
      pages: [],
      routes: [],
      route: async (_p, fn) => ctx.routes.push(fn),
      cookies: async () => [],
      newPage: async () => {
        const page = new MockPage(this.handlers);
        ctx.pages.push(page);
        ctx.emit('page', page);
        return page;
      },
      dispatchRoute: async ({
        url,
        method = 'GET',
        resourceType = 'fetch',
        headers = {},
        body,
        page,
      }) => {
        const target = page ?? ctx.pages[0];
        const out = { aborted: false, fulfilled: null };
        await ctx.routes[0]?.({
          request: () => ({
            url: () => url,
            method: () => method,
            resourceType: () => resourceType,
            headers: () => headers,
            postDataBuffer: () => (body !== undefined ? Buffer.from(body) : null),
            frame: () => target?.mainFrame() ?? null,
          }),
          abort: async (r) => (out.aborted = r ?? true),
          fulfill: async (r) => (out.fulfilled = r),
        });
        return out;
      },
      close: async () => {
        for (const p of ctx.pages) await p.close();
      },
    });
    this.contexts.push(ctx);
    return ctx;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const c of this.contexts) await c.close();
    this.emit('disconnected');
  }
}

function mockFixture(t, options = {}) {
  const browsers = [];
  const live = new Map();
  const controls = [];
  const browser = new InteractiveBrowser(
    async (input, signal) => {
      controls.push(input);
      if (input.control === 'open') {
        const generation = randomUUID();
        live.set(input.sessionId, generation);
        await options.onOpen?.(input.sessionId);
        return { generation };
      }
      if (input.control === 'retire')
        return (live.delete(input.sessionId), { retired: input.sessionId });
      if (input.control === 'qualify') return { qualified: true };
      return options.onExchange
        ? options.onExchange(input, signal)
        : { status: 200, headers: [], body: '' };
    },
    {
      launch: async (signal, onSpawn) => {
        const mock = new MockBrowser(options.handlers);
        browsers.push(mock);
        onSpawn?.(mock);
        await options.onLaunch?.(mock, signal);
        return mock;
      },
      ...options.config,
    },
  );
  t.after(() => browser.close());
  const client = (marker, ownerId) => {
    const id = randomUUID();
    const url = `${source}/${marker}`;
    const call = (input, signal = AbortSignal.timeout(4_000), owner = ownerId) =>
      browser.handle({ sessionId: id, ...input }, signal, owner);
    return {
      id,
      url,
      call,
      start: (s) => call({ op: 'start', url }, s),
      act: (action) => call({ op: 'act', action }),
    };
  };
  return { browser, browsers, live, controls, client };
}

test('viewport, owner auth, crash isolation, admission caps, lease expiry, and retirement fencing', async (t) => {
  assert.deepEqual(viewport, { width: 1280, height: 800 });
  const { client, browsers, live } = mockFixture(t, { config: { maxSessions: '2' } });
  const a = client('alpha', 'owner-a');
  const b = client('beta', 'owner-b');
  await a.start();
  await b.start();
  await assert.rejects(client('overflow').start(), code(503, 'busy'));
  browsers[0].contexts[0].pages[0].marker = 'alpha';
  browsers[1].contexts[0].pages[0].marker = 'beta';
  const obsA = (await a.act({ type: 'observe' })).result;
  assert.equal(obsA.text, 'alpha');
  assert.equal((await b.act({ type: 'observe' })).result.text, 'beta');
  await assert.rejects(
    b.act({ type: 'click', ref: obsA.elements[0].ref }),
    code(409, 'stale_element'),
  );
  await assert.rejects(a.call({ op: 'retire' }, undefined, 'owner-b'), code(401, 'unauthorized'));
  browsers[0].contexts[0].pages[0].emit('crash');
  await a.call({ op: 'close' });
  assert.equal(browsers[0].closed, true);
  assert.equal(browsers[1].closed, false);
  await assert.rejects(a.start(), code(409, 'browser_already_started'));
  await b.call({ op: 'retire' });
  assert.equal(live.size, 0);

  // Retirement fences pending open + maxSessions clamps to 16 + lease expires + qualify probe
  const opened = Promise.withResolvers();
  const rel = Promise.withResolvers();
  const f2 = mockFixture(t, { onOpen: async () => (opened.resolve(), await rel.promise) });
  const c1 = f2.client('fence');
  const sf = assert.rejects(c1.start(), code(410, 'browser_session_lost'));
  await opened.promise;
  const ret = c1.call({ op: 'retire' });
  rel.resolve();
  assert.deepEqual((await ret).result, { retired: c1.id });
  await sf;
  assert.deepEqual(
    f2.controls.map((c) => c.control),
    ['open', 'retire'],
  );

  const f3 = mockFixture(t, { config: { maxSessions: '100', leaseMs: 400 } });
  assert.deepEqual(await f3.browser.handle({ op: 'qualify' }, AbortSignal.timeout(2000)), {
    qualified: true,
  });
  const batch = Array.from({ length: 16 }, (_, i) => f3.client(`s-${i}`));
  await Promise.all(batch.map((c) => c.start()));
  await assert.rejects(f3.client('s-17').start(), code(503, 'busy'));
  await new Promise((r) => setTimeout(r, 500));
  await assert.rejects(batch[0].act({ type: 'tabs' }), code(410, 'browser_session_lost'));
});

test('resource monitor retires trees over process/memory limits', async (t) => {
  let ready = false;
  const first = Promise.withResolvers();
  const { browsers, client, live } = mockFixture(t, {
    config: {
      maxSessions: 3,
      sampleUsage(leaders) {
        if (!ready) return new Map([...leaders].map((pid) => [pid, { count: 1, memoryKiB: 100 }]));
        first.resolve();
        return new Map([
          [101, { count: 33, memoryKiB: 100 }],
          [102, { count: 1, memoryKiB: 512 * 1024 + 1 }],
          [103, { count: 32, memoryKiB: 512 * 1024 }],
        ]);
      },
    },
    onLaunch(mock) {
      mock.pid = 100 + browsers.length;
    },
  });
  const [a, b, c] = ['a', 'b', 'c'].map((n) => client(n));
  await Promise.all([a.start(), b.start(), c.start()]);
  ready = true;
  await Promise.race([
    first.promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000)),
  ]);
  await new Promise((r) => setImmediate(r));
  await assert.rejects(a.act({ type: 'tabs' }), code(410, 'browser_session_lost'));
  await assert.rejects(b.act({ type: 'tabs' }), code(410, 'browser_session_lost'));
  assert.ok(!live.has(a.id) && !live.has(b.id) && live.has(c.id));
});

test(
  'Linux /proc readProcessUsage separates detached sessions',
  { skip: !isLinux, timeout: 5_000 },
  async (t) => {
    const run = async (file, args) => {
      const child = spawn(file, args, { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const exited = new Promise((r) => child.once('close', r));
      t.after(async () => {
        if (child.pid)
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {}
        await exited;
      });
      await once(child.stdout, 'data');
      return child.pid;
    };
    const a = await run('/bin/sh', [
      '-c',
      'sleep 30 & c=$!; trap \'wait "$c"; exit\' TERM; echo ok; wait "$c"',
    ]);
    const b = await run(process.execPath, ['-e', 'console.log("ok"); setTimeout(() => {}, 30000)']);
    const usage = await readProcessUsage([a, b]);
    assert.equal(usage.get(a).count, 2);
    assert.equal(usage.get(b).count, 1);
    assert.ok(usage.get(b).memoryKiB > 0);
  },
);

test('outbound queue (12+24), 64 MiB cap, telemetry suppression, CORS preflight, and blocked resource batch grants', async (t) => {
  const pending = [];
  const { browser, browsers, client, controls } = mockFixture(t, {
    onExchange(input, signal) {
      if (input.url.includes('/big-'))
        return {
          status: 200,
          headers: [],
          body: Buffer.alloc(10 * 1024 * 1024).toString('base64'),
        };
      if (input.url.includes('/q-')) {
        const d = Promise.withResolvers();
        signal.addEventListener('abort', () => d.reject(signal.reason), { once: true });
        pending.push(() =>
          d.resolve({ status: 200, headers: [], body: Buffer.from('ok').toString('base64') }),
        );
        return d.promise;
      }
      return { status: 200, headers: [], body: '' };
    },
  });
  const c = client('net');
  await c.start();
  const ctx = browsers[0].contexts[0];
  const session = browser.sessions.get(c.id);
  const dispatches = Array.from({ length: 37 }, (_, i) =>
    ctx.dispatchRoute({ url: `${source}/q-${i}.js`, resourceType: 'script' }),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(session.outbound, 12);
  assert.equal(session.outboundQueue.length, 24);
  for (let i = 0; i < 36; i++) {
    pending[i]();
    await new Promise((r) => setImmediate(r));
  }
  const outcomes = await Promise.all(dispatches);
  assert.equal(outcomes.filter((o) => o.fulfilled).length, 36);
  assert.equal(outcomes.filter((o) => o.aborted).length, 1);

  session.operation = { tab: session.active, releasing: false, acceptsDownload: true };
  try {
    assert.ok(
      (
        await ctx.dispatchRoute({
          url: `${source}/ping`,
          method: 'POST',
          resourceType: 'ping',
          body: 'x',
        })
      ).aborted,
    );
    assert.ok(
      (
        await ctx.dispatchRoute({
          url: 'https://www.google-analytics.com/g/collect',
          method: 'POST',
          resourceType: 'fetch',
          body: 'x',
        })
      ).aborted,
    );
    assert.equal(session.pending, undefined);
    assert.ok(
      (
        await ctx.dispatchRoute({
          url: `${source}/api/del`,
          method: 'OPTIONS',
          resourceType: 'preflight',
          headers: { origin: source, 'access-control-request-method': 'DELETE' },
        })
      ).fulfilled,
    );
    assert.ok(controls.some((x) => x.method === 'OPTIONS' && x.url === `${source}/api/del`));
    assert.ok(
      (
        await ctx.dispatchRoute({
          url: `${outside}/api/item`,
          method: 'OPTIONS',
          resourceType: 'preflight',
          headers: { origin: source, 'access-control-request-method': 'POST' },
        })
      ).aborted,
    );
    await ctx.dispatchRoute({
      url: `${source}/api/collect`,
      method: 'POST',
      resourceType: 'fetch',
      headers: { 'content-type': 'application/json' },
      body: '{"id":42}',
    });
    assert.equal(session.pending?.preview.url, `${source}/api/collect`);
    await session.dropPending();
  } finally {
    session.operation = undefined;
  }

  for (const r of [
    { url: `${cdn}/app.js`, resourceType: 'script' },
    { url: `${cdn}/app.js`, resourceType: 'script' },
    { url: `${cdn}/app.css?v=1`, resourceType: 'stylesheet' },
    { url: `${cdn}/leak.js?token=secret`, resourceType: 'script' },
    { url: `${outside}/frame`, resourceType: 'document' },
  ])
    await ctx.dispatchRoute(r);
  const before = await c.call({ op: 'state' });
  assert.equal(before.blockedOrigin, outside);
  assert.deepEqual(before.blockedResources, [
    { origin: cdn, url: `${cdn}/app.js`, type: 'Script' },
    { origin: cdn, url: `${cdn}/app.css?v=1`, type: 'Stylesheet' },
  ]);
  await assert.rejects(
    c.call({
      op: 'grant',
      scope: 'resources',
      resources: [
        { origin: cdn, url: `${cdn}/app.js` },
        { origin: cdn, url: `${outside}/x.js` },
      ],
    }),
    code(400, 'invalid_request'),
  );
  const after = await c.call({
    op: 'grant',
    scope: 'resources',
    resources: before.blockedResources.map(({ origin, url }) => ({ origin, url })),
  });
  assert.equal(after.blockedResources, undefined);
  assert.ok((await ctx.dispatchRoute({ url: `${cdn}/app.js`, resourceType: 'script' })).fulfilled);
  assert.ok((await ctx.dispatchRoute({ url: `${cdn}/app.js`, resourceType: 'fetch' })).aborted);

  for (let i = 0; i < 7; i++)
    assert.ok(
      (await ctx.dispatchRoute({ url: `${source}/big-${i}.png`, resourceType: 'image' })).fulfilled,
    );
  assert.ok(
    (await ctx.dispatchRoute({ url: `${source}/big-7.png`, resourceType: 'image' })).aborted,
  );
});

test('actions: hover, back/forward, GET reload, 4-way scroll, press, dialog, extract, wait_for, batch, and takeover', async (t) => {
  const { browsers, client } = mockFixture(t, {
    handlers: {
      click: async (_s, page) => {
        if (page.navOnClick) await page.goto(`${source}/after`);
      },
    },
  });
  const c = client('actions');
  await c.start();
  const page = browsers[0].contexts[0].pages[0];
  await c.act({ type: 'navigate', url: `${source}/p2` });
  await c.act({ type: 'back' });
  await c.act({ type: 'forward' });
  await c.act({ type: 'reload' });
  assert.ok(!page.calls.some((x) => x.op === 'reload'));
  await c.act({ type: 'scroll', direction: 'right' });
  await c.act({ type: 'scroll', direction: 'left' });
  assert.ok(page.calls.some((x) => x.op === 'mouse.wheel' && x.deltaX > 0));
  assert.ok(page.calls.some((x) => x.op === 'mouse.wheel' && x.deltaX < 0));
  for (const key of ['Enter', 'Backspace', 'Control+a', 'Meta+a', 'Shift+Tab'])
    assert.equal((await c.act({ type: 'press', key })).result.kind, 'action');
  for (const bad of ['Control+c', 'Control+v', 'F12'])
    await assert.rejects(c.act({ type: 'press', key: bad }), code(400, 'invalid_request'));
  await c.act({ type: 'hover', ref: (await c.act({ type: 'observe' })).result.elements[0].ref });
  assert.ok(page.calls.some((x) => x.op === 'locator.hover'));

  let accepted;
  page.emit('dialog', {
    type: () => 'confirm',
    message: () => 'Proceed?',
    accept: async (p) => (accepted = p),
    dismiss: async () => {},
  });
  assert.deepEqual((await c.act({ type: 'observe' })).result.dialog, {
    type: 'confirm',
    message: 'Proceed?',
  });
  await c.act({ type: 'dialog', accept: true, prompt_text: 'yes' });
  assert.equal(accepted, 'yes');
  assert.equal((await c.act({ type: 'extract', kind: 'tables' })).result.tables.length, 1);
  assert.equal((await c.act({ type: 'extract', kind: 'links' })).result.links.length, 1);
  assert.equal((await c.act({ type: 'extract', kind: 'lists' })).result.lists.length, 1);
  assert.equal(
    (await c.act({ type: 'wait_for', text: 'ok', timeout_ms: 200 })).result.matched,
    true,
  );

  page.elements = [
    { role: 'textbox', name: 'Q' },
    { role: 'button', name: 'Go' },
    { role: 'button', name: 'Next' },
  ];
  const [r1, r2, r3] = (await c.act({ type: 'observe' })).result.elements.map((e) => e.ref);
  page.navOnClick = true;
  const batchRes = await c.act({
    type: 'batch',
    actions: [
      { type: 'fill', ref: r1, value: 'hi' },
      { type: 'click', ref: r2 },
      { type: 'click', ref: r3 },
    ],
  });
  assert.equal(batchRes.result.completed, 2);
  assert.equal(batchRes.result.stopped_reason, 'navigation');

  const wait = c.act({ type: 'wait_for_user' });
  const took = await c.call({ op: 'takeover' });
  assert.equal(took.state, 'human');
  await assert.rejects(c.act({ type: 'observe' }), code(409, 'human_control_active'));
  await assert.rejects(
    c.call({
      op: 'human',
      generation: took.generation + 1,
      origin: source,
      input: { type: 'key', key: 'Enter' },
    }),
    code(409, 'stale_human_generation'),
  );
  await c.call({
    op: 'human',
    generation: took.generation,
    origin: source,
    input: { type: 'text', text: 'secret' },
  });
  assert.equal((await c.call({ op: 'return', generation: took.generation })).state, 'model');
  assert.equal((await wait).state, 'model');
  await assert.rejects(c.act({ type: 'observe' }), code(409, 'private_view_active'));
});

// Real Chromium sandbox integration tests (Linux container CI)
function chromiumFixture(t, serve) {
  const requests = [];
  const browser = new InteractiveBrowser(
    interactiveAuthority((input, signal) =>
      fetchInteractive(input, signal, {
        resolve: async () => ['1.1.1.1'],
        open: async (url, pin, _signal, request) => {
          requests.push({ url: url.href, ...request });
          assert.deepEqual(pin, { address: '1.1.1.1', family: 4 });
          const {
            status = 200,
            type = 'text/html; charset=utf-8',
            headers = {},
            body = '',
          } = serve(url, request);
          const all = { 'content-type': type, ...headers };
          return Object.assign(Readable.from([Buffer.from(body)]), {
            statusCode: status,
            headers: all,
            rawHeaders: Object.entries(all).flat(),
          });
        },
      }),
    ),
  );
  t.after(() => browser.close());
  const sessionId = randomUUID();
  const call = (input, signal = AbortSignal.timeout(15_000)) =>
    browser.handle(
      {
        sessionId,
        ...(input.op === 'release' ? { dispatchDeadline: Date.now() + 2_000 } : {}),
        ...input,
      },
      signal,
    );
  const act = (type, args) => call({ op: 'act', action: { type, ...args } });
  const ref = async (name) => {
    const el = (await act('observe')).result.elements.find((i) => i.name === name);
    assert.ok(el, `Expected ${name}`);
    return el.ref;
  };
  return { requests, call, act, ref };
}

test(
  'real Chromium: dynamic SPA controls, held POST/GET release, 303 download, and redacted screenshot',
  { skip: !isLinux, timeout: 35_000 },
  async (t) => {
    assert.deepEqual(
      Object.values(networkInterfaces())
        .flat()
        .filter((a) => !a.internal),
      [],
    );
    const { requests, call, act, ref } = chromiumFixture(t, (url) => {
      if (url.pathname === '/order-number') return { type: 'text/plain', body: '184' };
      if (url.pathname === '/submit') return { status: 303, headers: { location: '/download' } };
      if (url.pathname === '/download')
        return {
          type: 'text/csv',
          headers: { 'content-disposition': 'attachment; filename="orders.csv"' },
          body: csvText,
        };
      if (url.pathname === '/operation') return { body: '<p>done</p>' };
      return {
        body: `<!doctype html><title>Order desk</title><main><button id="show">Show order</button><section id="panel"></section></main>
        <a href="/operation?action=deleteOrder&id=42">Continue</a>
        <script>document.querySelector('#show').onclick = async () => {
          const n = await fetch('/order-number').then(r => r.text());
          document.querySelector('#panel').innerHTML = '<form method="post" action="/submit">' +
            '<label>Delivery <select name="delivery"><option disabled selected>Choose</option><option value="late">Next shift</option><option value="immediate">Current shift</option></select></label>' +
            '<label>Note <input name="note"></label><button>Send order ' + n + '</button></form>';
        };</script>`,
      };
    });
    assert.equal((await call({ op: 'start', url: source })).origin, source);
    const show = await ref('Show order');
    await act('click', { ref: show });
    await assert.rejects(act('click', { ref: show }), code(409, 'stale_element'));
    const { result: snap } = await act('observe', { screenshot: true });
    assert.ok(
      snap.screenshot && snap.screenshot_redacted === true,
      `unexpected snapshot: ${JSON.stringify({ hasShot: Boolean(snap.screenshot), redacted: snap.screenshot_redacted, elements: snap.elements.length })}`,
    );
    const delivery = snap.elements.find(
      ({ role, name }) => role === 'combobox' && name.startsWith('Delivery'),
    );
    assert.deepEqual(delivery?.options, ['Next shift', 'Current shift']);
    await act('select', { ref: delivery.ref, value: delivery.options[1] });
    await act('fill', { ref: await ref('Note'), value: 'synthetic evidence' });
    const { pending } = await act('click', { ref: await ref('Send order 184') });
    assert.equal(pending.method, 'POST');
    assert.deepEqual(JSON.parse(pending.body), [
      ['delivery', 'immediate'],
      ['note', 'synthetic evidence'],
    ]);
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
    await assert.rejects(
      call({ op: 'release', requestId: pending.requestId, digest: '0'.repeat(64) }),
      code(409, 'request_not_pending'),
    );
    const { artifact, result } = await call({
      op: 'release',
      requestId: pending.requestId,
      digest: pending.digest,
    });
    assert.deepEqual(result, { kind: 'released', status: 303 });
    assert.deepEqual(artifact, {
      name: 'orders.csv',
      bytesBase64: Buffer.from(csvText).toString('base64'),
    });
    const { pending: getCmd } = await act('click', { ref: await ref('Continue') });
    assert.equal(getCmd.method, 'GET');
    await call({ op: 'release', requestId: getCmd.requestId, digest: getCmd.digest });
    assert.equal(requests.filter(({ url }) => url === getCmd.url).length, 1);
  },
);

test(
  'real Chromium: popups, redirects, iframes, gzip/br/deflate decoding, and batch resource grants',
  { skip: !isLinux, timeout: 35_000 },
  async (t) => {
    const { requests, call, act, ref } = chromiumFixture(t, (url) => {
      if (url.origin === cdn && url.pathname === '/bundle.js') {
        const js = brotliCompressSync(
          Buffer.from('document.querySelector("#status").textContent = "CDN script ok";'),
        );
        return {
          type: 'application/javascript; charset=utf-8',
          headers: { 'content-encoding': 'br', 'content-length': String(js.length) },
          body: js,
        };
      }
      if (url.origin === cdn && url.pathname === '/theme.css') {
        const css = deflateSync(Buffer.from('body { color: #111; }'));
        return {
          type: 'text/css; charset=utf-8',
          headers: { 'content-encoding': 'deflate', 'content-length': String(css.length) },
          body: css,
        };
      }
      if (url.origin === outside)
        return { body: '<!doctype html><title>External</title><p>Ok</p>' };
      if (url.pathname === '/jump')
        return { status: 302, headers: { location: `${outside}/destination` } };
      if (url.pathname === '/bundle')
        return { body: '<!doctype html><title>Bundle</title><h1>Bundle</h1>' };
      const html = gzipSync(
        Buffer.from(`<!doctype html><title>Assets</title><link rel="stylesheet" href="${cdn}/theme.css">
      <p id="status">CDN blocked</p><script src="${cdn}/bundle.js"></script><a target="_blank" href="/bundle?plan=Blue">Open bundle</a>
      <a href="/jump">Redirect</a><iframe src="${outside}/iframe"></iframe><script>navigator.sendBeacon('/ping-beacon','1');</script>`),
      );
      return {
        type: 'text/html; charset=utf-8',
        headers: { 'content-encoding': 'gzip', 'content-length': String(html.length) },
        body: html,
      };
    });
    const started = await call({ op: 'start', url: source });
    assert.equal(started.blockedOrigin, outside);
    await call({
      op: 'grant',
      scope: 'resources',
      resources: started.blockedResources.map(({ origin, url }) => ({ origin, url })),
    });
    await act('navigate', { url: `${source}/reloaded` });
    assert.match((await act('observe')).result.text, /CDN script ok/);
    assert.equal((await act('navigate', { url: `${cdn}/bundle.js` })).blockedOrigin, cdn);
    const orig = (await act('tabs')).result.tabs[0].tab;
    await act('click', { ref: await ref('Open bundle') });
    const opened = (await act('tabs')).result.tabs.find(({ tab }) => tab !== orig);
    assert.equal(opened?.url, `${source}/bundle`);
    await act('close_tab', { tab: opened.tab });
    assert.equal((await act('click', { ref: await ref('Redirect') })).blockedOrigin, outside);
    assert.ok(!requests.some(({ url }) => url.startsWith(outside) || url.includes('/ping-')));
    await call({ op: 'grant', origin: outside, scope: 'site' });
    await act('navigate', { url: `${outside}/destination` });
    assert.equal((await act('observe')).result.title, 'External');
  },
);

test(
  'real Chromium: human takeover isolates credentials, preserves cookies, and redacts private views',
  { skip: !isLinux, timeout: 35_000 },
  async (t) => {
    const privateText = 'synthetic-opaque-password';
    const { requests, call, act } = chromiumFixture(t, (url) => {
      if (url.pathname === '/login-submit')
        return {
          status: 200,
          body: '<!doctype html><title>Account ready</title><p>Ready</p>',
          headers: { 'set-cookie': 'member=synthetic; Path=/; HttpOnly; Secure' },
        };
      if (url.pathname === '/member')
        return { body: '<!doctype html><title>Member</title><p>Member</p>' };
      if (url.pathname === '/editable')
        return {
          body: `<!doctype html><title>Entry</title><div id="e" contenteditable role="textbox" style="position:absolute;left:20px;top:50px;width:300px;height:30px"><span id="s">stored-editable-text</span></div>
          <button aria-labelledby="s">Visible action</button><script>e.oninput = () => history.replaceState({}, '', '/private/' + encodeURIComponent(e.textContent));</script>`,
        };
      return {
        body: `<!doctype html><title>Sign in</title><form action="/login-submit?state=p" method="post">
        <input aria-label="Password" name="password" type="password" style="position:absolute;left:20px;top:50px;width:200px;height:30px">
        <button style="position:absolute;left:20px;top:100px">Sign in</button></form>`,
      };
    });
    await call({ op: 'start', url: source });
    const wait = act('wait_for_user');
    const took = await call({ op: 'takeover' });
    assert.equal(Buffer.from(took.image, 'base64').subarray(1, 4).toString(), 'PNG');
    const human = (input) =>
      call({ op: 'human', input, generation: took.generation, origin: took.origin });
    await human({ type: 'click', x: 100 / 1279, y: 63 / 799 });
    await human({ type: 'text', text: privateText });
    const { pending } = await human({ type: 'key', key: 'Enter' });
    assert.deepEqual(JSON.parse(pending.body), [['password', privateText]]);
    const released = await call({
      op: 'release',
      requestId: pending.requestId,
      digest: pending.digest,
      human: true,
    });
    assert.ok(released.state === 'human' && !JSON.stringify(released).includes(privateText));
    await call({ op: 'return', generation: took.generation });
    assert.deepEqual(await wait, { state: 'model', origin: source, result: { kind: 'action' } });
    const { result } = await act('observe', { screenshot: true });
    assert.equal(result.title, 'Account ready');
    assert.equal(result.screenshot, undefined);
    await act('navigate', { url: `${source}/member` });
    assert.equal(
      requests.find(({ url }) => url === `${source}/member`)?.headers.cookie,
      'member=synthetic',
    );
    await act('navigate', { url: `${source}/editable` });
    const pre = (await act('observe')).result;
    assert.ok(
      pre.elements.some(({ name }) => name === 'Visible action') &&
        !JSON.stringify(pre).includes('stored-editable-text'),
    );
    const t2 = await call({ op: 'takeover' });
    await call({
      op: 'human',
      generation: t2.generation,
      origin: source,
      input: { type: 'click', x: 150 / 1279, y: 60 / 799 },
    });
    await call({
      op: 'human',
      generation: t2.generation,
      origin: source,
      input: { type: 'text', text: 'priv-marker' },
    });
    await call({ op: 'return', generation: t2.generation });
    await assert.rejects(act('observe'), code(409, 'private_view_active'));
    assert.equal((await act('tabs')).result.tabs[0].url, source);
    await call({ op: 'close' });
    await assert.rejects(call({ op: 'start', url: source }), code(409, 'browser_already_started'));
  },
);
