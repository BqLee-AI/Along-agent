import { createHash, randomUUID } from 'node:crypto';
import { HttpError, MAX_DOWNLOAD_BYTES } from '../../shared/http.mjs';
import { publicUrl } from '../../egress/public-page.mjs';
import {
  commandUrl,
  effectMethods,
  formPreview,
  hasPresentableEffectHeaders,
  isSafeCorsPreflight,
  MAX_EFFECT_BYTES,
  outboundHeaders,
  resourceAllowed,
  safeMethods,
} from '../../egress/interactive.mjs';
import {
  clip,
  isTelemetryRequest,
  maxBlockedResources,
  maxOutbound,
  maxOutboundQueue,
  maxRequests,
  maxTransfer,
  resourceTypes,
  secretKey,
  toPlaywrightHeaders,
  visibleUrl,
} from './protocol.mjs';

export function sanitizeDownloadName(raw) {
  const safe = [...clip(raw, 160)]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return ch === '/' || ch === '\\' || code < 0x20 || code === 0x7f ? '_' : ch;
    })
    .join('')
    .trim();
  return !safe || safe === '.' || safe === '..' ? 'download' : safe;
}

function parseAttachmentFilename(disposition, fallbackUrl) {
  const star = /filename\*\s*=\s*(?:utf-8''|UTF-8'')([^;\s]+)/u.exec(disposition);
  if (star) {
    try {
      return sanitizeDownloadName(decodeURIComponent(star[1]));
    } catch {}
  }
  const quoted = /filename\s*=\s*"([^"]+)"/iu.exec(disposition);
  if (quoted) return sanitizeDownloadName(quoted[1]);
  const bare = /filename\s*=\s*([^;\s]+)/iu.exec(disposition);
  if (bare) return sanitizeDownloadName(bare[1]);
  try {
    const seg = new URL(fallbackUrl).pathname.split('/').pop();
    if (seg) return sanitizeDownloadName(seg);
  } catch {}
  return 'download';
}

function effectBody(postBuffer, headers) {
  const bytes = postBuffer ?? Buffer.alloc(0);
  if (bytes.length > MAX_EFFECT_BYTES) return;
  if (!bytes.length) return { bytes, display: { text: '', sensitive: false } };
  const ct = headers['content-type']?.toLowerCase().split(';', 1)[0];
  if (
    !['application/json', 'text/plain', 'application/x-www-form-urlencoded'].includes(ct) ||
    /charset\s*=\s*(?!utf-8\b)/iu.test(headers['content-type'])
  )
    return;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return;
  }
  if (ct === 'application/x-www-form-urlencoded') {
    const display = formPreview(text, secretKey);
    return display && { bytes, display };
  }
  return text.length <= MAX_EFFECT_BYTES
    ? { bytes, display: { text, sensitive: secretKey.test(text) } }
    : undefined;
}

function acquireOutbound(session, signal) {
  signal.throwIfAborted();
  if (session.sentBytes > maxTransfer) throw new HttpError(429, 'network_budget_exhausted');
  if (session.outbound < maxOutbound)
    return (session.outbound++, session.bump(), Promise.resolve());
  if (session.outboundQueue.length >= maxOutboundQueue)
    throw new HttpError(429, 'network_budget_exhausted');
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve: () => (signal.removeEventListener('abort', onAbort), resolve()),
    };
    const onAbort = () => {
      const i = session.outboundQueue.indexOf(waiter);
      if (i !== -1) session.outboundQueue.splice(i, 1);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    session.outboundQueue.push(waiter);
    session.bump();
  });
}

export async function forwardRoute(session, route, input, signal) {
  await acquireOutbound(session, signal);
  try {
    signal.throwIfAborted();
    if (session.sentBytes > maxTransfer) throw new HttpError(429, 'network_budget_exhausted');
    const result = await session.browser.exchange(input, signal);
    const body = Buffer.from(result.body, 'base64');
    session.sentBytes += body.byteLength;
    signal.throwIfAborted();
    const headers = toPlaywrightHeaders(result.headers);

    if (result.status >= 300 && result.status < 400 && headers.location) {
      let next;
      try {
        next = publicUrl(headers.location, input.url);
      } catch {
        await route.abort('blockedbyclient').catch(() => {});
        return result.status;
      }
      const allowed =
        session.sites.get(next.origin) === 'site' ||
        (session.resourceUrls.has(next.href) && resourceAllowed('GET', input.type));
      if (!allowed) {
        if (!session.blockedOrigin || input.type === 'Document')
          session.blockedOrigin = next.origin;
        session.bump();
        await route.abort('blockedbyclient').catch(() => {});
        return result.status;
      }
      if (
        input.type === 'Document' &&
        session.operation?.acceptsDownload &&
        !session.operation.download &&
        [301, 302, 303].includes(result.status) &&
        !commandUrl(next)
      ) {
        const hopHeaders = { ...input.headers };
        delete hopHeaders['content-type'];
        delete hopHeaders['content-length'];
        const hop = await session.browser.exchange(
          {
            url: next.href,
            origin: next.origin,
            scope: session.sites.get(next.origin) === 'site' ? 'site' : 'resource',
            method: 'GET',
            type: 'Document',
            headers: hopHeaders,
          },
          signal,
        );
        const hopBody = Buffer.from(hop.body, 'base64');
        session.sentBytes += hopBody.byteLength;
        const hopResHeaders = toPlaywrightHeaders(hop.headers);
        const hopDisp = hopResHeaders['content-disposition'] ?? '';
        if (hop.status >= 200 && hop.status < 300 && /\battachment\b/iu.test(hopDisp)) {
          session.operation.download =
            hopBody.byteLength > MAX_DOWNLOAD_BYTES
              ? { done: true, error: 'download_too_large' }
              : {
                  done: true,
                  artifact: {
                    name: parseAttachmentFilename(hopDisp, next.href),
                    bytesBase64: hopBody.toString('base64'),
                  },
                };
          session.bump();
          if (session.operation?.tab) session.operation.tab.loading = false;
          await route
            .fulfill({
              status: 200,
              headers: {
                'content-type': 'application/octet-stream',
                'content-disposition': 'attachment; filename="download"',
              },
              body: Buffer.alloc(0),
            })
            .catch(() => {});
          return result.status;
        }
      }
    }

    // Capture Content-Disposition: attachment responses directly from egress bytes (race-free).
    const disposition = headers['content-disposition'] ?? '';
    if (
      result.status >= 200 &&
      result.status < 300 &&
      input.type === 'Document' &&
      /\battachment\b/iu.test(disposition) &&
      session.operation?.acceptsDownload &&
      !session.operation.download
    ) {
      session.operation.download =
        body.byteLength > MAX_DOWNLOAD_BYTES
          ? { done: true, error: 'download_too_large' }
          : {
              done: true,
              artifact: {
                name: parseAttachmentFilename(disposition, input.url),
                bytesBase64: body.toString('base64'),
              },
            };
      session.bump();
      if (session.operation?.tab) session.operation.tab.loading = false;
      await route
        .fulfill({
          status: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': 'attachment; filename="download"',
          },
          body: Buffer.alloc(0),
        })
        .catch(() => {});
      return result.status;
    }

    await route.fulfill({
      status: result.status,
      headers,
      body: body.byteLength ? body : undefined,
    });
    return result.status;
  } finally {
    const next = session.outboundQueue.shift();
    if (next) next.resolve();
    else session.outbound--;
    session.bump();
  }
}

export async function handleSessionRoute(session, route) {
  const fail = () => route.abort('blockedbyclient').catch(() => {});
  if (
    session.ended.signal.aborted ||
    ++session.requests > maxRequests ||
    session.sentBytes > maxTransfer
  )
    return fail();
  const request = route.request();
  let url;
  try {
    url = publicUrl(request.url());
  } catch {
    return fail();
  }
  const type = resourceTypes[request.resourceType()] ?? 'Other';
  const method = request.method().toUpperCase();
  if (isTelemetryRequest(url, type, method)) return fail();

  const scope =
    session.sites.get(url.origin) === 'site'
      ? 'site'
      : session.resourceUrls.has(url.href)
        ? 'resource'
        : undefined;
  let frame = null;
  try {
    frame = request.frame();
  } catch {}
  const tab = frame?.page?.() ? session.byPage.get(frame.page()) : undefined;
  const isMain = Boolean(tab && frame === tab.page.mainFrame());

  if (!scope || (scope === 'resource' && !resourceAllowed(method, type))) {
    if (
      !scope &&
      tab === session.active &&
      resourceAllowed(method, type) &&
      ![...url.searchParams.keys()].some((k) => secretKey.test(k)) &&
      !session.blockedResources.has(url.href) &&
      session.blockedResources.size < maxBlockedResources
    ) {
      session.blockedResources.set(url.href, { origin: url.origin, url: url.href, type });
    }
    if (!session.blockedOrigin || type === 'Document') session.blockedOrigin = url.origin;
    if (isMain && type === 'Document') tab.loading = false;
    session.bump();
    return fail();
  }

  if (isMain && type === 'Document') {
    tab.loading = true;
    if (tab === session.active) session.blockedResources.clear();
  }

  const rawHeaders = { ...request.headers() };
  if (scope === 'site' && !rawHeaders.cookie) {
    try {
      const cookies = await session.context.cookies?.(url.href);
      if (cookies?.length)
        rawHeaders.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    } catch {}
  }

  let headers;
  try {
    headers = outboundHeaders(rawHeaders, scope);
  } catch {
    return fail();
  }

  const input = { url: url.href, origin: url.origin, scope, method, type, headers };
  const readMethod = safeMethods.has(method);
  const postBuffer = request.postDataBuffer?.() ?? null;
  if (
    isSafeCorsPreflight(method, scope, headers, Boolean(postBuffer?.length)) ||
    (readMethod && !session.operation?.commandControl && !commandUrl(url))
  ) {
    return forwardRoute(session, route, input, session.signal(AbortSignal.timeout(8000))).catch(
      fail,
    );
  }

  if (
    (!readMethod && !effectMethods.has(method)) ||
    scope !== 'site' ||
    !session.operation ||
    session.pending ||
    tab !== session.operation.tab ||
    tab !== session.active ||
    session.operation.releasing ||
    (session.mode === 'human' && (!isMain || url.origin !== session.origin()))
  )
    return fail();

  const body = effectBody(postBuffer, headers);
  const previewUrl = session.mode === 'human' ? url.href : visibleUrl(url.href, true);
  if (
    !body ||
    !hasPresentableEffectHeaders(headers) ||
    !previewUrl ||
    (session.mode === 'model' && body.display.sensitive)
  ) {
    session.operation.blockedEffect = true;
    session.bump();
    return fail();
  }

  if (!readMethod) input.body = body.bytes.toString('base64');
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        method,
        url: input.url,
        body: input.body,
        headers: Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
      }),
    )
    .digest('hex');
  session.pending = {
    preview: {
      requestId: randomUUID(),
      digest,
      method,
      url: previewUrl,
      body: body.display.text,
    },
    route,
    tab,
    input,
    epoch: session.epoch,
    mode: session.mode,
  };
  session.bump();
}
