import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import test from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { BrowserPipe } from '../browser-pipe.mjs';
import { InteractiveBrowser } from '../interactive.mjs';
import { fetchInteractive, interactiveAuthority } from '../interactive-egress.mjs';

const source = 'https://site.example';
const cdn = 'https://cdn.example';
const outside = 'https://other.example';
const text = ['order,total\r\n', '184,9\r\n'].join('');
const timeout = () => AbortSignal.timeout(12_000);

function fixture(t, serve, instrument) {
  const launch =
    instrument &&
    (async (signal, onSpawn) => {
      const pipe = await BrowserPipe.launch(signal, onSpawn);
      const send = pipe.send.bind(pipe);
      pipe.send = (method, params, session, signal) =>
        instrument(send, method, params, session, signal);
      return pipe;
    });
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
    { launch },
  );
  t.after(() => browser.close());
  const sessionId = randomUUID();
  const call = (input, signal = timeout()) =>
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
    const snapshot = (await act('observe')).result;
    const element = snapshot.elements.find((item) => item.name === name);
    assert.ok(element, `Expected ${name} on ${JSON.stringify(snapshot)}`);
    return element.ref;
  };
  return { requests, call, act, ref };
}

const code = (status, message) => (error) => error.status === status && error.message === message;

for (const [name, path] of [
  ['Continue', '/operation?action=deleteOrder&id=42'],
  ['Remove order', '/operation?id=42'],
]) {
  test(
    `a same-site GET command (${name}) stays held until exact release and is not replayed`,
    { timeout: 20_000 },
    async (t) => {
      const { requests, call, act, ref } = fixture(t, () => ({
        body: `<a href="${path}">${name}</a>`,
      }));
      await call({ op: 'start', url: source });
      const { pending } = await act('click', { ref: await ref(name) });
      assert.equal(pending.method, 'GET');
      assert.equal(pending.url, `${source}${path}`);
      const count = () => requests.filter(({ url }) => url === pending.url).length;
      assert.equal(count(), 0);
      const release = { op: 'release', requestId: pending.requestId, digest: pending.digest };
      await call(release);
      assert.equal(count(), 1);
      await assert.rejects(call(release));
      assert.equal(count(), 1);
    },
  );
}

function page(url) {
  switch (url.pathname) {
    case '/':
      return {
        body: `<!doctype html><title>Order desk</title>
      <main><h1>Orders</h1><button id="show">Show order</button><section id="panel"></section></main>
      <a href="/next">Same-site next</a><a href="/jump">Redirect elsewhere</a>
      <button id="popup">Open external popup</button><button id="internal">Open internal popup</button>
      <script>
        document.querySelector('#show').onclick = async () => {
          const number = await fetch('/order-number').then(r => r.text());
          document.querySelector('#panel').innerHTML = '<form method="post" action="/submit">' +
            '<label>Delivery <select name="delivery"><option disabled selected>Choose a delivery</option>' +
            '<option value="late">Next shift</option><option value="immediate">Current shift</option></select></label>' +
            '<label>Note <input name="note"></label><button>Send order ' + number + '</button></form>';
        };
        document.querySelector('#popup').onclick = () => open('${outside}/popup');
        document.querySelector('#internal').onclick = () => open('/next');
        fetch('${outside}/background');
        try { new WebSocket('wss://site.example/no-websocket'); } catch {}
        navigator.serviceWorker?.register('/no-worker.js').catch(() => {});
      </script>
      <iframe src="${outside}/iframe"></iframe>`,
      };
    case '/order-number':
      return { type: 'text/plain', body: '184' };
    case '/next':
      return { body: '<!doctype html><title>Order details</title><h1>Result</h1>' };
    case '/jump':
      return { status: 302, headers: { location: `${outside}/destination` } };
    case '/submit':
      return { status: 303, headers: { location: '/download' } };
    case '/download':
      return {
        type: 'text/csv',
        headers: { 'content-disposition': 'attachment; filename="orders.csv"' },
        body: text,
      };
    default:
      return { status: 404 };
  }
}

test(
  'real isolated Chromium renders dynamic controls and delivers only the original approved browser download',
  { timeout: 30_000 },
  async (t) => {
    assert.deepEqual(
      Object.values(networkInterfaces())
        .flat()
        .filter((address) => !address.internal),
      [],
    );
    const { requests, call, act, ref } = fixture(t, page);
    const start = await call({ op: 'start', url: source });
    assert.equal(start.origin, source);
    const show = await ref('Show order');
    await act('click', { ref: show });
    await assert.rejects(act('click', { ref: show }), code(409, 'stale_element'));
    assert.equal(requests.filter(({ url }) => url === `${source}/order-number`).length, 1);
    const { result: snapshot } = await act('observe');
    const delivery = snapshot.elements.find(
      ({ role, name }) => role === 'combobox' && name.startsWith('Delivery'),
    );
    assert.deepEqual(delivery?.options, ['Next shift', 'Current shift']);
    await act('select', { ref: delivery.ref, value: delivery.options[1] });
    await act('fill', { ref: await ref('Note'), value: 'synthetic evidence' });
    const clickSubmit = () =>
      ref('Send order 184').then((element) => act('click', { ref: element }));
    const { pending } = await clickSubmit();
    assert.equal(pending.method, 'POST');
    assert.equal(pending.url, `${source}/submit`);
    assert.deepEqual(JSON.parse(pending.body), [
      ['delivery', 'immediate'],
      ['note', 'synthetic evidence'],
    ]);
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
    await assert.rejects(
      call({ op: 'release', requestId: pending.requestId, digest: '0'.repeat(64) }),
      code(409, 'request_not_pending'),
    );
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
    const { artifact, result } = await call({
      op: 'release',
      requestId: pending.requestId,
      digest: pending.digest,
    });
    assert.deepEqual(result, { kind: 'released', status: 303 });
    assert.deepEqual(artifact, {
      name: 'orders.csv',
      bytesBase64: Buffer.from(text).toString('base64'),
    });
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
    assert.equal(
      requests.find(({ method }) => method === 'POST').body.toString(),
      'delivery=immediate&note=synthetic+evidence',
    );
    await assert.rejects(
      call({ op: 'release', requestId: pending.requestId, digest: pending.digest }),
      code(409, 'request_not_pending'),
    );
    assert.equal(requests.filter(({ url }) => url === `${source}/download`).length, 1);
    assert.ok(!requests.some(({ url }) => !url.startsWith(source) || url.includes('/no-')));
  },
);

test(
  'real Chromium blocks first popup, redirect and iframe requests until the matching site grant',
  { timeout: 30_000 },
  async (t) => {
    const { requests, call, act, ref } = fixture(t, (url, request) =>
      url.origin === outside
        ? { body: '<!doctype html><title>External destination</title><p>Allowed externally</p>' }
        : page(url, request),
    );
    const initial = await call({ op: 'start', url: source });
    assert.equal(initial.blockedOrigin, outside);
    const original = (await act('tabs')).result.tabs[0].tab;
    const popup = await act('click', { ref: await ref('Open external popup') });
    assert.equal(popup.blockedOrigin, outside);
    assert.ok(!requests.some(({ url }) => url.startsWith(outside)));
    const blocked = (await act('tabs')).result.tabs.find(({ tab }) => tab !== original);
    assert.ok(blocked);
    await act('close_tab', { tab: blocked.tab });
    await act('click', { ref: await ref('Open internal popup') });
    const internal = (await act('tabs')).result.tabs.find(({ tab }) => tab !== original);
    assert.ok(internal);
    await act('switch_tab', { tab: internal.tab });
    assert.equal((await act('observe')).result.title, 'Order details');
    await act('switch_tab', { tab: original });
    const redirect = await act('click', { ref: await ref('Redirect elsewhere') });
    assert.equal(redirect.blockedOrigin, outside);
    assert.ok(!requests.some(({ url }) => url.startsWith(outside)));
    await call({
      op: 'grant',
      origin: outside,
      scope: 'resource',
      resourceUrl: `${outside}/destination`,
    });
    assert.equal((await act('navigate', { url: `${outside}/destination` })).blockedOrigin, outside);
    await call({ op: 'grant', origin: outside, scope: 'site' });
    await act('navigate', { url: `${outside}/destination` });
    assert.equal((await act('observe', { screenshot: true })).result.title, 'External destination');
    assert.equal(requests.filter(({ url }) => url === `${outside}/destination`).length, 1);
  },
);

test(
  'a native target=_blank link intercepts its original document exactly once, before any egress',
  { timeout: 20_000 },
  async (t) => {
    const { requests, call, act, ref } = fixture(t, (url) => ({
      body:
        url.pathname === '/bundle'
          ? '<!doctype html><title>Bundle</title><h1>Bundle details</h1>'
          : `<!doctype html><title>Choices</title>
        <a target="_blank" href="/bundle?plan=Plan Blue">Open bundle</a>
        <a target="_blank" href="${outside}/never-outbound">Open unapproved destination</a>`,
    }));
    await call({ op: 'start', url: source });
    const original = (await act('tabs')).result.tabs[0].tab;
    await act('click', { ref: await ref('Open bundle') });
    const opened = (await act('tabs')).result.tabs.find(({ tab }) => tab !== original);
    assert.equal(opened?.url, `${source}/bundle`);
    await act('switch_tab', { tab: opened.tab });
    assert.equal((await act('observe')).result.title, 'Bundle');
    assert.deepEqual(
      requests
        .filter(({ url }) => new URL(url).pathname === '/bundle')
        .map(({ url, method }) => [method, url]),
      [['GET', `${source}/bundle?plan=Plan%20Blue`]],
    );
    await act('close_tab', { tab: opened.tab });
    const refused = await act('click', { ref: await ref('Open unapproved destination') });
    assert.equal(refused.blockedOrigin, outside);
    assert.ok(!requests.some(({ url }) => new URL(url).origin === outside));
  },
);

test(
  'a resource grant loads a passive script but not a document or active request from the same host',
  { timeout: 20_000 },
  async (t) => {
    const { requests, call, act } = fixture(t, (url) =>
      url.origin === cdn
        ? {
            type: 'text/javascript',
            body: 'document.querySelector("h1").textContent = "Asset loaded"',
          }
        : {
            body: `<!doctype html><title>Asset policy</title><h1>Asset blocked</h1>
      <iframe src="${cdn}/iframe"></iframe>
      <script src="${cdn}/asset.js"></script>
      <img src="${cdn}/asset.js?private=not-approved"><img src="${cdn}/other.png">
      <script>fetch('${cdn}/fetch').catch(() => {});</script>`,
          },
    );
    await call({ op: 'start', url: source });
    assert.match((await act('observe')).result.text, /Asset blocked/);
    assert.equal(requests.filter(({ url }) => url.startsWith(cdn)).length, 0);
    await call({ op: 'grant', origin: cdn, scope: 'resource', resourceUrl: `${cdn}/asset.js` });
    await act('navigate', { url: `${source}/again` });
    assert.match((await act('observe')).result.text, /Asset loaded/);
    assert.deepEqual(
      requests.filter(({ url }) => url.startsWith(cdn)).map(({ url }) => url),
      [`${cdn}/asset.js`],
    );
  },
);

test(
  'human takeover retains the page, isolates credentials, and resumes one waiting model generation',
  { timeout: 30_000 },
  async (t) => {
    const { requests, call, act } = fixture(t, (url) =>
      url.pathname === '/login-submit'
        ? {
            status: 200,
            body: '<!doctype html><title>Account ready</title><p>Account ready</p>',
            headers: { 'set-cookie': 'member=synthetic; Path=/; HttpOnly; Secure' },
          }
        : url.pathname === '/member'
          ? { body: '<!doctype html><title>Member page</title><p>Member page</p>' }
          : {
              body: `<!doctype html><title>Sign in</title><form action="/login-submit?state=private-state" method="post">
      <input aria-label="Password" name="password" type="password" style="position:absolute; left:20px; top:50px; width:200px; height:30px">
      <input type="hidden" name="scope" value="member">
      <button style="position:absolute; left:20px; top:100px">Sign in</button></form>`,
            },
    );
    await call({ op: 'start', url: source });
    const wait = act('wait_for_user');
    const takeover = await call({ op: 'takeover' });
    assert.equal(takeover.state, 'human');
    const { generation, origin } = takeover;
    assert.ok(Number.isSafeInteger(generation) && generation > 0);
    assert.equal(Buffer.from(takeover.image, 'base64').subarray(1, 4).toString(), 'PNG');
    await assert.rejects(act('observe'), code(409, 'human_control_active'));
    const human = (input) => call({ op: 'human', input, generation, origin });
    const enter = { type: 'key', key: 'Enter' };
    await assert.rejects(
      call({ op: 'human', input: enter, generation: generation + 1, origin }),
      code(409, 'stale_human_generation'),
    );
    await assert.rejects(
      call({ op: 'human', input: enter, generation, origin: outside }),
      code(409, 'stale_human_origin'),
    );
    await human({ type: 'click', x: 100 / 1279, y: 63 / 799 });
    const privateText = 'synthetic-opaque-password';
    await human({ type: 'text', text: privateText });
    const { pending } = await human(enter);
    assert.equal(pending.url, `${source}/login-submit?state=private-state`);
    assert.deepEqual(JSON.parse(pending.body), [
      ['password', privateText],
      ['scope', 'member'],
    ]);
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
    await assert.rejects(
      call({ op: 'deny', requestId: pending.requestId }),
      code(409, 'request_not_pending'),
    );
    await assert.rejects(
      call({ op: 'deny', requestId: pending.requestId, digest: '0'.repeat(64), human: true }),
      code(409, 'request_not_pending'),
    );
    const approval = { op: 'release', requestId: pending.requestId, digest: pending.digest };
    await assert.rejects(call(approval), code(409, 'request_not_pending'));
    const released = await call({ ...approval, human: true });
    assert.equal(released.state, 'human');
    assert.ok(!JSON.stringify(released).includes(privateText));
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 1);
    await assert.rejects(
      call({ op: 'return', generation: generation + 1 }),
      code(409, 'stale_human_generation'),
    );
    const returned = await call({ op: 'return', generation });
    assert.equal(returned.state, 'model');
    assert.equal(returned.image, undefined);
    assert.deepEqual(await wait, { state: 'model', origin: source, result: { kind: 'action' } });
    const { result } = await act('observe', { screenshot: true });
    assert.equal(result.title, 'Account ready');
    assert.equal(result.screenshot, undefined);
    assert.ok(!JSON.stringify(result).includes(privateText));
    await act('navigate', { url: `${source}/member` });
    assert.equal(
      requests.find(({ url }) => url === `${source}/member`).headers.cookie,
      'member=synthetic',
    );
    assert.equal((await act('observe')).result.title, 'Member page');
  },
);

test(
  'a frozen request cannot hand off a browser whose preceding input has not settled',
  { timeout: 20_000 },
  async (t) => {
    const acknowledged = Promise.withResolvers();
    const settle = Promise.withResolvers();
    t.after(settle.resolve);
    const { requests, call, ref } = fixture(
      t,
      () => ({
        body: `<button id="send">Store</button>
      <script>send.onclick = () => fetch('/write', {method:'POST', body:'plain text'}).catch(() => {});</script>`,
      }),
      async (send, method, params, session, signal) => {
        const result = await send(method, params, session, signal);
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
          acknowledged.resolve(signal);
          await settle.promise;
        }
        return result;
      },
    );
    await call({ op: 'start', url: source });
    const caller = new AbortController();
    const refId = await ref('Store');
    const held = await call({ op: 'act', action: { type: 'click', ref: refId } }, caller.signal);
    assert.ok(held.pending);
    const execution = await acknowledged.promise;
    caller.abort();
    assert.equal(execution.aborted, false);
    await assert.rejects(call({ op: 'takeover' }), code(409, 'browser_busy'));
    const before = await call({ op: 'state' });
    assert.equal(before.state, 'model');
    assert.equal(before.image, undefined);
    assert.equal(before.pending, undefined);
    assert.ok(!requests.some(({ method }) => method === 'POST'));
    settle.resolve();
    await new Promise(setImmediate);
    const after = await call({ op: 'takeover' });
    assert.equal(after.state, 'human');
    assert.ok(after.image);
  },
);

test(
  'private input and same-document routing are not observable after handback',
  { timeout: 20_000 },
  async (t) => {
    const marker = 'synthetic-human-only-string';
    const editableMarker = 'stored-editable-text';
    let pageRenderedInput = false;
    const { call, act } = fixture(
      t,
      (url) => ({
        body:
          url.pathname === '/public'
            ? '<!doctype html><title>Public destination</title><h1>Ready for the model</h1>'
            : `<!doctype html><title>Account entry</title>
      <div id="entry" contenteditable role="textbox" aria-label="Human editing"
          style="position:absolute; left:20px; top:50px; width:400px; min-height:30px; background:#eee">
        <span id="stored" role="button">${editableMarker}</span>
      </div>
      <button aria-labelledby="stored">Visible action</button>
      <p id="echo"></p>
      <script>entry.oninput = () => {
        document.title = entry.textContent;
        echo.textContent = entry.textContent;
        history.replaceState({}, '', '/private/' + encodeURIComponent(entry.textContent.trim()));
      };</script>`,
      }),
      async (send, method, params, session, signal) => {
        const response = await send(method, params, session, signal);
        if (method === 'Input.insertText') {
          const { result } = await send(
            'Runtime.evaluate',
            {
              expression:
                '[location.pathname, document.title, document.querySelector("#echo").textContent]',
              returnByValue: true,
            },
            session,
            signal,
          );
          pageRenderedInput =
            result.value[0].startsWith('/private/') &&
            result.value.every((part) => part.includes(marker));
        }
        return response;
      },
    );
    await call({ op: 'start', url: source });
    const pre = (await act('observe')).result;
    assert.ok(pre.elements.some(({ name }) => name === 'Visible action'));
    assert.ok(!JSON.stringify(pre).includes(editableMarker));
    const { generation, origin } = await call({ op: 'takeover' });
    const human = (input) => call({ op: 'human', generation, origin, input });
    await human({ type: 'click', x: 210 / 1279, y: 60 / 799 });
    await human({ type: 'text', text: marker });
    assert.ok(pageRenderedInput);
    const returned = await call({ op: 'return', generation });
    assert.equal(returned.state, 'model');
    await assert.rejects(act('observe', { screenshot: true }), code(409, 'private_view_active'));
    await assert.rejects(act('press', { key: 'Enter' }), code(409, 'private_view_active'));
    const { tabs } = (await act('tabs')).result;
    assert.equal(tabs[0].url, source);
    assert.equal(tabs[0].title, '');
    assert.ok(!JSON.stringify(tabs).includes(marker));
    await act('navigate', { url: `${source}/public` });
    assert.equal((await act('observe')).result.title, 'Public destination');
  },
);

test(
  'observation withholds pixels if the document changes during the screenshot',
  { timeout: 20_000 },
  async (t) => {
    let changeOnCapture = true;
    const { call, act } = fixture(
      t,
      () => ({ body: '<!doctype html><title>Changing page</title><h1>Public heading</h1>' }),
      async (send, method, params, session, signal) => {
        if (method === 'Page.captureScreenshot' && changeOnCapture) {
          changeOnCapture = false;
          await send(
            'Runtime.evaluate',
            {
              expression: `document.body.insertAdjacentHTML('beforeend', '<p>Verify you are human</p>')`,
            },
            session,
            signal,
          );
        }
        return send(method, params, session, signal);
      },
    );
    await call({ op: 'start', url: source });
    const { result } = await act('observe', { screenshot: true });
    assert.match(result.text, /Public heading/);
    assert.equal(result.screenshot, undefined);
    assert.equal(changeOnCapture, false);
  },
);

test(
  'model screenshots have a smaller response cap than private viewport screenshots',
  { timeout: 20_000 },
  async (t) => {
    const { call, act } = fixture(t, (url) => ({
      body:
        url.pathname === '/noise'
          ? `<!doctype html><canvas id="noise" width="1240" height="760"></canvas><script>
        const ctx = document.querySelector('#noise').getContext('2d');
        const image = ctx.createImageData(1240,760);
        let state = 123456789;
        function color() {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          return state & 255;
        }
        for (let i = 0; i < image.data.length; i += 4) {
          image.data[i] = color(); image.data[i+1] = color(); image.data[i+2] = color(); image.data[i+3] = 255;
        }
        ctx.putImageData(image, 0, 0);
      </script>`
          : '<!doctype html><title>Small screenshot</title><h1>Small screenshot</h1>',
    }));
    await call({ op: 'start', url: source });
    assert.ok((await act('observe', { screenshot: true })).result.screenshot);
    await act('navigate', { url: `${source}/noise` });
    const noisy = (await act('observe', { screenshot: true })).result;
    if (noisy.screenshot) {
      assert.ok(Buffer.byteLength(noisy.screenshot, 'base64') <= 800 * 1024);
    }
    const { image } = await call({ op: 'takeover' });
    if (image) assert.ok(Buffer.byteLength(image, 'base64') <= 1024 * 1024);
  },
);

test(
  'close makes held requests, waiters, and the original session non-reusable',
  { timeout: 30_000 },
  async (t) => {
    const { requests, call, act, ref } = fixture(t, () => ({
      body: `<button id="send">Store</button>
    <script>send.onclick = () => fetch('/write', {method:'POST', body:'plain text'});</script>`,
    }));
    await call({ op: 'start', url: source });
    const { pending } = await act('click', { ref: await ref('Store') });
    await call({ op: 'deny', requestId: pending.requestId });
    const { pending: second } = await act('click', { ref: await ref('Store') });
    const waiter = assert.rejects(act('wait_for_user'), code(410, 'browser_session_lost'));
    await call({ op: 'close' });
    await waiter;
    await assert.rejects(
      call({ op: 'release', requestId: second.requestId, digest: second.digest }),
      code(410, 'browser_session_lost'),
    );
    await assert.rejects(call({ op: 'start', url: source }), code(409, 'browser_already_started'));
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
  },
);

test(
  'real Chromium decodes gzip/br assets, suppresses telemetry beacons, forwards CORS preflights, and batch-grants blocked static resources without elevating to site access',
  { timeout: 30_000 },
  async (t) => {
    const { requests, call, act, ref } = fixture(t, (url, request) => {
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
      if (url.origin === outside && url.pathname === '/cors-submit') {
        if (request.method === 'OPTIONS') {
          return {
            status: 204,
            type: 'text/plain',
            headers: {
              'access-control-allow-origin': source,
              'access-control-allow-methods': 'POST, OPTIONS',
              'access-control-allow-headers': 'content-type',
            },
          };
        }
        return {
          status: 200,
          type: 'application/json',
          headers: { 'access-control-allow-origin': source },
          body: '{"ok":true}',
        };
      }
      const html = gzipSync(
        Buffer.from(`<!doctype html><title>Compressed SPA</title>
        <link rel="stylesheet" href="${cdn}/theme.css">
        <p id="status">CDN blocked</p>
        <script src="${cdn}/bundle.js"></script>
        <button id="go">Submit now</button>
        <script src="${cdn}/bundle.js"></script>
        <script>
          navigator.sendBeacon('/ping-beacon', 'metric=1');
          document.querySelector('#go').onclick = () => {
            navigator.sendBeacon('/ping-click', 'click=1');
            fetch('${outside}/cors-submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{"ok":true}',
            }).catch(() => {});
          };
        </script>`),
      );
      return {
        type: 'text/html; charset=utf-8',
        headers: { 'content-encoding': 'gzip', 'content-length': String(html.length) },
        body: html,
      };
    });
    const started = await call({ op: 'start', url: source });
    assert.equal(started.pending, undefined);
    const sorted = [...(started.blockedResources ?? [])].sort((a, b) => a.url.localeCompare(b.url));
    assert.deepEqual(sorted, [
      { origin: cdn, url: `${cdn}/bundle.js`, type: 'Script' },
      { origin: cdn, url: `${cdn}/theme.css`, type: 'Stylesheet' },
    ]);
    assert.match((await act('observe')).result.text, /CDN blocked/);
    const granted = await call({
      op: 'grant',
      scope: 'resources',
      resources: started.blockedResources.map(({ origin: itemOrigin, url }) => ({
        origin: itemOrigin,
        url,
      })),
    });
    assert.equal(granted.blockedResources, undefined);
    await act('navigate', { url: `${source}/reloaded` });
    assert.match((await act('observe')).result.text, /CDN script ok/);
    // CDN remains read-only passive resource scope, never elevated to site navigation.
    assert.equal((await act('navigate', { url: `${cdn}/bundle.js` })).blockedOrigin, cdn);
    // Grant outside as site so CORS preflight OPTIONS forwards while real POST stays frozen.
    await call({ op: 'grant', origin: outside, scope: 'site' });
    const { pending } = await act('click', { ref: await ref('Submit now') });
    assert.equal(pending.method, 'POST');
    assert.equal(pending.url, `${outside}/cors-submit`);
    assert.equal(pending.body, '{"ok":true}');
    assert.ok(
      requests.some(({ method, url }) => method === 'OPTIONS' && url === `${outside}/cors-submit`),
    );
    assert.equal(requests.filter(({ method }) => method === 'POST').length, 0);
    assert.ok(!requests.some(({ url }) => url.includes('/ping-')));
  },
);
