import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProcessUsage } from '../browser-pipe.mjs';
import { InteractiveBrowser } from '../interactive.mjs';

const origin = 'https://site.example';
const tab = 'same-tab';
const source = 'same-source';
const frame = 'same-frame';
const context = 'same-context';
const gone = (path) => assert.rejects(stat(path), { code: 'ENOENT' });
const code = (status, message) => (error) => error.status === status && error.message === message;

// The production monitor is unref'ed; keep the test alive only until the
// expected background work occurs or its timeout fails the test.
async function waitForMonitor(promise, timeout = 3_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('resource monitor timed out')), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class MockPipe extends EventEmitter {
  constructor(profile) {
    super();
    this.profile = profile;
    this.calls = [];
    this.closed = false;
  }

  async send(method, params = {}, sessionId, signal) {
    this.calls.push({ method, params, sessionId });
    signal?.throwIfAborted();
    if (this.closed) throw new Error('closed pipe');
    switch (method) {
      case 'Target.createBrowserContext':
        return { browserContextId: context };
      case 'Browser.setDownloadBehavior':
        this.directory = params.downloadPath;
        return {};
      case 'Target.createTarget':
        this.emit('event', 'Target.attachedToTarget', {
          sessionId: source,
          targetInfo: { type: 'page', targetId: tab, browserContextId: context },
          waitingForDebugger: true,
        });
        return { targetId: tab };
      case 'Page.navigate':
        this.emit(
          'event',
          'Page.frameNavigated',
          {
            frame: { id: frame, url: params.url, loaderId: 'same-loader' },
          },
          source,
        );
        return {};
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: frame, url: this.url } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 1 };
      case 'Runtime.evaluate':
        return {
          result: {
            value: {
              title: this.marker,
              text: this.marker,
              elements: [{ id: 1, role: 'button', name: this.marker }],
              screenshotBlocked: true,
            },
          },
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

function fixture(t, options = {}) {
  const pipes = [];
  const live = new Map();
  const controls = [];
  const browser = new InteractiveBrowser(
    async (input) => {
      controls.push(input);
      if (input.control === 'open') {
        const generation = randomUUID();
        live.set(input.sessionId, generation);
        await options.onOpen?.(input.sessionId);
        return { generation };
      }
      if (input.control === 'retire') {
        live.delete(input.sessionId);
        return { retired: input.sessionId };
      }
      if (input.control === 'qualify') return { qualified: true };
      return { body: '', headers: [], status: 200 };
    },
    {
      launch: async (signal, onSpawn) => {
        const pipe = new MockPipe(await mkdtemp(join(tmpdir(), 'along-interactive-session-')));
        pipes.push(pipe);
        onSpawn?.(pipe);
        await options.onLaunch?.(pipe, signal);
        return pipe;
      },
      ...options.config,
    },
  );
  t.after(() => browser.close());
  const client = (marker, ownerId) => {
    const id = randomUUID();
    const url = `${origin}/${marker}`;
    const call = (input, signal = AbortSignal.timeout(3_000), owner = ownerId) =>
      browser.handle({ sessionId: id, ...input }, signal, owner);
    return {
      id,
      url,
      call,
      start: (signal) => call({ op: 'start', url }, signal),
      act: (action) => call({ op: 'act', action }),
    };
  };
  return { browser, pipes, live, controls, client };
}

test('sessions with colliding CDP IDs never share requests, tabs, refs or crashes', async (t) => {
  const { client, pipes, live } = fixture(t);
  const a = client('private-a', 'owner-a');
  const b = client('private-b', 'owner-b');
  await a.start();
  await b.start();
  const [pa, pb] = pipes;
  pa.marker = 'private-a';
  pb.marker = 'private-b';
  pa.url = a.url;
  pb.url = b.url;
  assert.notEqual(pa.profile, pb.profile);
  assert.notEqual(pa.directory, pb.directory);
  await writeFile(join(pa.profile, 'secret'), 'only-a');
  await writeFile(join(pa.directory, 'secret'), 'only-a');
  await gone(join(pb.profile, 'secret'));
  await gone(join(pb.directory, 'secret'));
  const first = (await a.act({ type: 'observe' })).result;
  const second = (await b.act({ type: 'observe' })).result;
  assert.equal(first.text, 'private-a');
  assert.equal(second.text, 'private-b');
  await assert.rejects(
    b.act({ type: 'click', ref: first.elements[0].ref }),
    code(409, 'stale_element'),
  );
  await assert.rejects(a.call({ op: 'retire' }, undefined, 'owner-b'), code(401, 'unauthorized'));
  assert.ok(live.has(a.id));
  // A root or flattened event with identical IDs belongs only to its pipe.
  pa.emit(
    'event',
    'Page.frameNavigated',
    {
      frame: { id: frame, url: `${origin}/private-changed` },
    },
    source,
  );
  assert.equal((await b.act({ type: 'tabs' })).result.tabs[0].url, b.url);
  pa.emit(
    'event',
    'Fetch.requestPaused',
    {
      requestId: 'same-request',
      resourceType: 'Document',
      request: { url: 'https://not-granted.example/', method: 'GET', headers: {} },
    },
    source,
  );
  assert.equal((await a.call({ op: 'state' })).blockedOrigin, 'https://not-granted.example');
  assert.equal((await b.call({ op: 'state' })).blockedOrigin, undefined);
  assert.ok(pa.calls.some(({ method }) => method === 'Fetch.failRequest'));
  assert.ok(!pb.calls.some(({ method }) => method === 'Fetch.failRequest'));
  pa.emit('event', 'Browser.downloadWillBegin', {
    guid: randomUUID(),
    frameId: frame,
    suggestedFilename: 'private.csv',
  });
  assert.ok(pa.calls.some(({ method }) => method === 'Browser.cancelDownload'));
  assert.ok(!pb.calls.some(({ method }) => method === 'Browser.cancelDownload'));
  pa.emit('event', 'Inspector.targetCrashed', {}, source);
  await a.call({ op: 'close' });
  assert.equal(pa.closed, true);
  await gone(pa.profile);
  await gone(pa.directory);
  assert.ok(!live.has(a.id));
  assert.ok(live.has(b.id));
  assert.equal(pb.closed, false);
  assert.equal((await b.act({ type: 'observe' })).result.text, 'private-b');
  await assert.rejects(a.start(), code(409, 'browser_already_started'));
  await b.call({ op: 'retire' });
  assert.equal(live.size, 0);
  await gone(pb.profile);
  await gone(pb.directory);
});

test('shutdown reports a failed session only after the other process and directories are gone', async (t) => {
  const { browser, client, pipes, live } = fixture(t);
  const a = client('a');
  const b = client('b');
  await a.start();
  await b.start();
  const failure = new Error('session cleanup failed');
  const failed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = browser.sessions.get(a.id);
  const closeFirst = first.close.bind(first);
  first.close = () => {
    // Reentrant disconnect callbacks still join the real cleanup promise.
    first.close = closeFirst;
    return closeFirst().then(() => {
      failed.resolve();
      throw failure;
    });
  };
  const second = pipes[1];
  const stop = second.close.bind(second);
  second.close = async () => {
    await release.promise;
    await stop();
  };
  let settled = false;
  const shutdown = browser.close().finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(
    shutdown,
    (error) => error instanceof AggregateError && error.errors[0] === failure,
  );
  await failed.promise;
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  assert.equal(settled, false);
  await rejected;
  assert.equal(second.closed, true);
  assert.equal(live.size, 0);
  await gone(second.profile);
  await gone(second.directory);
});

test('limit reserves capacity during launch and until cleanup has completed', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { client, pipes, live } = fixture(t, {
    config: { maxSessions: '0' },
    async onLaunch() {
      entered.resolve();
      await release.promise;
    },
  });
  const a = client('a');
  const b = client('b');
  const starting = a.start();
  const rejected = assert.rejects(starting, code(410, 'browser_session_lost'));
  await entered.promise;
  await assert.rejects(b.start(), code(503, 'busy'));
  const closing = a.call({ op: 'close' });
  await assert.rejects(b.start(), code(503, 'busy'));
  release.resolve();
  await closing;
  await rejected;
  await gone(pipes[0].profile);
  assert.equal(live.size, 0);
  await b.start();
  await b.call({ op: 'close' });
  await gone(pipes[1].profile);
  await gone(pipes[1].directory);
});

test('retirement cannot overtake a still-pending egress open', async (t) => {
  const opened = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { client, pipes, live, controls } = fixture(t, {
    async onOpen() {
      opened.resolve();
      await release.promise;
    },
  });
  const a = client('a');
  const startFailure = assert.rejects(a.start(), code(410, 'browser_session_lost'));
  await opened.promise;
  const retire = a.call({ op: 'retire' });
  release.resolve();
  assert.deepEqual((await retire).result, { retired: a.id });
  await startFailure;
  assert.equal(pipes.length, 0);
  assert.equal(live.size, 0);
  assert.deepEqual(
    controls.map(({ control }) => control),
    ['open', 'retire'],
  );
});

test('BROWSER_MAX_SESSIONS defaults to two and reserves slots per live session', async (t) => {
  const previous = process.env.BROWSER_MAX_SESSIONS;
  try {
    for (const [configured, limit] of [
      [undefined, 2],
      ['1', 1],
      ['3', 3],
    ]) {
      if (configured === undefined) delete process.env.BROWSER_MAX_SESSIONS;
      else process.env.BROWSER_MAX_SESSIONS = configured;
      const { client, browser } = fixture(t);
      const starts = Array.from({ length: limit }, (_, i) => client(`tenant-${i}`).start());
      await assert.rejects(client('overflow').start(), code(503, 'busy'));
      await Promise.all(starts);
      await browser.close();
    }
  } finally {
    if (previous === undefined) delete process.env.BROWSER_MAX_SESSIONS;
    else process.env.BROWSER_MAX_SESSIONS = previous;
  }
});

test('the admission limit never exceeds sixteen sessions', async (t) => {
  const { client, pipes } = fixture(t, { config: { maxSessions: '100' } });
  const clients = Array.from({ length: 16 }, (_, index) => client(`site-${index}`));
  const starts = clients.map((item) => item.start());
  await assert.rejects(client('overflow').start(), code(503, 'busy'));
  await Promise.all(starts);
  assert.equal(pipes.length, 16);
  await Promise.all(clients.map((item) => item.call({ op: 'close' })));
  await Promise.all(pipes.flatMap((pipe) => [gone(pipe.profile), gone(pipe.directory)]));
});

test('caller abort during startup still joins a late launch and retires egress', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { client, pipes, live } = fixture(t, {
    onLaunch: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  const a = client('a');
  const cancel = new AbortController();
  const rejected = assert.rejects(a.start(cancel.signal), { name: 'AbortError' });
  await entered.promise;
  cancel.abort();
  release.resolve();
  await rejected;
  assert.equal(live.size, 0);
  await gone(pipes[0].profile);
});

test('lease expiry and transport disconnect retire only the affected session', async (t) => {
  const { client, pipes, live } = fixture(t, { config: { leaseMs: 1_000 } });
  const a = client('a');
  const b = client('b');
  await a.start();
  await b.start();
  pipes[1].emit('disconnect');
  await b.call({ op: 'close' });
  await assert.rejects(b.act({ type: 'tabs' }), code(410, 'browser_session_lost'));
  assert.ok(live.has(a.id));
  // Wait for the lease independently of any client request, then join cleanup.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await assert.rejects(a.act({ type: 'tabs' }), code(410, 'browser_session_lost'));
  assert.equal(live.size, 0);
  for (const pipe of pipes) {
    await gone(pipe.profile);
    await gone(pipe.directory);
  }
});

test(
  'Linux process accounting separates detached sessions and includes descendants',
  {
    skip: process.platform !== 'linux',
    timeout: 5_000,
  },
  async (t) => {
    const start = async (file, args) => {
      const child = spawn(file, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const exited = new Promise((resolve) => child.once('close', resolve));
      t.after(async () => {
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch (error) {
            if (error.code !== 'ESRCH') throw error;
          }
        }
        await exited;
      });
      await once(child.stdout, 'data');
      return child.pid;
    };
    const a = await start('/bin/sh', [
      '-c',
      'sleep 30 & child=$!; trap \'wait "$child"; exit\' TERM; echo ready; wait "$child"',
    ]);
    const b = await start(process.execPath, [
      '-e',
      'console.log("ready"); setTimeout(() => {}, 30000)',
    ]);
    const usage = await readProcessUsage([a, b]);
    assert.equal(usage.get(a).count, 2);
    assert.equal(usage.get(b).count, 1);
    assert.ok(usage.get(b).memoryKiB > 0);
  },
);

test(
  'one resource sample retires only trees over either limit or lacking accounting',
  { timeout: 10_000 },
  async (t) => {
    const sampled = [];
    let ready = false;
    const firstSample = Promise.withResolvers();
    const failedSample = Promise.withResolvers();
    const { browser, client, pipes, live } = fixture(t, {
      config: {
        maxSessions: 4,
        sampleUsage(leaders) {
          const pids = [...leaders];
          if (!ready) return new Map(pids.map((pid) => [pid, { count: 1, memoryKiB: 100 }]));
          sampled.push(pids);
          if (sampled.length === 1) {
            firstSample.resolve();
            return new Map([
              [101, { count: 33, memoryKiB: 100 }],
              [102, { count: 1, memoryKiB: 512 * 1024 + 1 }],
              // An unreadable tree has no entry; the other trees remain accountable.
              [104, { count: 32, memoryKiB: 512 * 1024 }],
            ]);
          }
          failedSample.resolve();
          throw new Error('process snapshot unavailable');
        },
      },
      onLaunch(pipe) {
        pipe.pid = 100 + pipes.length;
      },
    });
    const clients = ['a', 'b', 'c', 'd'].map((name) => client(name));
    await Promise.all(clients.map((item) => item.start()));
    // Filesystem completion order need not match the order of admission.
    const healthy = clients.find((item) => browser.sessions.get(item.id).pipe === pipes[3]);
    ready = true;
    await waitForMonitor(firstSample.promise);
    await new Promise((resolve) => setImmediate(resolve));
    for (const item of clients.filter((item) => item !== healthy)) {
      await assert.rejects(item.act({ type: 'tabs' }), code(410, 'browser_session_lost'));
      assert.ok(!live.has(item.id));
    }
    assert.equal(pipes[3].closed, false);
    assert.ok(live.has(healthy.id));
    assert.equal((await healthy.act({ type: 'tabs' })).result.tabs[0].url, healthy.url);
    assert.deepEqual(sampled[0].toSorted(), [101, 102, 103, 104]);
    assert.equal(sampled.length, 1);
    await waitForMonitor(failedSample.promise);
    await assert.rejects(healthy.act({ type: 'tabs' }), code(410, 'browser_session_lost'));
    assert.equal(live.size, 0);
    assert.equal(browser.monitorTimer, undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.deepEqual(sampled.slice(1), [[104]]);
  },
);

test(
  'an outstanding resource sample cannot retire a new session with a reused PID',
  { timeout: 10_000 },
  async (t) => {
    const sampled = [];
    const firstSample = Promise.withResolvers();
    const release = Promise.withResolvers();
    const secondSample = Promise.withResolvers();
    const { client, pipes, live } = fixture(t, {
      config: {
        sampleUsage(leaders) {
          sampled.push([...leaders]);
          if (sampled.length === 1) {
            firstSample.resolve();
            return release.promise;
          }
          secondSample.resolve();
          return new Map([[101, { count: 1, memoryKiB: 100 }]]);
        },
      },
      onLaunch(pipe) {
        pipe.pid = 101;
      },
    });
    const a = client('old');
    await a.start();
    await waitForMonitor(firstSample.promise);
    await a.call({ op: 'close' });
    const b = client('new');
    await b.start();
    // A tick while the prior snapshot is outstanding must not overlap it.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    assert.deepEqual(sampled, [[101]]);
    release.resolve(new Map([[101, { count: 33, memoryKiB: 100 }]]));
    await waitForMonitor(secondSample.promise);
    assert.equal(pipes[1].closed, false);
    assert.ok(live.has(b.id));
    assert.equal((await b.act({ type: 'tabs' })).result.tabs[0].url, b.url);
    assert.deepEqual(sampled, [[101], [101]]);
    await b.call({ op: 'close' });
  },
);

test(
  'resource limits also apply to a spawned pipe still qualifying during startup',
  { timeout: 5_000 },
  async (t) => {
    const { client, pipes, live } = fixture(t, {
      config: {
        sampleUsage: () => new Map([[101, { count: 33, memoryKiB: 100 }]]),
      },
      async onLaunch(pipe, signal) {
        pipe.pid = 101;
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
      },
    });
    const a = client('starting');
    await waitForMonitor(assert.rejects(a.start(), code(410, 'browser_session_lost')));
    assert.equal(live.size, 0);
    await gone(pipes[0].profile);
  },
);

test('qualification disposes probe without opening egress session or consuming later admission', async (t) => {
  const { browser, client, pipes, controls } = fixture(t, { config: { maxSessions: 1 } });
  const signal = AbortSignal.timeout(3_000);
  assert.deepEqual(await browser.handle({ op: 'qualify' }, signal), { qualified: true });
  assert.equal(pipes.length, 1);
  await gone(pipes[0].profile);
  assert.deepEqual(controls, [{ control: 'qualify' }]);
  const a = client('a');
  await a.start();
  assert.deepEqual(await browser.handle({ op: 'qualify' }, signal), { qualified: true });
  assert.equal(pipes.length, 2);
});

test('outbound queue buffers bursts over 12 without immediate 429, honors abort, and caps at 24', async (t) => {
  const pendingExchanges = [];
  const pipes = [];
  const browser = new InteractiveBrowser(
    async (input, signal) => {
      if (input.control === 'open') return { generation: randomUUID() };
      if (input.control === 'retire') return { retired: input.sessionId };
      if (input.control === 'qualify') return { qualified: true };
      const deferred = Promise.withResolvers();
      const abort = () => deferred.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      pendingExchanges.push({
        url: input.url,
        resolve: () => {
          signal.removeEventListener('abort', abort);
          deferred.resolve({
            status: 200,
            headers: [],
            body: Buffer.from('ok').toString('base64'),
          });
        },
      });
      return deferred.promise;
    },
    {
      launch: async (_signal, onSpawn) => {
        const pipe = new MockPipe(await mkdtemp(join(tmpdir(), 'along-interactive-queue-')));
        pipes.push(pipe);
        onSpawn?.(pipe);
        return pipe;
      },
    },
  );
  t.after(() => browser.close());
  const sessionId = randomUUID();
  await browser.handle({ sessionId, op: 'start', url: `${origin}/` }, AbortSignal.timeout(3_000));
  const pipe = pipes[0];
  const session = browser.sessions.get(sessionId);
  // Fire 37 concurrent GET requests: 12 active + 24 queued + 1 overflow (429 -> failRequest).
  for (let i = 0; i < 37; i++) {
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: `req-${i}`,
        resourceType: 'Script',
        request: { url: `${origin}/asset-${i}.js`, method: 'GET', headers: {} },
      },
      source,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pendingExchanges.length, 12);
  assert.equal(session.outbound, 12);
  assert.equal(session.outboundQueue.length, 24);
  const failed = pipe.calls.filter(({ method }) => method === 'Fetch.failRequest');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].params.requestId, 'req-36');
  // Drain all 36 admitted requests batch by batch.
  let released = 0;
  while (released < 36) {
    assert.ok(pendingExchanges.length > released, `Expected queued request #${released} to wake`);
    pendingExchanges[released++].resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.outbound, 0);
  assert.equal(session.outboundQueue.length, 0);
  const fulfilled = pipe.calls.filter(({ method }) => method === 'Fetch.fulfillRequest');
  assert.equal(fulfilled.length, 36);
  // Aborting a queued waiter removes it cleanly without leaking slots.
  const baseCount = pendingExchanges.length;
  for (let i = 0; i < 12; i++) {
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: `hold-${i}`,
        resourceType: 'Script',
        request: { url: `${origin}/hold-${i}.js`, method: 'GET', headers: {} },
      },
      source,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.outbound, 12);
  const cancelQueued = new AbortController();
  const abortedForward = session.forward(
    session.active,
    'queued-abort',
    {
      url: `${origin}/aborted.js`,
      origin,
      scope: 'site',
      method: 'GET',
      type: 'Script',
      headers: {},
    },
    cancelQueued.signal,
  );
  assert.equal(session.outboundQueue.length, 1);
  cancelQueued.abort(new Error('caller_cancelled'));
  await assert.rejects(abortedForward, /caller_cancelled/u);
  assert.equal(session.outboundQueue.length, 0);
  for (let i = baseCount; i < pendingExchanges.length; i++) pendingExchanges[i].resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.outbound, 0);
});

test('sentBytes counts decoded payload bytes rather than base64 length under the 64 MiB cap', async (t) => {
  const chunk = Buffer.alloc(10 * 1024 * 1024).toString('base64'); // 10 MiB decoded (~13.33 MiB base64)
  const pipes = [];
  const browser = new InteractiveBrowser(
    async (input) => {
      if (input.control === 'open') return { generation: randomUUID() };
      if (input.control === 'retire') return { retired: input.sessionId };
      return { status: 200, headers: [], body: chunk };
    },
    {
      launch: async (_signal, onSpawn) => {
        const pipe = new MockPipe(await mkdtemp(join(tmpdir(), 'along-interactive-bytes-')));
        pipes.push(pipe);
        onSpawn?.(pipe);
        return pipe;
      },
    },
  );
  t.after(() => browser.close());
  const sessionId = randomUUID();
  await browser.handle({ sessionId, op: 'start', url: `${origin}/` }, AbortSignal.timeout(3_000));
  const pipe = pipes[0];
  // 6 requests x 10 MiB = 60 MiB decoded (80 MiB base64 > 64 MiB), all 6 should succeed.
  for (let i = 0; i < 6; i++) {
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: `big-${i}`,
        resourceType: 'Image',
        request: { url: `${origin}/img-${i}.png`, method: 'GET', headers: {} },
      },
      source,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(pipe.calls.filter(({ method }) => method === 'Fetch.fulfillRequest').length, 6);
  // 7th pushes decoded total to 70 MiB (> 64 MiB), so 8th is rejected.
  for (let i = 6; i < 8; i++) {
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: `big-${i}`,
        resourceType: 'Image',
        request: { url: `${origin}/img-${i}.png`, method: 'GET', headers: {} },
      },
      source,
    );
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(pipe.calls.filter(({ method }) => method === 'Fetch.fulfillRequest').length, 7);
  assert.equal(pipe.calls.filter(({ method }) => method === 'Fetch.failRequest').length, 1);
});

test('telemetry requests are silently suppressed without taking pending, blockedEffect, or blockedOrigin', async (t) => {
  const { browser, client, pipes } = fixture(t);
  const a = client('telemetry');
  await a.start();
  const pipe = pipes[0];
  const session = browser.sessions.get(a.id);
  const operation = { tab: session.active, releasing: false, acceptsDownload: true };
  session.operation = operation;
  try {
    // Emit telemetry requests (Ping, same-origin POST telemetry, cross-origin analytics)
    for (const [requestId, resourceType, url, method] of [
      ['t1', 'Ping', `${origin}/ping`, 'POST'],
      ['t2', 'Fetch', `${origin}/api/telemetry`, 'POST'],
      ['t3', 'Fetch', 'https://www.google-analytics.com/g/collect?v=2', 'POST'],
      ['t4', 'CSPViolationReport', `${origin}/csp`, 'POST'],
    ]) {
      pipe.emit(
        'event',
        'Fetch.requestPaused',
        {
          requestId,
          resourceType,
          request: {
            url,
            method,
            headers: { 'content-type': 'application/octet-stream' },
            hasPostData: true,
            postData: 'telemetry-blob',
          },
        },
        source,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(session.pending, undefined);
    assert.equal(operation.blockedEffect, undefined);
    assert.equal(session.blockedOrigin, undefined);
    assert.equal(session.blockedResources.size, 0);
    // Real user POST still claims the single pending slot cleanly.
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: 'real-post',
        resourceType: 'Fetch',
        request: {
          url: `${origin}/submit`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          hasPostData: true,
          postData: '{"ok":true}',
        },
      },
      source,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(session.pending?.preview.url, `${origin}/submit`);
    assert.equal(operation.blockedEffect, undefined);
    // Business endpoints like POST /api/collect and GET /analytics/data.json must not be misclassified as telemetry.
    await session.dropPending();
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: 'biz-collect',
        resourceType: 'Fetch',
        request: {
          url: `${origin}/api/collect`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          hasPostData: true,
          postData: '{"itemId":42}',
        },
      },
      source,
    );
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: 'ext-analytics-get',
        resourceType: 'Fetch',
        request: {
          url: 'https://partner.example/analytics/data.json',
          method: 'GET',
          headers: {},
        },
      },
      source,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(session.pending?.preview.url, `${origin}/api/collect`);
    assert.equal(session.blockedOrigin, 'https://partner.example');
  } finally {
    session.operation = undefined;
  }
});

test('safe CORS OPTIONS preflight on an authorized site forwards without holding pending', async (t) => {
  const { browser, client, pipes, controls } = fixture(t);
  const a = client('cors');
  await a.start();
  const pipe = pipes[0];
  const session = browser.sessions.get(a.id);
  pipe.emit(
    'event',
    'Fetch.requestPaused',
    {
      requestId: 'opt-ok',
      resourceType: 'Preflight',
      request: {
        url: `${origin}/api/delete-item`,
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'DELETE',
          'Access-Control-Request-Headers': 'content-type',
        },
      },
    },
    source,
  );
  pipe.emit(
    'event',
    'Fetch.requestPaused',
    {
      requestId: 'opt-unauth',
      resourceType: 'Preflight',
      request: {
        url: 'https://other.example/api/item',
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
        },
      },
    },
    source,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(session.pending, undefined);
  assert.ok(
    pipe.calls.some(
      ({ method, params }) => method === 'Fetch.fulfillRequest' && params.requestId === 'opt-ok',
    ),
  );
  assert.ok(
    controls.some((item) => item.method === 'OPTIONS' && item.url === `${origin}/api/delete-item`),
  );
  assert.ok(
    pipe.calls.some(
      ({ method, params }) => method === 'Fetch.failRequest' && params.requestId === 'opt-unauth',
    ),
  );
  assert.equal(session.sites.has('https://other.example'), false);
});

test('blocked static resources are collected, sanitized, capped at 64, reset on navigation, and batch-granted atomically', async (t) => {
  const { browser, client, pipes } = fixture(t);
  const a = client('assets');
  await a.start();
  const pipe = pipes[0];
  const cdnA = 'https://cdn-a.example';
  const cdnB = 'https://cdn-b.example';
  // Emit valid passive resources, duplicate, secret query param, and active requests.
  for (const [requestId, resourceType, url, method] of [
    ['r1', 'Script', `${cdnA}/app.js`, 'GET'],
    ['r2', 'Script', `${cdnA}/app.js`, 'GET'], // duplicate
    ['r3', 'Stylesheet', `${cdnA}/app.css?v=2`, 'GET'],
    ['r4', 'Image', `${cdnB}/logo.png`, 'GET'],
    ['r5', 'Script', `${cdnA}/leak.js?token=secret123`, 'GET'], // sensitive query key excluded
    ['r6', 'Fetch', `${cdnA}/api/data`, 'GET'], // non-passive excluded
    ['r7', 'Document', 'https://outside.example/frame', 'GET'], // non-passive excluded, sets blockedOrigin
  ]) {
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      { requestId, resourceType, request: { url, method, headers: {} } },
      source,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = await a.call({ op: 'state' });
  assert.equal(before.blockedOrigin, 'https://outside.example');
  assert.deepEqual(before.blockedResources, [
    { origin: cdnA, url: `${cdnA}/app.js`, type: 'Script' },
    { origin: cdnA, url: `${cdnA}/app.css?v=2`, type: 'Stylesheet' },
    { origin: cdnB, url: `${cdnB}/logo.png`, type: 'Image' },
  ]);
  // Atomic validation: one mismatched origin rejects the whole batch with zero mutation.
  await assert.rejects(
    a.call({
      op: 'grant',
      scope: 'resources',
      resources: [
        { origin: cdnA, url: `${cdnA}/app.js` },
        { origin: cdnA, url: `${cdnB}/logo.png` },
      ],
    }),
    code(400, 'invalid_request'),
  );
  assert.equal((await a.call({ op: 'state' })).blockedResources.length, 3);
  // Valid batch grant adds all 3, keeps origins read-only ('resource'), clears granted items, keeps outside blockedOrigin.
  const after = await a.call({
    op: 'grant',
    scope: 'resources',
    resources: before.blockedResources.map(({ origin: itemOrigin, url }) => ({
      origin: itemOrigin,
      url,
    })),
  });
  assert.equal(after.blockedResources, undefined);
  assert.equal(after.blockedOrigin, 'https://outside.example');
  const session = browser.sessions.get(a.id);
  assert.equal(session.sites.get(cdnA), 'resource');
  assert.equal(session.sites.get(cdnB), 'resource');
  // Passive granted resource now succeeds, while active fetch on cdnA is still blocked.
  pipe.emit(
    'event',
    'Fetch.requestPaused',
    {
      requestId: 'r-ok',
      resourceType: 'Script',
      request: { url: `${cdnA}/app.js`, method: 'GET', headers: {} },
    },
    source,
  );
  pipe.emit(
    'event',
    'Fetch.requestPaused',
    {
      requestId: 'r-deny',
      resourceType: 'Fetch',
      request: { url: `${cdnA}/app.js`, method: 'GET', headers: {} },
    },
    source,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(
    pipe.calls.some(
      ({ method, params }) => method === 'Fetch.fulfillRequest' && params.requestId === 'r-ok',
    ),
  );
  assert.ok(
    pipe.calls.some(
      ({ method, params }) => method === 'Fetch.failRequest' && params.requestId === 'r-deny',
    ),
  );
  // Cap at 64 entries and reset on navigation.
  for (let i = 0; i < 70; i++) {
    pipe.emit(
      'event',
      'Fetch.requestPaused',
      {
        requestId: `cap-${i}`,
        resourceType: 'Image',
        request: { url: `${cdnB}/pic-${i}.png`, method: 'GET', headers: {} },
      },
      source,
    );
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await a.call({ op: 'state' })).blockedResources.length, 64);
  // Navigation resets blockedResources.
  await a.act({ type: 'navigate', url: `${origin}/next-page` });
  assert.equal((await a.call({ op: 'state' })).blockedResources, undefined);
  // Session supports up to 192 resource URLs and 24 sites, and rejects the 193rd / 25th atomically.
  for (let batch = 0; batch < 3; batch++) {
    const count = batch === 2 ? 61 : 64;
    const items = Array.from({ length: count }, (_, i) => ({
      origin: cdnB,
      url: `${cdnB}/batch${batch}-${i}.png`,
    }));
    await a.call({ op: 'grant', scope: 'resources', resources: items });
  }
  assert.equal(session.resourceUrls.size, 192);
  await assert.rejects(
    a.call({
      op: 'grant',
      scope: 'resources',
      resources: [{ origin: cdnB, url: `${cdnB}/overflow-193.png` }],
    }),
    code(400, 'invalid_request'),
  );
  // Currently 3 sites (origin, cdnA, cdnB); adding 21 reaches 24, 25th fails.
  for (let i = 0; i < 21; i++) {
    await a.call({ op: 'grant', origin: `https://site-${i}.example`, scope: 'site' });
  }
  assert.equal(session.sites.size, 24);
  await assert.rejects(
    a.call({ op: 'grant', origin: 'https://site-25.example', scope: 'site' }),
    code(400, 'invalid_request'),
  );
});
