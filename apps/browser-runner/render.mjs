import { chromium } from 'playwright-core';
import { HttpError } from './http.mjs';

const documentUrl = 'https://static.invalid/';
const renderMs = 5_000;
const startupMs = 15_000;
const cleanupMs = 1_000;

export async function launchChromium() {
  const browser = await chromium.launch({
    channel: 'chromium',
    chromiumSandbox: true,
    headless: true,
    args: ['--disable-setuid-sandbox'], // Require the namespace sandbox, not a privileged helper.
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
    timeout: startupMs,
  });
  // Check Chromium's own renderer sandbox verdict before accepting input.
  // This separate boot-only context visits a trusted browser diagnostic page.
  try {
    const probe = await browser.newPage();
    await probe.goto('chrome://sandbox/', { waitUntil: 'commit', timeout: startupMs });
    const verdict = await probe.locator('#evaluation').innerText({ timeout: startupMs });
    if (verdict !== 'You are adequately sandboxed.')
      throw new Error('Chromium renderer sandbox is not active');
    await probe.close();
    return browser;
  } catch (cause) {
    await browser.close();
    throw new Error('Chromium sandbox check failed; enable unprivileged user namespaces', {
      cause,
    });
  }
}

function clip(value, byteLimit) {
  if (Buffer.byteLength(value) <= byteLimit) return value;
  const bytes = Buffer.from(value);
  let end = byteLimit;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

export async function renderPage(browser, { url, contentType, body }, signal) {
  const renderSignal = AbortSignal.any([signal, AbortSignal.timeout(renderMs)]);
  renderSignal.throwIfAborted();
  let context;
  const closed = new AbortController();
  const setup = browser.newContext({
    javaScriptEnabled: false,
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  const render = async () => {
    context = await setup;
    renderSignal.throwIfAborted();
    const page = await context.newPage();
    let served = false;
    await context.route('**/*', (route) => {
      const request = route.request();
      if (
        served ||
        request.url() !== documentUrl ||
        request.method() !== 'GET' ||
        !request.isNavigationRequest() ||
        request.frame() !== page.mainFrame()
      )
        return route.abort();
      served = true;
      // Pass only our own headers; no upstream policy can enable scripts, assets or cookies.
      return route.fulfill({
        status: 200,
        body,
        headers: {
          'content-type': contentType,
          'content-security-policy':
            "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
          'x-content-type-options': 'nosniff',
        },
      });
    });
    await page.goto(documentUrl, { waitUntil: 'domcontentloaded', timeout: renderMs });
    // This is fixed host-side DOM extraction, not page JS or user-provided code.
    return page.evaluate(() => ({
      title: document.title.trim(),
      text: document.body?.getClientRects().length ? document.body.innerText.trim() : '',
    }));
  };
  const deadline = new Promise((_, reject) => {
    renderSignal.addEventListener('abort', () => reject(renderSignal.reason), {
      once: true,
      signal: closed.signal,
    });
  });
  try {
    const extracted = await Promise.race([render(), deadline]);
    const title = clip(extracted.title, 512);
    const text = clip(extracted.text, 12_000).trimEnd();
    if (!text) throw new HttpError(422, 'empty_page');
    return {
      kind: 'browser_read_public_page',
      url,
      title,
      text,
      truncated: title !== extracted.title || text !== extracted.text,
    };
  } finally {
    closed.abort();
    // Do not admit another request until the old Chromium context is gone. If
    // Chromium stops responding, let the container restart with a clean process.
    const watchdog = setTimeout(() => process.exit(1), cleanupMs);
    try {
      context ??= await setup.catch(() => undefined);
      await context?.close();
    } finally {
      clearTimeout(watchdog);
    }
  }
}
