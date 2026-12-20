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
