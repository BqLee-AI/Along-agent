import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { postRead } from '../http.mjs';
import { launchChromium, renderPage } from '../render.mjs';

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
