import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { request } from 'node:http';
import { networkInterfaces } from 'node:os';
import { postRead } from '../src/shared/http.mjs';
import { clickDownload, launchChromium, renderPage } from '../src/runner/render.mjs';

let browser;
before(async () => {
  browser = await launchChromium();
});
after(async () => {
  await browser?.close();
});

const url = 'https://page.example/from-redirect';
const render = (html) =>
  renderPage(
    browser,
    {
      url,
      contentType: 'text/html; charset=UTF-8',
      body: Buffer.from(html),
    },
    AbortSignal.timeout(5_000),
  );

test('runner verification uses an isolated container without external network interfaces', () => {
  const external = Object.values(networkInterfaces())
    .flat()
    .filter((address) => !address.internal);
  assert.deepEqual(external, []);
});

test('sandboxed Chromium renders static DOM text, not hidden text, scripts or frames', async () => {
  const result = await render(`<!doctype html>
    <title>Static &amp; public</title>
    <style>.hidden { display: none }</style>
    <link rel="stylesheet" href="https://outside.example/disabled.css">
    <script>document.title = 'SCRIPT RAN';</script>
    <body onload="document.body.textContent = 'JS RAN'">
      <p>First line</p><p class="hidden">Hidden text</p><p>Second <b>line</b></p>
      <iframe srcdoc="Inside frame"></iframe>
      <iframe src="https://outside.example/disabled"></iframe>
      <img src="file:///etc/passwd">
    </body>`);
  assert.deepEqual(result, {
    kind: 'browser_read_public_page',
    url,
    title: 'Static & public',
    text: 'First line\n\nSecond line',
    truncated: false,
  });
});

test('enforces UTF-8 byte caps and rejects an empty visible body', async () => {
  const clipped = await render(`<title>${'t'.repeat(511)}😀</title><p>${'é'.repeat(5_999)}😀</p>`);
  assert.equal(clipped.title, 't'.repeat(511));
  assert.equal(clipped.text, 'é'.repeat(5_999));
  assert.equal(clipped.truncated, true);
  await assert.rejects(render('<html><body style="display: none">not visible</body></html>'), {
    status: 422,
  });
});

test('runner socket rejects metadata through egress without exposing upstream details', async () => {
  const response = await postRead(
    '/run/along-browser/runner.sock',
    'https://169.254.169.254/private',
    AbortSignal.timeout(5_000),
  );
  assert.equal(response.statusCode, 403);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { error: 'destination_not_public' });
});

const downloadPage = 'https://page.example/reports/week';
const selected = 'https://page.example/reports/tasks.csv';
const downloadLabel = 'Download tasks';
const csv = Buffer.from('\uFEFFtitle,due\r\nReview,2026-12-01\r\n', 'utf8');

function download(html, fetchDownload) {
  return clickDownload(
    browser,
    { url: downloadPage, contentType: 'text/html; charset=UTF-8', body: Buffer.from(html) },
    downloadLabel,
    fetchDownload,
    AbortSignal.timeout(7_000),
  );
}

test('Chromium downloads the exact visible link once and yields the artifact bytes', async () => {
  for (const attribute of ['', 'download="upstream-filename.csv"']) {
    const targets = [];
    const fetchDownload = async (target) => {
      targets.push(target);
      return { url: `${selected}?final=1`, payload: csv };
    };
    const result = await download(
      `<!doctype html>
      <base href="https://outside.example/">
      <meta http-equiv="refresh" content="0;url=tasks.csv">
      <link rel="prefetch" href="tasks.csv">
      <img src="tasks.csv">
      <script>location.assign('wrong.csv');</script>
      <a hidden href="hidden.csv">Download tasks</a>
      <div style="opacity:0"><a href="transparent.csv">Download tasks</a></div>
      <a href="wrong.csv">Download tasks now</a>
      <a href="tasks.csv" ping="https://outside.example/ping" ${attribute}>
        Download <b>tasks</b><span hidden> hidden text</span>
      </a>`,
      fetchDownload,
    );
    assert.deepEqual(targets, [selected]);
    assert.deepEqual(result, { url: `${selected}?final=1`, payload: csv });
  }
});

test('Chromium uses the final document directory, not a same-origin alternate base', async () => {
  const targets = [];
  const expected = 'https://page.example/reports/weekly%20tasks.csv';
  const result = await download(
    `<!doctype html>
    <base href="/alternate/">
    <a href=" weekly tasks.csv#notes ">Download tasks</a>`,
    (target) => {
      targets.push(target);
      return { url: target, payload: csv };
    },
  );
  assert.deepEqual(targets, [expected]);
  assert.deepEqual(result, { url: expected, payload: csv });
});

test('Chromium does not dispatch a matching refresh when a visible link cannot be clicked', async () => {
  const targets = [];
  await assert.rejects(
    download(
      `<!doctype html>
      <meta http-equiv="refresh" content="0;url=tasks.csv">
      <a href="tasks.csv" style="pointer-events: none">Download tasks</a>`,
      (target) => targets.push(target),
    ),
    { status: 422, message: 'download_link_unsupported' },
  );
  assert.deepEqual(targets, []);
});

test('Chromium dispatches nothing for unclicked, ambiguous or cross-origin download links', async () => {
  const cases = [
    [
      '<meta http-equiv="refresh" content="0;url=tasks.csv"><img src="tasks.csv">' +
        '<a hidden href="tasks.csv">Download tasks</a><a href="tasks.csv">download tasks</a>',
      { status: 422, message: 'download_link_not_found' },
    ],
    [
      '<a href="tasks.csv">Download tasks</a><a href="duplicate.csv">Download tasks</a>',
      { status: 422, message: 'download_link_ambiguous' },
    ],
    [
      '<a href="https://outside.example/tasks.csv">Download tasks</a>',
      { status: 403, message: 'download_cross_origin' },
    ],
    [
      '<a href="javascript:alert(1)">Download tasks</a>',
      { status: 422, message: 'download_link_unsupported' },
    ],
    [
      '<form action="tasks.csv"><button>Download tasks</button></form>',
      { status: 422, message: 'download_link_not_found' },
    ],
  ];
  const targets = [];
  for (const [html, error] of cases)
    await assert.rejects(
      download(html, (target) => targets.push(target)),
      error,
    );
  assert.deepEqual(targets, []);
});

test('Chromium maps a selected download egress error without fetching a second link', async () => {
  const targets = [];
  const error = new Error('download_cross_origin');
  await assert.rejects(
    download('<a href="tasks.csv">Download tasks</a><a href="retry.csv">Retry</a>', (target) => {
      targets.push(target);
      throw error;
    }),
    error,
  );
  assert.deepEqual(targets, [selected]);
});

test('an aborted download drains the intercepted request and closes its context', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  let cancelled = false;
  const pending = clickDownload(
    browser,
    {
      url: downloadPage,
      contentType: 'text/html',
      body: Buffer.from('<a href="tasks.csv">Download tasks</a>'),
    },
    downloadLabel,
    async (_target, signal) => {
      started.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            cancelled = true;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    },
    AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
  );
  await Promise.race([pending, started.promise]);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(cancelled, true);
  assert.equal(browser.contexts().length, 0);
  assert.equal((await render('<p>Next tenant</p>')).text, 'Next tenant');
});

test('runner download socket validates its body and rejects a private page', async () => {
  const url = 'https://169.254.169.254/private';
  for (const [body, status, error] of [
    [{ url }, 400, 'invalid_request'],
    [{ url, label: downloadLabel }, 403, 'destination_not_public'],
  ]) {
    const payload = JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath: '/run/along-browser/runner.sock',
          path: '/download',
          method: 'POST',
          signal: AbortSignal.timeout(5_000),
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        resolve,
      );
      req.once('error', reject);
      req.end(payload);
    });
    assert.equal(response.statusCode, status);
    assert.deepEqual(await new Response(response).json(), { error });
  }
});
