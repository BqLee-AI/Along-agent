import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInThisContext } from 'node:vm';
import { viewport } from '../browser-dom.mjs';
import { InteractiveBrowser } from '../interactive.mjs';

const origin = 'https://site.example';
const tabId = 'tab-1';
const sourceId = 'source-1';
const frameId = 'frame-1';
const contextId = 'ctx-1';

class BrainMockPipe extends EventEmitter {
  constructor(profile, handlers = {}) {
    super();
    this.profile = profile;
    this.handlers = handlers;
    this.calls = [];
    this.closed = false;
    this.url = `${origin}/`;
    this.loaderId = 'loader-1';
  }

  async send(method, params = {}, sessionId, signal) {
    this.calls.push({ method, params, sessionId });
    signal?.throwIfAborted();
    if (this.closed) throw new Error('closed pipe');
    if (this.handlers[method]) {
      return await this.handlers[method](params, this, sessionId);
    }
    switch (method) {
      case 'Target.createBrowserContext':
        return { browserContextId: contextId };
      case 'Browser.setDownloadBehavior':
        this.directory = params.downloadPath;
        return {};
      case 'Target.createTarget':
        this.emit('event', 'Target.attachedToTarget', {
          sessionId: sourceId,
          targetInfo: { type: 'page', targetId: tabId, browserContextId: contextId },
          waitingForDebugger: true,
        });
        return { targetId: tabId };
      case 'Page.navigate':
        this.url = params.url;
        this.loaderId = `loader-${this.calls.length}`;
        this.emit(
          'event',
          'Page.frameNavigated',
          { frame: { id: frameId, url: this.url, loaderId: this.loaderId } },
          sourceId,
        );
        return {};
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: frameId, url: this.url } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 1 };
      case 'Page.captureScreenshot':
        return {
          data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRhwAAAAASUVORK5CYII=',
        };
      default:
        return {};
    }
  }

  close() {
    if (!this.closing) {
      this.closed = true;
      this.closing = rm(this.profile, { recursive: true, force: true });
      this.emit('disconnect');
    }
    return this.closing;
  }
}

function createFixture(t, handlers = {}) {
  const pipes = [];
  const browser = new InteractiveBrowser(
    async (input) => {
      if (input.control === 'open') return { generation: randomUUID() };
      if (input.control === 'retire') return { retired: input.sessionId };
      if (input.control === 'qualify') return { qualified: true };
      return { body: '', headers: [], status: 200 };
    },
    {
      launch: async (_signal, onSpawn) => {
        const pipe = new BrainMockPipe(
          await mkdtemp(join(tmpdir(), 'along-brain-test-')),
          handlers,
        );
        pipes.push(pipe);
        onSpawn?.(pipe);
        return pipe;
      },
    },
  );
  t.after(() => browser.close());
  const sessionId = randomUUID();
  const call = (input, signal = AbortSignal.timeout(5_000)) =>
    browser.handle({ sessionId, ...input }, signal);
  const act = (action) => call({ op: 'act', action });
  return { browser, pipes, sessionId, call, act };
}

test('viewport is upgraded to 1280x800', () => {
  assert.deepEqual(viewport, { width: 1280, height: 800 });
});

test('hover dispatches mouseMoved to resolved element center', async (t) => {
  const { call, act, pipes } = createFixture(t, {
    'Runtime.evaluate': (params) => {
      if (params.expression.includes('__alongElements')) {
        if (params.expression.includes('"hover"')) return { result: { value: { x: 120, y: 240 } } };
        return {
          result: {
            value: {
              title: 'Menu',
              text: 'Hover me',
              elements: [{ id: 1, role: 'button', name: 'Hover me' }],
              screenshotBlocked: false,
            },
          },
        };
      }
      return { result: { value: true } };
    },
  });
  await call({ op: 'start', url: `${origin}/` });
  const observed = await act({ type: 'observe' });
  const ref = observed.result.elements[0].ref;
  const res = await act({ type: 'hover', ref });
  assert.equal(res.result.kind, 'action');
  const moved = pipes[0].calls.find(
    ({ method, params }) => method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved',
  );
  assert.ok(moved, 'expected mouseMoved CDP event');
  assert.equal(moved.params.x, 120);
  assert.equal(moved.params.y, 240);
});

test('forward, reload (GET navigate without POST replay), and 4-way scroll work', async (t) => {
  const history = [
    { id: 1, url: `${origin}/page1` },
    { id: 2, url: `${origin}/page2` },
  ];
  let currentIndex = 0;
  const { call, act, pipes } = createFixture(t, {
    'Page.getNavigationHistory': () => ({ currentIndex, entries: history }),
    'Page.navigateToHistoryEntry': ({ entryId }, pipe) => {
      currentIndex = history.findIndex((e) => e.id === entryId);
      pipe.url = history[currentIndex].url;
      pipe.loaderId = `loader-hist-${entryId}`;
      pipe.emit(
        'event',
        'Page.frameNavigated',
        { frame: { id: frameId, url: pipe.url, loaderId: pipe.loaderId } },
        sourceId,
      );
      return {};
    },
  });
  await call({ op: 'start', url: `${origin}/page1` });
  await act({ type: 'forward' });
  assert.ok(
    pipes[0].calls.some(
      ({ method, params }) => method === 'Page.navigateToHistoryEntry' && params.entryId === 2,
    ),
  );
  await act({ type: 'reload' });
  assert.ok(
    pipes[0].calls.some(
      ({ method, params }) => method === 'Page.navigate' && params.url === `${origin}/page2`,
    ),
  );
  assert.ok(!pipes[0].calls.some(({ method }) => method === 'Page.reload'));

  await act({ type: 'scroll', direction: 'right' });
  await act({ type: 'scroll', direction: 'left' });
  const wheels = pipes[0].calls.filter(
    ({ method, params }) => method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel',
  );
  assert.ok(wheels.some(({ params }) => params.deltaX > 0));
  assert.ok(wheels.some(({ params }) => params.deltaX < 0));
});

test('press accepts extended safe keys and combos while rejecting clipboard/host shortcuts', async (t) => {
  const { call, act, pipes } = createFixture(t);
  await call({ op: 'start', url: `${origin}/` });
  for (const key of [
    'Backspace',
    'Delete',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'Control+a',
    'Meta+a',
    'Shift+Tab',
  ]) {
    const res = await act({ type: 'press', key });
    assert.equal(res.result.kind, 'action');
  }
  assert.ok(
    pipes[0].calls.some(
      ({ method, params }) =>
        method === 'Input.dispatchKeyEvent' && params.modifiers === 2 && params.code === 'KeyA',
    ),
  );
  for (const forbidden of ['Control+c', 'Control+v', 'Control+w', 'F12']) {
    await assert.rejects(act({ type: 'press', key: forbidden }), (err) => err.status === 400);
  }
});

test('native javascript dialog is captured, exposed on observe, and handled explicitly', async (t) => {
  const { call, act, pipes } = createFixture(t);
  await call({ op: 'start', url: `${origin}/` });
  pipes[0].emit(
    'event',
    'Page.javascriptDialogOpening',
    { type: 'confirm', message: 'Delete item?' },
    sourceId,
  );
  // Must NOT auto-dismiss immediately in model mode
  assert.ok(!pipes[0].calls.some(({ method }) => method === 'Page.handleJavaScriptDialog'));
  const observed = await act({ type: 'observe' });
  assert.deepEqual(observed.result.dialog, { type: 'confirm', message: 'Delete item?' });
  const handled = await act({ type: 'dialog', accept: true, prompt_text: 'yes' });
  assert.equal(handled.result.kind, 'action');
  const dialogCall = pipes[0].calls.find(({ method }) => method === 'Page.handleJavaScriptDialog');
  assert.ok(dialogCall);
  assert.equal(dialogCall.params.accept, true);
  assert.equal(dialogCall.params.promptText, 'yes');
});

test('batch executes up to 4 same-document steps reusing refs and stops immediately on navigation or stale element', async (t) => {
  let fillCalled = 0;
  let clickCalled = 0;
  const { call, act, pipes } = createFixture(t, {
    'Runtime.evaluate': (params) => {
      if (params.expression.includes('"fill"')) {
        fillCalled++;
        return { result: { value: true } };
      }
      if (params.expression.includes('"click"')) {
        clickCalled++;
        return { result: { value: { x: 80, y: 80 } } };
      }
      return {
        result: {
          value: {
            title: 'Form',
            text: 'Form',
            elements: [
              { id: 1, role: 'textbox', name: 'Query' },
              { id: 2, role: 'button', name: 'Search' },
              { id: 3, role: 'button', name: 'AfterNav' },
            ],
            screenshotBlocked: false,
          },
        },
      };
    },
    'Input.dispatchMouseEvent': (params, pipe) => {
      if (params.type === 'mouseReleased') {
        // Trigger navigation on step 2 click so step 3 must not run
        pipe.url = `${origin}/results`;
        pipe.loaderId = 'loader-after-click';
        pipe.emit(
          'event',
          'Page.frameNavigated',
          { frame: { id: frameId, url: pipe.url, loaderId: pipe.loaderId } },
          sourceId,
        );
      }
      return {};
    },
  });
  await call({ op: 'start', url: `${origin}/` });
  const obs = await act({ type: 'observe' });
  const [r1, r2, r3] = obs.result.elements.map((e) => e.ref);
  const res = await act({
    type: 'batch',
    actions: [
      { type: 'fill', ref: r1, value: 'hello' },
      { type: 'click', ref: r2 },
      { type: 'click', ref: r3 },
    ],
  });
  assert.equal(res.result.kind, 'batch');
  assert.equal(res.result.completed, 2);
  assert.equal(res.result.total, 3);
  assert.equal(res.result.stopped_reason, 'navigation');
  assert.equal(fillCalled, 1);
  assert.equal(clickCalled, 1);
  assert.ok(
    pipes[0].calls.some(
      ({ method, params }) => method === 'Input.insertText' && params.text === 'hello',
    ),
  );
});

test('batch stops immediately on dialog, stale_element, or pending without retrying earlier steps', async (t) => {
  let stepCalls = 0;
  const { call, act, pipes } = createFixture(t, {
    'Runtime.evaluate': (params) => {
      if (params.expression.includes('"click"')) {
        stepCalls++;
        if (stepCalls === 2) return { result: { value: undefined } }; // stale on step 2
        return { result: { value: { x: 40, y: 40 } } };
      }
      return {
        result: {
          value: {
            title: 'Batch',
            text: 'Batch',
            elements: [
              { id: 1, role: 'button', name: 'One' },
              { id: 2, role: 'button', name: 'Two' },
              { id: 3, role: 'button', name: 'Three' },
            ],
            screenshotBlocked: false,
          },
        },
      };
    },
  });
  await call({ op: 'start', url: `${origin}/` });
  const obs = await act({ type: 'observe' });
  const [r1, r2, r3] = obs.result.elements.map((e) => e.ref);
  const res = await act({
    type: 'batch',
    actions: [
      { type: 'click', ref: r1 },
      { type: 'click', ref: r2 },
      { type: 'click', ref: r3 },
    ],
  });
  assert.equal(res.result.kind, 'batch');
  assert.equal(res.result.completed, 1);
  assert.equal(res.result.total, 3);
  assert.equal(res.result.stopped_reason, 'stale_element');
  assert.equal(stepCalls, 2);

  // Dialog opened on step 1 stops batch immediately
  const obs2 = await act({ type: 'observe' });
  const [b1, b2] = obs2.result.elements.map((e) => e.ref);
  stepCalls = 0;
  pipes[0].handlers['Input.dispatchMouseEvent'] = (params, pipe) => {
    if (params.type === 'mouseReleased') {
      pipe.emit(
        'event',
        'Page.javascriptDialogOpening',
        { type: 'alert', message: 'Wait!' },
        sourceId,
      );
    }
    return {};
  };
  const res2 = await act({
    type: 'batch',
    actions: [
      { type: 'click', ref: b1 },
      { type: 'click', ref: b2 },
    ],
  });
  assert.equal(res2.result.kind, 'batch');
  assert.equal(res2.result.completed, 1);
  assert.equal(res2.result.stopped_reason, 'dialog');
  assert.deepEqual(res2.result.dialog, { type: 'alert', message: 'Wait!' });
  // Closing session auto-dismisses pending dialog to prevent deadlock
  await call({ op: 'close' });
  assert.ok(
    pipes[0].calls.some(
      ({ method, params }) => method === 'Page.handleJavaScriptDialog' && params.accept === false,
    ),
  );
});

test('scroll with container ref targets element center and wait_for reports matched / timeout', async (t) => {
  let checkCount = 0;
  const { call, act, pipes } = createFixture(t, {
    'Runtime.evaluate': (params) => {
      if (params.expression.includes('pageCheckWaitCondition')) {
        checkCount++;
        return { result: { value: checkCount >= 2 } };
      }
      if (params.expression.includes('"scroll"')) {
        return { result: { value: { x: 320, y: 410 } } };
      }
      return {
        result: {
          value: {
            title: 'Scroll',
            text: 'Container',
            elements: [{ id: 1, role: 'generic_clickable', name: 'Pane' }],
            screenshotBlocked: false,
          },
        },
      };
    },
  });
  await call({ op: 'start', url: `${origin}/` });
  const obs = await act({ type: 'observe' });
  await act({ type: 'scroll', direction: 'down', ref: obs.result.elements[0].ref });
  const wheel = pipes[0].calls.find(
    ({ method, params }) => method === 'Input.dispatchMouseEvent' && params.type === 'mouseWheel',
  );
  assert.equal(wheel.params.x, 320);
  assert.equal(wheel.params.y, 410);
  assert.equal(wheel.params.deltaY, 500);

  const waited = await act({ type: 'wait_for', text: 'Ready', timeout_ms: 800 });
  assert.deepEqual(waited.result, { kind: 'action', matched: true });
  assert.ok(checkCount >= 2);
});

test('screenshot falls back to JPEG when PNG exceeds 800 KiB and drops when cross-origin frame cannot be localized', async (t) => {
  const bigPng = Buffer.alloc(850 * 1024, 1).toString('base64');
  const smallJpeg = '/9j/' + Buffer.alloc(100, 2).toString('base64');
  const { call, act } = createFixture(t, {
    'Runtime.evaluate': (params) => {
      if (params.expression.includes('pageApplyScreenshotOverlay')) {
        return { result: { value: { ok: true, redactedCount: 2, somCount: 1 } } };
      }
      if (params.expression.includes('pageFinishScreenshotOverlay')) {
        return { result: { value: true } };
      }
      return {
        result: {
          value: {
            title: 'Redacted',
            text: 'Page with input',
            elements: [{ id: 1, role: 'button', name: 'Go' }],
            privateView: false,
            screenshotBlocked: false,
            iframeCount: 0,
          },
        },
      };
    },
    'Page.captureScreenshot': (params) => ({
      data: params.format === 'jpeg' ? smallJpeg : bigPng,
    }),
  });
  await call({ op: 'start', url: `${origin}/` });
  const obs = await act({ type: 'observe', screenshot: true });
  assert.equal(obs.result.screenshot, smallJpeg);
  assert.equal(obs.result.screenshot_media_type, 'image/jpeg');
  assert.equal(obs.result.screenshot_redacted, true);
  assert.equal(obs.result.screenshot_som, true);

  // Unlocalizable cross-origin child frame fails closed (no screenshot)
  const f2 = createFixture(t, {
    'Page.getFrameTree': () => ({
      frameTree: {
        frame: { id: frameId, url: `${origin}/` },
        childFrames: [
          { frame: { id: 'child-x', parentId: frameId, url: 'https://third.example/frame' } },
        ],
      },
    }),
    'DOM.getFrameOwner': () => {
      throw new Error('cannot resolve owner');
    },
    'Runtime.evaluate': (params) => {
      if (params.expression.includes('pageApplyScreenshotOverlay')) {
        throw new Error('overlay must not mount when child frame cannot be localized');
      }
      return {
        result: {
          value: {
            title: 'XFrame',
            text: 'Body',
            elements: [],
            privateView: false,
            screenshotBlocked: false,
            iframeCount: 0,
          },
        },
      };
    },
  });
  await f2.call({ op: 'start', url: `${origin}/` });
  const obs2 = await f2.act({ type: 'observe', screenshot: true });
  assert.equal(obs2.result.screenshot, undefined);
});

// Execute the real serialized browser-dom.mjs isolated-world functions against a minimal
// deterministic DOM + Shadow DOM + MutationObserver test harness (zero external deps).
function runInSyntheticDom(setupFn) {
  class SyntheticNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this.attrs = new Map();
      this.style = {
        cssText: '',
        cursor: 'auto',
        display: 'block',
        visibility: 'visible',
        opacity: '1',
      };
      this.rect = { left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40 };
      this.isConnected = true;
      this.shadowRoot = null;
      this.isContentEditable = false;
      this.tabIndex = -1;
      this.onclick = null;
      this.value = '';
      this.data = '';
      this.textContent = '';
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this.nodeType === 1 ? this : null;
      child.ownerDocument = this.ownerDocument ?? this;
      this.childNodes.push(child);
      notifyObservers({ target: this });
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx !== -1) this.parentNode.childNodes.splice(idx, 1);
      this.isConnected = false;
      notifyObservers({ target: this.parentNode });
      this.parentNode = null;
      this.parentElement = null;
    }
    setAttribute(k, v) {
      this.attrs.set(k.toLowerCase(), String(v));
      if (k.toLowerCase() === 'tabindex') this.tabIndex = Number(v);
      if (k.toLowerCase() === 'contenteditable' && v !== 'false') this.isContentEditable = true;
      notifyObservers({ target: this });
    }
    getAttribute(k) {
      return this.attrs.has(k.toLowerCase()) ? this.attrs.get(k.toLowerCase()) : null;
    }
    hasAttribute(k) {
      return this.attrs.has(k.toLowerCase());
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    }
    getClientRects() {
      return this.rect.width > 0 && this.rect.height > 0 ? [this.rect] : [];
    }
    getBoundingClientRect() {
      return this.rect;
    }
    scrollIntoView() {}
    focus() {
      doc.activeElement = this;
    }
    select() {}
    matches(selector) {
      return selector.split(',').some((part) => matchSimple(this, part.trim()));
    }
    querySelector(selector) {
      if (selector.includes(' ')) {
        const [parentSel, childSel] = selector.split(/\s+/u);
        const parent = this.querySelector(parentSel);
        return parent ? parent.querySelector(childSel) : null;
      }
      for (const child of this.childNodes) {
        if (child.nodeType === 1) {
          if (child.matches(selector)) return child;
          const nested = child.querySelector(selector);
          if (nested) return nested;
        }
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => {
        for (const child of n.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return out;
    }
  }
  function matchSimple(el, sel) {
    if (!sel || el.nodeType !== 1) return false;
    if (sel === ':disabled') return el.hasAttribute('disabled');
    if (sel === ':read-only') return el.hasAttribute('readonly');
    if (sel === '[hidden]') return el.hasAttribute('hidden');
    if (sel === '[inert]') return el.hasAttribute('inert');
    if (sel === '[aria-hidden=true]') return el.getAttribute('aria-hidden') === 'true';
    if (sel === '[aria-disabled=true]') return el.getAttribute('aria-disabled') === 'true';
    if (sel === '[contenteditable]:not([contenteditable=false])')
      return el.hasAttribute('contenteditable') && el.getAttribute('contenteditable') !== 'false';
    if (sel.startsWith('input:not(')) {
      if (el.tagName !== 'INPUT') return false;
      const t = (el.getAttribute('type') ?? 'text').toLowerCase();
      return !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'hidden'].includes(t);
    }
    const attrContains = /^([a-z*]+)?\[([a-z-]+)\*="([^"]+)"\s*i?\]$/iu.exec(sel);
    if (attrContains) {
      const [, tag, attr, needle] = attrContains;
      if (tag && el.tagName !== tag.toUpperCase()) return false;
      return (el.getAttribute(attr) ?? '').toLowerCase().includes(needle.toLowerCase());
    }
    const attrEq = /^([a-z]+)?\[([a-z-]+)="?([^"\]]+)"?(?:\s+i)?\]$/iu.exec(sel);
    if (attrEq) {
      const [, tag, attr, val] = attrEq;
      if (tag && el.tagName !== tag.toUpperCase()) return false;
      return (el.getAttribute(attr) ?? '').toLowerCase() === val.toLowerCase();
    }
    const tagOnly = /^[a-z]+$/iu.exec(sel);
    if (tagOnly) return el.tagName === sel.toUpperCase();
    return false;
  }

  const observers = new Set();
  function notifyObservers(record) {
    for (const obs of observers) obs._push(record);
  }
  class SyntheticMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.records = [];
    }
    observe() {
      observers.add(this);
    }
    disconnect() {
      observers.delete(this);
    }
    takeRecords() {
      const copy = this.records.slice();
      this.records = [];
      return copy;
    }
    _push(rec) {
      this.records.push(rec);
      this.cb([rec]);
    }
  }

  const doc = new SyntheticNode(9, '#DOCUMENT');
  doc.ownerDocument = doc;
  doc.title = 'Synthetic Page';
  doc.documentElement = new SyntheticNode(1, 'HTML');
  doc.documentElement.ownerDocument = doc;
  doc.body = new SyntheticNode(1, 'BODY');
  doc.body.ownerDocument = doc;
  doc.body.rect = { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 };
  doc.documentElement.appendChild(doc.body);
  doc.appendChild(doc.documentElement);
  doc.createElement = (tag) => {
    const el = new SyntheticNode(1, tag.toUpperCase());
    el.ownerDocument = doc;
    return el;
  };
  doc.createTextNode = (txt) => {
    const t = new SyntheticNode(3, '#TEXT');
    t.data = txt;
    t.textContent = txt;
    t.ownerDocument = doc;
    return t;
  };
  doc.getElementById = (id) => {
    const walk = (n) => {
      if (n.nodeType === 1 && n.getAttribute('id') === id) return n;
      for (const c of n.childNodes) {
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(doc.body);
  };
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  doc.elementFromPoint = () => doc._hitTarget ?? doc.body;

  const createShadow = (host) => {
    const sr = new SyntheticNode(11, '#SHADOW');
    sr.host = host;
    sr.ownerDocument = doc;
    host.shadowRoot = sr;
    return sr;
  };

  setupFn({ doc, createShadow });

  const prev = {
    document: globalThis.document,
    getComputedStyle: globalThis.getComputedStyle,
    MutationObserver: globalThis.MutationObserver,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    location: globalThis.location,
    __alongElements: globalThis.__alongElements,
  };
  globalThis.document = doc;
  globalThis.getComputedStyle = (el) => el.style;
  globalThis.MutationObserver = SyntheticMutationObserver;
  globalThis.innerWidth = 1280;
  globalThis.innerHeight = 800;
  globalThis.location = { href: 'https://site.example/dashboard' };

  const send = async (method, params) => {
    if (method === 'Runtime.evaluate') {
      return { result: { value: runInThisContext(params.expression) } };
    }
    return {};
  };
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  return { doc, createShadow, send, restore };
}

test('browser-dom scan penetrates open Shadow DOM, detects non-semantic clickables, redacts inputs/iframes, and drops screenshot on DOM race', async () => {
  const { snapshotFrame, mountScreenshotOverlay, finishScreenshot, extractFrame } =
    await import('../browser-dom.mjs');

  const env = runInSyntheticDom(({ doc, createShadow }) => {
    // 1. Open Shadow DOM host containing a button and a password field with a secret value
    const host = doc.createElement('custom-card');
    const sr = createShadow(host);
    const shadowBtn = doc.createElement('button');
    shadowBtn.appendChild(doc.createTextNode('Shadow Submit'));
    shadowBtn.rect = { left: 20, top: 20, width: 120, height: 32, right: 140, bottom: 52 };
    sr.appendChild(shadowBtn);

    const secretInput = doc.createElement('input');
    secretInput.setAttribute('type', 'password');
    secretInput.value = 'TOP-SECRET-PASSWORD';
    secretInput.rect = { left: 20, top: 60, width: 160, height: 28, right: 180, bottom: 88 };
    sr.appendChild(secretInput);
    doc.body.appendChild(host);

    // 2. Regular text input (must be redacted in screenshot, value never exposed)
    const searchInput = doc.createElement('input');
    searchInput.setAttribute('type', 'text');
    searchInput.setAttribute('placeholder', 'Search docs');
    searchInput.value = 'PRIVATE-USER-QUERY';
    searchInput.rect = { left: 20, top: 100, width: 200, height: 30, right: 220, bottom: 130 };
    doc.body.appendChild(searchInput);

    // 3. Non-semantic clickable card (cursor: pointer) + huge noisy wrapper (must be ignored)
    const card = doc.createElement('div');
    card.style.cursor = 'pointer';
    card.rect = { left: 20, top: 150, width: 180, height: 48, right: 200, bottom: 198 };
    card.appendChild(doc.createTextNode('Open Settings'));
    doc.body.appendChild(card);

    const hugeWrapper = doc.createElement('div');
    hugeWrapper.style.cursor = 'pointer';
    hugeWrapper.rect = { left: 0, top: 0, width: 1200, height: 700, right: 1200, bottom: 700 };
    hugeWrapper.appendChild(doc.createTextNode('Whole page backdrop'));
    doc.body.appendChild(hugeWrapper);

    // 4. Structured table & links (one with secret token query param)
    const table = doc.createElement('table');
    const tr1 = doc.createElement('tr');
    const th1 = doc.createElement('th');
    th1.appendChild(doc.createTextNode('Plan'));
    const th2 = doc.createElement('th');
    th2.appendChild(doc.createTextNode('Price'));
    tr1.appendChild(th1);
    tr1.appendChild(th2);
    const tr2 = doc.createElement('tr');
    const td1 = doc.createElement('td');
    td1.appendChild(doc.createTextNode('Pro'));
    const td2 = doc.createElement('td');
    td2.appendChild(doc.createTextNode('$20'));
    tr2.appendChild(td1);
    tr2.appendChild(td2);
    table.appendChild(tr1);
    table.appendChild(tr2);
    doc.body.appendChild(table);

    const link = doc.createElement('a');
    link.setAttribute('href', 'https://site.example/doc?token=secret123');
    link.appendChild(doc.createTextNode('API Docs'));
    doc.body.appendChild(link);
  });

  try {
    const view = await snapshotFrame(env.send, 1, 'v-test', { mode: 'full', maxElements: 120 });
    assert.equal(view.screenshotBlocked, false);
    assert.ok(view.elements.some((e) => e.role === 'button' && e.name === 'Shadow Submit'));
    assert.ok(
      view.elements.some((e) => e.role === 'generic_clickable' && e.name === 'Open Settings'),
    );
    assert.ok(!view.elements.some((e) => e.name === 'Whole page backdrop'));
    assert.ok(!JSON.stringify(view).includes('TOP-SECRET-PASSWORD'));
    assert.ok(!JSON.stringify(view).includes('PRIVATE-USER-QUERY'));

    // Mount overlay -> verify black redaction boxes + SoM badges created, then cleanly removed
    const overlay = await mountScreenshotOverlay(
      env.send,
      1,
      'v-test',
      [],
      view.elements.map((e, i) => ({ id: e.id, mark: i + 1 })),
    );
    assert.equal(overlay.ok, true);
    assert.ok(overlay.redactedCount >= 2, 'password and text inputs must be redacted');
    assert.ok(overlay.somCount >= 2, 'visible non-redacted elements get SoM badges');
    assert.ok(
      env.doc.documentElement.childNodes.some(
        (n) => n.getAttribute?.('data-along-overlay') === '1',
      ),
    );

    // Clean finish when no external DOM change occurred
    const intact = await finishScreenshot(env.send, 1, 'v-test');
    assert.equal(intact, true);
    assert.ok(
      !env.doc.documentElement.childNodes.some(
        (n) => n.getAttribute?.('data-along-overlay') === '1',
      ),
    );

    // Race test: DOM mutates while overlay is active -> finishScreenshot returns false AND still removes overlay
    await mountScreenshotOverlay(env.send, 1, 'v-test', [], [{ id: 1, mark: 1 }]);
    const injected = env.doc.createElement('p');
    injected.appendChild(env.doc.createTextNode('Dynamic mutation'));
    env.doc.body.appendChild(injected);
    const raceIntact = await finishScreenshot(env.send, 1, 'v-test');
    assert.equal(raceIntact, false);
    assert.ok(
      !env.doc.documentElement.childNodes.some(
        (n) => n.getAttribute?.('data-along-overlay') === '1',
      ),
    );

    // Structured extraction: tables & links (secret query stripped)
    const tables = await extractFrame(env.send, 1, 'tables', 5);
    assert.equal(tables.extract_kind, 'tables');
    assert.deepEqual(tables.tables, [{ headers: ['Plan', 'Price'], rows: [['Pro', '$20']] }]);

    const links = await extractFrame(env.send, 1, 'links', 10);
    assert.equal(links.extract_kind, 'links');
    assert.deepEqual(links.links, [{ text: 'API Docs', href: 'https://site.example/doc' }]);

    // Mode='interactive' omits body text; mode='text' omits elements
    const interactiveOnly = await snapshotFrame(env.send, 1, 'v-int', { mode: 'interactive' });
    assert.equal(interactiveOnly.text, '');
    assert.ok(interactiveOnly.elements.length > 0);

    const textOnly = await snapshotFrame(env.send, 1, 'v-txt', { mode: 'text', textOffset: 0 });
    assert.deepEqual(textOnly.elements, []);
    assert.ok(textOnly.text.includes('Shadow Submit'));
  } finally {
    env.restore();
  }
});

test('computeName extracts svg title and aria-description without cross-button misattribution, and overlay live-rescans newly inserted inputs/iframes', async () => {
  const { snapshotFrame, mountScreenshotOverlay, finishScreenshot } =
    await import('../browser-dom.mjs');
  let shadowRootRef;
  const env = runInSyntheticDom(({ doc, createShadow }) => {
    const deleteBtn = doc.createElement('button');
    deleteBtn.appendChild(doc.createTextNode('Delete'));
    doc.body.appendChild(deleteBtn);

    const svgIconBtn = doc.createElement('button');
    const svg = doc.createElement('svg');
    const svgTitle = doc.createElement('title');
    svgTitle.textContent = 'Close panel';
    svg.appendChild(svgTitle);
    svgIconBtn.appendChild(svg);
    doc.body.appendChild(svgIconBtn);

    const descBtn = doc.createElement('button');
    descBtn.setAttribute('aria-description', 'More options');
    doc.body.appendChild(descBtn);

    const unnamedBtn = doc.createElement('button');
    doc.body.appendChild(unnamedBtn);

    const host = doc.createElement('dynamic-host');
    shadowRootRef = createShadow(host);
    doc.body.appendChild(host);
  });

  try {
    const view = await snapshotFrame(env.send, 1, 'v-live-redact', { mode: 'full' });
    const names = view.elements.map((e) => e.name);
    assert.deepEqual(names, ['Delete', 'Close panel', 'More options', '']);

    // Dynamically insert a password input inside open Shadow DOM and an iframe in light DOM
    // AFTER scan() has completed and BEFORE mountScreenshotOverlay() runs.
    const latePassword = env.doc.createElement('input');
    latePassword.setAttribute('type', 'password');
    latePassword.rect = { left: 40, top: 200, width: 180, height: 30, right: 220, bottom: 230 };
    shadowRootRef.appendChild(latePassword);

    const lateIframe = env.doc.createElement('iframe');
    lateIframe.rect = { left: 40, top: 260, width: 300, height: 150, right: 340, bottom: 410 };
    env.doc.body.appendChild(lateIframe);

    const overlay = await mountScreenshotOverlay(env.send, 1, 'v-live-redact', [], []);
    assert.equal(overlay.ok, true);
    assert.equal(
      overlay.redactedCount,
      2,
      'late-inserted shadow password and iframe must both be redacted',
    );
    assert.equal(await finishScreenshot(env.send, 1, 'v-live-redact'), true);
  } finally {
    env.restore();
  }
});
