import { HttpError, MAX_PAGE_BYTES, RUNNER_MS, listen, postRead, readBytes } from './http.mjs';
import { publicUrl } from './public-page.mjs';
import { launchChromium, renderPage } from './render.mjs';

const browser = await launchChromium();
browser.once('disconnected', () => process.exit(1));

const egressErrors = new Map([
  [400, 'invalid_url'],
  [403, 'destination_not_public'],
  [413, 'page_too_large'],
  [415, 'unsupported_page'],
  [503, 'busy'],
  [504, 'timed_out'],
]);

await listen('/run/along-browser/runner.sock', {
  budget: RUNNER_MS,
  concurrency: 1,
  async handle(input, signal) {
    const response = await postRead('/run/along-egress/egress.sock', publicUrl(input).href, signal);
    let body;
    let url;
    let contentType;
    try {
      if (response.statusCode !== 200) {
        const code = egressErrors.get(response.statusCode);
        throw code
          ? new HttpError(response.statusCode, code)
          : new HttpError(502, 'upstream_failed');
      }
      url = response.headers['x-page-url'];
      contentType = response.headers['content-type'];
      if (
        typeof url !== 'string' ||
        typeof contentType !== 'string' ||
        publicUrl(url).href !== url
      ) {
        throw new HttpError(502, 'upstream_failed');
      }
      body = await readBytes(
        response,
        MAX_PAGE_BYTES,
        signal,
        new HttpError(413, 'page_too_large'),
      );
    } finally {
      response.on('error', () => {});
      response.destroy();
    }
    const result = await renderPage(browser, { url, contentType, body }, signal);
    return {
      headers: { 'content-type': 'application/json' },
      payload: Buffer.from(JSON.stringify(result)),
    };
  },
});
