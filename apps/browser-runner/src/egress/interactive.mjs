import { randomUUID } from 'node:crypto';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { HttpError, readBytes } from '../shared/http.mjs';
import { openPinnedHttps, publicUrl, resolvePublicAddress } from './public-page.mjs';

export const MAX_EFFECT_BYTES = 4096;
export const MAX_INTERACTIVE_DOCUMENT_BYTES = 4 * 1024 * 1024;
export const MAX_INTERACTIVE_MEDIA_BYTES = 8 * 1024 * 1024;
// Base64 of an 8 MiB payload is ~10.67 MiB; 12 MiB safely accommodates headers and JSON framing.
export const MAX_NETWORK_BYTES = 12 * 1024 * 1024;
const INTERACTIVE_ACCEPT_ENCODING = 'gzip, deflate, br';
export const safeMethods = new Set(['GET', 'HEAD']);
export const effectMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const passiveResources = new Set(['Image', 'Font', 'Stylesheet', 'Script', 'Media']);
const largeAssetResources = new Set(['Image', 'Font', 'Media']);
const preflightHeaders = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'access-control-request-headers',
  'access-control-request-method',
  'cache-control',
  'origin',
  'pragma',
  'priority',
  'referer',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'user-agent',
]);
const hopHeaders = new Set([
  'connection',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
]);
const certificateHeaders = new Set(['alt-svc', 'report-to', 'nel', 'clear-site-data']);
const refused = () => new HttpError(403, 'request_blocked');

// Retirement and the final TLS write run on the same egress event loop. A
// delayed call with an old generation fails even after a process restart.
const leaseMs = 10 * 60_000;
export function interactiveAuthority(fetchRequest = fetchInteractive) {
  const live = new Map();
  const retired = new Map();
  function prune(now) {
    for (const [id, expiry] of retired) {
      if (expiry > now) break;
      retired.delete(id);
    }
  }
  function retire(id) {
    const now = performance.now();
    prune(now);
    // The open may have timed out on its way to egress, not yet arrived.
    // Fence even an unknown session until its lease can no longer be live.
    retired.delete(id);
    retired.set(id, now + leaseMs);
    const entry = live.get(id);
    if (!entry) return;
    live.delete(id);
    clearTimeout(entry.timer);
    entry.controller.abort();
  }
  return async (input, signal, dependencies) => {
    if (input?.control === 'qualify' && Object.keys(input).length === 1) return { qualified: true };
    const sessionId = input?.sessionId;
    if (input?.control || input?.authorized === true) {
      if (typeof sessionId !== 'string' || !/^[a-f0-9-]{36}$/iu.test(sessionId)) throw refused();
      const id = sessionId.toLowerCase();
      if (input.control === 'retire') {
        retire(id);
        return { retired: sessionId };
      }
      if (input.control === 'open') {
        prune(performance.now());
        if (retired.has(id) || live.has(id) || live.size >= 64) throw refused();
        const generation = randomUUID();
        const timer = setTimeout(() => retire(id), leaseMs);
        timer.unref();
        live.set(id, { generation, timer, controller: new AbortController() });
        return { generation };
      }
      const entry = live.get(id);
      if (input.control || !entry || entry.generation !== input.generation) throw refused();
      signal = AbortSignal.any([signal, entry.controller.signal]);
    }
    return fetchRequest(input, signal, dependencies);
  };
}

// Some applications dispatch commands from a path or an action parameter
// even when Chromium issued a GET. Ordinary search text isn't a command.
const effectWord =
  /(?:^|[^a-z])(?:delete|remove|destroy|submit|send|purchase|pay|checkout|transfer|revoke|unsubscribe|logout|confirm)(?:$|[^a-z])|删除|提交|付款|转账|撤销|退订/u;
export function commandText(value) {
  return effectWord.test(value.replace(/([a-z])([A-Z])/gu, '$1-$2').toLowerCase());
}

export function commandUrl(url) {
  try {
    if (commandText(decodeURIComponent(url.pathname))) return true;
    for (const [key, value] of url.searchParams) {
      if (
        commandText(key) ||
        (/^(?:action|op|operation|cmd|command|do|intent)$/iu.test(key) && commandText(value))
      )
        return true;
    }
    return false;
  } catch {
    return true; // Cannot classify malformed path encoding as a read.
  }
}

// Keep field order and duplicates. Delimiters, newlines and bidi controls inside a
// value must not look like separate fields or visually reorder an approval.
export function formPreview(text, sensitiveKey) {
  try {
    decodeURIComponent(text);
  } catch {
    return; // URLSearchParams would silently replace malformed UTF-8.
  }
  // This is a form body, not a URL query: a leading '?' belongs to the first key.
  const entries = [...new URLSearchParams(text.startsWith('?') ? `&${text}` : text)];
  const preview = JSON.stringify(entries).replace(
    /[\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  if (preview.length > MAX_EFFECT_BYTES) return;
  return { text: preview, sensitive: entries.some(([key]) => sensitiveKey.test(key)) };
}

// The approval describes an ordinary browser request, not custom API commands.
// Reject unknown headers rather than stripping them and sending a different request.
const browserEffectHeaders = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'cookie',
  'origin',
  'pragma',
  'priority',
  'referer',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
  'upgrade-insecure-requests',
  'user-agent',
]);

export function hasPresentableEffectHeaders(headers) {
  return (
    Object.keys(headers).every((name) => browserEffectHeaders.has(name)) &&
    (headers['content-type'] === undefined ||
      /^(?:application\/(?:json|x-www-form-urlencoded)|text\/plain)(?:\s*;\s*charset=utf-8)?$/iu.test(
        headers['content-type'],
      ))
  );
}

export function resourceAllowed(method, type) {
  return safeMethods.has(method) && passiveResources.has(type);
}

export function responseByteLimit(type) {
  return largeAssetResources.has(type)
    ? MAX_INTERACTIVE_MEDIA_BYTES
    : MAX_INTERACTIVE_DOCUMENT_BYTES;
}

// Safe CORS preflights carry no body or credentials and only ask whether the
// site permits a subsequent request (which is still intercepted independently).
export function isSafeCorsPreflight(method, scope, headers, hasBody = false) {
  if (method !== 'OPTIONS' || scope !== 'site' || hasBody) return false;
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return false;
  const reqMethod = headers['access-control-request-method'];
  const reqOrigin = headers.origin;
  if (typeof reqMethod !== 'string' || typeof reqOrigin !== 'string') return false;
  const normalizedMethod = reqMethod.trim().toUpperCase();
  if (!safeMethods.has(normalizedMethod) && !effectMethods.has(normalizedMethod)) return false;
  try {
    if (publicUrl(reqOrigin).origin !== reqOrigin) return false;
  } catch {
    return false;
  }
  return Object.keys(headers).every((name) => preflightHeaders.has(name));
}

function decompressorFor(encoding) {
  if (encoding === undefined) return null;
  if (typeof encoding !== 'string') throw new HttpError(502, 'upstream_failed');
  const normalized = encoding.trim().toLowerCase();
  if (!normalized || normalized === 'identity') return null;
  if (normalized === 'gzip' || normalized === 'x-gzip')
    return () => createGunzip({ chunkSize: 16 * 1024 });
  if (normalized === 'deflate') return () => createInflate({ chunkSize: 16 * 1024 });
  if (normalized === 'br') return () => createBrotliDecompress({ chunkSize: 16 * 1024 });
  throw new HttpError(502, 'upstream_failed');
}

// Enforce both raw compressed and decompressed limits mid-stream so a small
// compression bomb is destroyed immediately without buffering the full expansion.
function readDecompressedBytes(response, decoder, limit, wireLimit, signal, tooLarge) {
  return new Promise((resolve, reject) => {
    let wireBytes = 0;
    let decodedBytes = 0;
    let wireEnded = false;
    let settled = false;
    const chunks = [];
    const finish = (error) => {
      if (settled) return;
      settled = true;
      response.off('data', onWire);
      response.off('end', onWireEnd);
      response.off('close', onWireClose);
      response.off('error', onWireError);
      decoder.off('drain', onDrain);
      decoder.off('data', onDecoded);
      decoder.off('end', onDecodedEnd);
      decoder.off('close', onDecodedClose);
      decoder.off('error', onDecodedError);
      signal.removeEventListener('abort', onAbort);
      if (error) {
        response.once('error', () => {});
        decoder.once('error', () => {});
        response.destroy();
        decoder.destroy();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, decodedBytes));
      }
    };
    const onAbort = () => finish(signal.reason);
    const onWire = (chunk) => {
      wireBytes += chunk.length;
      if (wireBytes > wireLimit) {
        finish(tooLarge);
        return;
      }
      if (!decoder.write(chunk)) response.pause();
    };
    const onDrain = () => {
      if (!settled) response.resume();
    };
    const onWireEnd = () => {
      wireEnded = true;
      decoder.end();
    };
    const onWireClose = () => {
      if (!wireEnded) finish(new HttpError(502, 'upstream_failed'));
    };
    const onWireError = () => finish(new HttpError(502, 'upstream_failed'));
    const onDecoded = (chunk) => {
      decodedBytes += chunk.length;
      if (decodedBytes > limit) {
        finish(tooLarge);
        return;
      }
      chunks.push(chunk);
    };
    const onDecodedEnd = () => finish();
    const onDecodedClose = () => finish(new HttpError(502, 'upstream_failed'));
    const onDecodedError = () => finish(new HttpError(502, 'upstream_failed'));
    if (signal.aborted) {
      decoder.destroy();
      return reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    decoder
      .on('drain', onDrain)
      .on('data', onDecoded)
      .once('end', onDecodedEnd)
      .once('close', onDecodedClose)
      .once('error', onDecodedError);
    response
      .on('data', onWire)
      .once('end', onWireEnd)
      .once('close', onWireClose)
      .once('error', onWireError);
  });
}

export function outboundHeaders(source, scope) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw refused();
  // Even an Accept or Range value may be chosen by the page. An exact public
  // resource grant authorizes no page-supplied headers.
  if (scope === 'resource')
    return { accept: '*/*', 'accept-encoding': INTERACTIVE_ACCEPT_ENCODING };
  const result = Object.create(null);
  let size = 0;
  for (const [key, value] of Object.entries(source)) {
    const name = key.toLowerCase();
    if (hopHeaders.has(name)) continue;
    if (
      typeof value !== 'string' ||
      (size += Buffer.byteLength(name) + Buffer.byteLength(value)) > 8192
    )
      throw refused();
    validateHeaderName(name);
    validateHeaderValue(name, value);
    result[name] = value;
  }
  result['accept-encoding'] = INTERACTIVE_ACCEPT_ENCODING;
  return result;
}

export async function fetchInteractive(
  input,
  signal,
  { resolve, open = openPinnedHttps, deploymentBlocked } = {},
) {
  if (!input || typeof input !== 'object' || typeof input.url !== 'string') throw refused();
  const { url: raw, origin, method, type, scope, body, authorized } = input;
  const url = publicUrl(raw);
  if (url.origin !== origin || (scope !== 'site' && scope !== 'resource')) throw refused();
  const headers = outboundHeaders(input.headers, scope);
  const safe = safeMethods.has(method);
  const preflight =
    authorized !== true && isSafeCorsPreflight(method, scope, headers, body !== undefined);
  const readOnly = safe || preflight;
  const effect = !readOnly || authorized === true || (!preflight && commandUrl(url));
  const dispatchDeadline = input.dispatchDeadline;
  if (
    effect &&
    (!Number.isSafeInteger(dispatchDeadline) ||
      dispatchDeadline <= Date.now() ||
      dispatchDeadline > Date.now() + 2_000)
  )
    throw refused();
  if (
    (scope === 'resource' && (effect || !resourceAllowed(method, type))) ||
    (!readOnly && !effectMethods.has(method)) ||
    (effect && authorized !== true) ||
    (readOnly && body !== undefined)
  )
    throw refused();
  let bytes;
  if (effect && !hasPresentableEffectHeaders(headers)) throw refused();
  if (!readOnly) {
    if (typeof body !== 'string' || body.length > 4 * Math.ceil(MAX_EFFECT_BYTES / 3))
      throw refused();
    bytes = Buffer.from(body, 'base64');
    if (bytes.length > MAX_EFFECT_BYTES || bytes.toString('base64') !== body) throw refused();
    headers['content-length'] = String(bytes.length);
  }
  const pin = await resolvePublicAddress(url, signal, resolve, deploymentBlocked);
  signal.throwIfAborted();
  const response = await open(url, pin, signal, {
    method,
    headers,
    body: bytes,
    effect,
    dispatchDeadline,
  });
  try {
    const status = response.statusCode;
    if (status < 200 || status > 599) throw new HttpError(502, 'upstream_failed');
    const createDecoder = decompressorFor(response.headers['content-encoding']);
    const limit = responseByteLimit(type);
    const tooLarge = new HttpError(413, 'page_too_large');
    const bodyless = method === 'HEAD' || status === 204 || status === 304;
    let payload;
    if (bodyless || !createDecoder) {
      if (!bodyless && Number(response.headers['content-length']) > limit) throw tooLarge;
      payload = await readBytes(response, limit, signal, tooLarge);
    } else {
      // Allow small framing overhead so an exact-limit incompressible payload succeeds
      // while still cutting off pathological compressed wire streams early.
      const wireLimit = limit + 64 * 1024;
      if (Number(response.headers['content-length']) > wireLimit) throw tooLarge;
      payload = await readDecompressedBytes(
        response,
        createDecoder(),
        limit,
        wireLimit,
        signal,
        tooLarge,
      );
    }
    const resultHeaders = [];
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
      const name = response.rawHeaders[i].toLowerCase();
      if (
        hopHeaders.has(name) ||
        certificateHeaders.has(name) ||
        name === 'content-encoding' ||
        (scope === 'resource' && (name === 'set-cookie' || name === 'www-authenticate'))
      )
        continue;
      resultHeaders.push({ name, value: response.rawHeaders[i + 1] });
    }
    // Return one HTTP exchange. Chromium itself handles any redirect and pauses the next hop.
    return { status, headers: resultHeaders, body: payload.toString('base64') };
  } finally {
    response.on('error', () => {});
    response.destroy();
  }
}
