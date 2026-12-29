import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { HttpError } from '../shared/http.mjs';
import { publicUrl } from '../egress/public-page.mjs';

export function chromiumEnvironment(home = tmpdir()) {
  // Never inherit runner authentication keys, tokens, or unrelated app config.
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    HOME: home,
    TMPDIR: home,
  };
}

async function readProc(pid, name) {
  try {
    return await readFile(`/proc/${pid}/${name}`, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
  }
}

// Each detached Chromium owns a Linux session. Scan /proc once for all live
// session IDs, including descendants that have changed process groups.
export async function readProcessUsage(leaders) {
  const trees = new Map();
  for (const leader of leaders) trees.set(leader, []);
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/u.test(pid)) continue;
    const stat = await readProc(pid, 'stat');
    if (!stat) continue;
    const [state, , , session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const tree = trees.get(Number(session));
    if (tree && state !== 'Z' && state !== 'X') tree.push(Number(pid));
  }
  const usage = new Map();
  for (const [leader, pids] of trees) {
    let memoryKiB = 0;
    try {
      for (const pid of pids) {
        const status = await readProc(pid, 'status');
        if (!status) continue;
        // Anonymous resident + swapped pages approximate private pressure
        // without counting shared Chromium libraries against every renderer.
        memoryKiB += Number(/^RssAnon:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
        memoryKiB += Number(/^VmSwap:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
      }
    } catch {
      // An unreadable tree fails closed without losing accounting for its peers.
      continue;
    }
    usage.set(leader, { count: pids.length, memoryKiB });
  }
  return usage;
}

const documentUrl = 'https://static.invalid/';
const renderMs = 5_000;
const startupMs = 15_000;
const cleanupMs = 1_000;
const cleanupFailures = new WeakMap();
const fatalCleanup = () => process.exit(1);

export async function launchChromium({ onCleanupFailure = fatalCleanup, signal } = {}) {
  signal?.throwIfAborted();
  // Validate transport before loading the container-only Chromium runtime.
  const { chromium } = await import('playwright-core');
  signal?.throwIfAborted();
  const browser = await chromium.launch({
    channel: 'chromium',
    chromiumSandbox: true,
    headless: true,
    env: chromiumEnvironment(),
    args: ['--disable-setuid-sandbox'], // Require the namespace sandbox, not a privileged helper.
    ignoreDefaultArgs: ['--disable-dev-shm-usage'],
    timeout: startupMs,
  });
  // Check Chromium's own renderer sandbox verdict before accepting input.
  // This separate boot-only context visits a trusted browser diagnostic page.
  try {
    signal?.throwIfAborted();
    const probe = await browser.newPage();
    await probe.goto('chrome://sandbox/', { waitUntil: 'load', timeout: startupMs });
    const verdict = await probe.locator('#evaluation').innerText({ timeout: startupMs });
    if (verdict !== 'You are adequately sandboxed.')
      throw new Error('Chromium renderer sandbox is not active');
    await probe.context().close();
    try {
      const cdp = await browser.newBrowserCDPSession();
      try {
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const pid = processInfo?.find((item) => item.type === 'browser')?.id;
        if (Number.isSafeInteger(pid) && pid > 0) browser.pid = pid;
      } finally {
        await cdp.detach().catch(() => {});
      }
    } catch {}
    signal?.throwIfAborted();
    cleanupFailures.set(browser, onCleanupFailure);
    return browser;
  } catch (cause) {
    await browser.close();
    if (signal?.aborted) throw signal.reason;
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
  const activeSignal = AbortSignal.any([renderSignal, closed.signal]);
  const pendingRoutes = new Set();
  const setup = browser.newContext({
    javaScriptEnabled: false,
    serviceWorkers: 'block',
    acceptDownloads: Boolean(handleDownload),
  });
  const render = async () => {
    context = await setup;
    activeSignal.throwIfAborted();
    const page = await context.newPage();
    activeSignal.throwIfAborted();
    const isDownload = Boolean(handleDownload);
    const address = isDownload ? document.url : documentUrl;
    let served = false;
    const routeRequest = async (route) => {
      activeSignal.throwIfAborted();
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
      if (handleDownload) return handleDownload(route, activeSignal);
      return route.abort();
    };
    await context.route('**/*', (route) => {
      const pending = routeRequest(route).catch((error) => {
        if (!activeSignal.aborted) throw error;
      });
      pendingRoutes.add(pending);
      return pending.finally(() => pendingRoutes.delete(pending));
    });
    activeSignal.throwIfAborted();
    await page.goto(address, { waitUntil: 'domcontentloaded', timeout: renderMs });
    activeSignal.throwIfAborted();
    return run(page, activeSignal);
  };
  const deadline = new Promise((_, reject) => {
    if (renderSignal.aborted) reject(renderSignal.reason);
    else
      renderSignal.addEventListener('abort', () => reject(renderSignal.reason), {
        once: true,
        signal: closed.signal,
      });
  });
  const work = render();
  async function cleanup() {
    closed.abort();
    // Do not admit another request until the old Chromium context is gone. If
    // Chromium stops responding, shut down the runner with all sessions.
    const onCleanupFailure = cleanupFailures.get(browser) ?? fatalCleanup;
    const watchdog = setTimeout(onCleanupFailure, cleanupMs);
    try {
      context ??= await setup.catch(() => undefined);
      await context?.close();
      await work.catch(() => {});
      await Promise.allSettled(pendingRoutes);
    } catch (error) {
      onCleanupFailure();
      throw error;
    } finally {
      clearTimeout(watchdog);
    }
  }
  return Promise.race([work, deadline]).finally(cleanup);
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
  const click = async (page, activeSignal) => {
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
    activeSignal.throwIfAborted();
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
  return withStaticPage(browser, document, signal, click, async (route, activeSignal) => {
    if (!clicked || requested || route.request().url().split('#', 1)[0] !== target)
      return route.abort();
    requested = true;
    try {
      activeSignal.throwIfAborted();
      result = await fetchDownload(target, activeSignal);
      activeSignal.throwIfAborted();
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
