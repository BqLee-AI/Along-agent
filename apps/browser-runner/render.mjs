import { chromium } from 'playwright-core';
import { HttpError } from './http.mjs';
import { publicUrl } from './public-page.mjs';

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
    await probe.goto('chrome://sandbox/', { waitUntil: 'load', timeout: startupMs });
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

async function withStaticPage(browser, document, renderSignal, run, handleDownload) {
  renderSignal.throwIfAborted();
  let context;
  const closed = new AbortController();
  const setup = browser.newContext({
    javaScriptEnabled: false,
    serviceWorkers: 'block',
    acceptDownloads: Boolean(handleDownload),
  });
  const render = async () => {
    context = await setup;
    renderSignal.throwIfAborted();
    const page = await context.newPage();
    const isDownload = Boolean(handleDownload);
    const address = isDownload ? document.url : documentUrl;
    let served = false;
    await context.route('**/*', async (route) => {
      const request = route.request();
      if (
        request.method() !== 'GET' ||
        !request.isNavigationRequest() ||
        request.frame() !== page.mainFrame()
      ) {
        return route.abort();
      }
      if (!served && request.url() === address) {
        served = true;
        const sandbox = isDownload ? 'sandbox allow-downloads' : 'sandbox';
        // An opaque origin makes HTTPS <a download> links take the normal
        // navigation path. Chromium downloads the intercepted attachment.
        return route.fulfill({
          status: 200,
          body: document.body,
          headers: {
            'content-type': document.contentType,
            'content-security-policy': `${sandbox}; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`,
            'x-content-type-options': 'nosniff',
          },
        });
      }
      if (handleDownload) return handleDownload(route);
      return route.abort();
    });
    await page.goto(address, { waitUntil: 'domcontentloaded', timeout: renderMs });
    return run(page, renderSignal);
  };
  const deadline = new Promise((_, reject) => {
    renderSignal.addEventListener('abort', () => reject(renderSignal.reason), {
      once: true,
      signal: closed.signal,
    });
  });
  try {
    return await Promise.race([render(), deadline]);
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

export async function renderPage(browser, document, signal) {
  const renderSignal = AbortSignal.any([signal, AbortSignal.timeout(renderMs)]);
  // Fixed host-side DOM extraction, independent of the page's script settings.
  const extracted = await withStaticPage(browser, document, renderSignal, (page) =>
    page.evaluate(() => ({
      title: document.title.trim(),
      text: document.body?.getClientRects().length ? document.body.innerText.trim() : '',
    })),
  );
  const title = clip(extracted.title, 512);
  const text = clip(extracted.text, 12_000).trimEnd();
  if (!text) throw new HttpError(422, 'empty_page');
  return {
    kind: 'browser_read_public_page',
    url: document.url,
    title,
    text,
    truncated: title !== extracted.title || text !== extracted.text,
  };
}

async function findDownloadLink(page, label, pageUrl) {
  const links = page.locator('a[href]:visible');
  const matches = await links.evaluateAll((elements, expected) => {
    const found = [];
    for (const [index, link] of elements.entries()) {
      if (!link.innerText || link.innerText.replace(/\s+/gu, ' ').trim() !== expected) continue;
      if (!link.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      found.push({
        index,
        href: link.href,
        raw: link.getAttribute('href'),
        target: link.target || document.querySelector('base[target]')?.target || '_self',
      });
      if (found.length === 2) break;
    }
    return found;
  }, label);
  if (!matches.length) throw new HttpError(422, 'download_link_not_found');
  if (matches.length !== 1) throw new HttpError(422, 'download_link_ambiguous');
  const [{ index, href, raw, target }] = matches;
  const unsupported = new HttpError(422, 'download_link_unsupported');
  if (!['_self', '_top', '_parent'].includes(target.toLowerCase())) throw unsupported;
  let url;
  try {
    // HTML links allow surrounding ASCII whitespace and spaces in a path.
    // Keep the shared URL policy for the address Chromium resolves.
    const reference = raw.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/gu, '').replaceAll(' ', '%20');
    url = publicUrl(reference, pageUrl);
    if (url.href !== publicUrl(href).href || url.href === pageUrl) throw unsupported;
  } catch {
    throw unsupported;
  }
  if (url.origin !== new URL(pageUrl).origin) throw new HttpError(403, 'download_cross_origin');
  return { link: links.nth(index), url: url.href };
}

export async function clickDownload(browser, document, label, fetchDownload, signal) {
  let target;
  let clicked = false;
  let requested = false;
  let result;
  const failure = Promise.withResolvers();
  const click = async (page) => {
    const { link, url } = await findDownloadLink(page, label, document.url);
    const session = await page.context().newCDPSession(page);
    await session.send('Page.enable');
    const { frameTree } = await session.send('Page.getFrameTree');
    session.on('Page.frameRequestedNavigation', (event) => {
      if (
        target &&
        event.frameId === frameTree.frame.id &&
        event.reason === 'anchorClick' &&
        event.disposition === 'currentTab' &&
        event.url.split('#', 1)[0] === target
      ) {
        clicked = true;
      }
    });
    signal.throwIfAborted();
    target = url;
    const [download] = await Promise.race([
      Promise.all([
        page.waitForEvent('download', { timeout: 0 }),
        link.click({ timeout: renderMs, noWaitAfter: true }).catch((error) => {
          if (error?.name === 'TimeoutError') throw new HttpError(422, 'download_link_unsupported');
          throw error;
        }),
      ]),
      failure.promise,
    ]);
    if (!result || download.url().split('#', 1)[0] !== target || (await download.failure()))
      throw new HttpError(502, 'download_failed');
    // Chromium completed the attachment. Return the original, already bounded bytes.
    return result;
  };
  return withStaticPage(browser, document, signal, click, async (route) => {
    if (!clicked || requested || route.request().url().split('#', 1)[0] !== target)
      return route.abort();
    requested = true;
    try {
      signal.throwIfAborted();
      result = await fetchDownload(target, signal);
      signal.throwIfAborted();
      await route.fulfill({
        status: 200,
        body: result.payload,
        headers: {
          'content-type': 'text/csv',
          'content-disposition': 'attachment; filename="tasks.csv"',
          'x-content-type-options': 'nosniff',
        },
      });
    } catch (error) {
      failure.reject(error);
      await route.abort().catch(() => {});
    }
  });
}
