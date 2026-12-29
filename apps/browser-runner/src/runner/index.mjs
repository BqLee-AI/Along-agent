import {
  DOWNLOAD_MS,
  HttpError,
  MAX_DOWNLOAD_BYTES,
  MAX_PAGE_BYTES,
  RUNNER_MS,
  listen,
  postDownload,
  postInteractive,
  postRead,
  readBytes,
} from '../shared/http.mjs';
import { publicUrl } from '../egress/public-page.mjs';
import { runnerTransport } from '../shared/auth.mjs';
import { clickDownload, launchChromium, renderPage } from './render.mjs';
import { InteractiveBrowser } from './interactive/index.mjs';
import { MAX_NETWORK_BYTES } from '../egress/interactive.mjs';

// Validate before loading Playwright and keep the signing key out of all child environments.
const { endpoint, authenticate } = runnerTransport(process.env);
delete process.env.BROWSER_RUNNER_AUTH_SECRET;
const browser = await launchChromium({ onCleanupFailure: () => shutdown(1) });

const egressSocket = '/run/along-egress/egress.sock';

const egressErrors = new Map([
  [400, 'invalid_url'],
  [403, 'destination_not_public'],
  [413, 'page_too_large'],
  [415, 'unsupported_page'],
  [503, 'busy'],
  [504, 'timed_out'],
]);

async function downloadError(response, signal) {
  const status = response.statusCode;
  if (status === 413) return new HttpError(status, 'download_too_large');
  if (status === 415) return new HttpError(status, 'unsupported_download');
  if (status === 403 || status === 502) {
    const bytes = await readBytes(response, 1024, signal, new HttpError(502, 'upstream_failed'));
    let code;
    try {
      code = JSON.parse(bytes.toString('utf8'))?.error;
    } catch {
      throw new HttpError(502, 'upstream_failed');
    }
    if (
      (status === 403 && ['destination_not_public', 'download_cross_origin'].includes(code)) ||
      (status === 502 && code === 'redirect_failed')
    ) {
      return new HttpError(status, code);
    }
    return new HttpError(502, 'upstream_failed');
  }
  const code = egressErrors.get(status);
  return code ? new HttpError(status, code) : new HttpError(502, 'upstream_failed');
}

async function receive(response, signal, pageUrl) {
  const download = pageUrl !== undefined;
  try {
    if (response.statusCode !== 200) {
      if (download) throw await downloadError(response, signal);
      const code = egressErrors.get(response.statusCode);
      throw code ? new HttpError(response.statusCode, code) : new HttpError(502, 'upstream_failed');
    }
    const url = response.headers[download ? 'x-download-url' : 'x-page-url'];
    const contentType = response.headers['content-type'];
    if (typeof url !== 'string' || typeof contentType !== 'string')
      throw new HttpError(502, 'upstream_failed');
    const parsed = publicUrl(url);
    if (parsed.href !== url || (download && parsed.origin !== new URL(pageUrl).origin))
      throw new HttpError(502, 'upstream_failed');
    if (download && contentType !== 'text/csv') throw new HttpError(415, 'unsupported_download');
    const body = await readBytes(
      response,
      download ? MAX_DOWNLOAD_BYTES : MAX_PAGE_BYTES,
      signal,
      new HttpError(413, download ? 'download_too_large' : 'page_too_large'),
    );
    return { url, contentType, body };
  } finally {
    response.on('error', () => {});
    response.destroy();
  }
}

async function fetchPage(input, signal) {
  const response = await postRead(egressSocket, publicUrl(input).href, signal);
  return receive(response, signal);
}

const interaction = new InteractiveBrowser(async (input, signal) => {
  const response = await postInteractive(egressSocket, input, signal);
  try {
    if (response.statusCode !== 200) {
      throw new HttpError(
        response.statusCode,
        egressErrors.get(response.statusCode) ?? 'upstream_failed',
      );
    }
    const payload = await readBytes(
      response,
      MAX_NETWORK_BYTES,
      signal,
      new HttpError(413, 'page_too_large'),
    );
    return JSON.parse(payload);
  } finally {
    response.on('error', () => {});
    response.destroy();
  }
});

let stopping = false;
let server;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  server?.close();
  server?.closeAllConnections();
  // A stuck static Chromium cannot be allowed to hang container shutdown.
  setTimeout(() => process.exit(1), 9_000).unref();
  void Promise.allSettled([interaction.close(), browser.close()]).then((results) =>
    process.exit(results.some((result) => result.status === 'rejected') ? 1 : code),
  );
}
process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));
browser.once('disconnected', () => shutdown(1));

server = await listen(endpoint, {
  authenticate,
  budget: RUNNER_MS,
  concurrency: 1,
  async handle(input, signal) {
    const result = await renderPage(browser, await fetchPage(input, signal), signal);
    return {
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from(JSON.stringify(result)),
    };
  },
  download: {
    field: 'label',
    budget: DOWNLOAD_MS,
    async handle(input, label, signal) {
      label = label.replace(/\s+/gu, ' ').trim();
      if (!label || Buffer.byteLength(label) > 512) throw new HttpError(400, 'invalid_request');
      const document = await fetchPage(input, signal);
      const result = await clickDownload(
        browser,
        document,
        label,
        async (target, signal) => {
          const response = await postDownload(egressSocket, target, document.url, signal);
          const { url, body } = await receive(response, signal, document.url);
          return { url, payload: body };
        },
        signal,
      );
      return {
        headers: {
          'content-type': 'text/csv',
          'x-page-url': document.url,
          'x-download-url': result.url,
        },
        payload: result.payload,
      };
    },
  },
  interactive: {
    budget: RUNNER_MS,
    operationBudget: (body) =>
      body?.op === 'act' && body?.action?.type === 'wait_for_user' ? 290_000 : undefined,
    // Long private waits must not exhaust the slots for control and retirement.
    concurrency: 24,
    // Accommodate batch resource grants of up to 64 full-length URLs, matching API body limits.
    limit: 256 * 1024,
    handle: (input, signal, ownerId) => interaction.handle(input, signal, ownerId),
  },
});
