import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isPublicAddress } from '../public-address.js';

/** Recheck authority and call enqueue synchronously before releasing the authorization locks. */
export type AuthorizeDispatch = (enqueue: () => void) => Promise<void>;

export type OutboundFailure =
  | 'invalid_endpoint'
  | 'blocked_address'
  | 'timeout'
  | 'connection'
  | 'authentication'
  | 'unsupported'
  | 'incompatible';

export class OutboundError extends Error {
  constructor(public readonly category: OutboundFailure) {
    super(category);
  }
}

export interface OutboundTransport {
  resolve: (hostname: string) => Promise<{ address: string; family: number }[]>;
  httpRequest: (
    url: URL,
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => ClientRequest;
  httpsRequest: (
    url: URL,
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => ClientRequest;
}

/**
 * Explicit opt-in policy exceptions for a specific caller (e.g. model-providers
 * local/fake-DNS deployment overrides or isolated test harnesses).
 * Default platform behavior enforces public-unicast HTTPS only; feature-specific
 * env exceptions must never leak across domains.
 */
export interface OutboundAddressPolicy {
  allowHttpOrigin?: (url: URL, hostname: string) => boolean;
  allowNonPublicAddress?: (url: URL, address: string) => boolean;
}

export interface OutboundFetchOptions {
  transport?: OutboundTransport;
  policy?: OutboundAddressPolicy;
  authorizeDispatch?: AuthorizeDispatch;
}

export const productionOutboundTransport: OutboundTransport = {
  resolve: (hostname) => lookup(hostname, { all: true, verbatim: true }),
  httpRequest,
  httpsRequest,
};

const abortError = () => new DOMException('The operation was aborted', 'AbortError');
// URL() normalizes empty userinfo (`https://@host/`) away; inspect raw string input first.
const rawUserinfoPattern = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

/**
 * Default strict public-HTTPS fetch adapter. Rejects URL userinfo, plaintext HTTP,
 * non-public DNS answers, and all redirects. Pins the TCP connection to the verified
 * IP while preserving original-hostname TLS verification.
 */
export async function outboundFetch(
  input: string | URL | Request,
  init?: RequestInit,
  authorizeDispatch?: AuthorizeDispatch,
): Promise<Response> {
  return outboundFetchWithOptions(input, init, {
    ...(authorizeDispatch ? { authorizeDispatch } : {}),
  });
}

/**
 * Shared pinned outbound fetch with explicit caller-scoped policy and transport DI.
 * Callers must never derive `policy` or `transport` from untrusted request input.
 */
export async function outboundFetchWithOptions(
  input: string | URL | Request,
  init?: RequestInit,
  options: OutboundFetchOptions = {},
): Promise<Response> {
  const transport = options.transport ?? productionOutboundTransport;
  const policy = options.policy;
  const authorizeDispatch = options.authorizeDispatch;

  let request: Request;
  let url: URL;
  try {
    if (typeof input === 'string' && rawUserinfoPattern.test(input.trim())) {
      throw new Error();
    }
    request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    url = new URL(request.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error();
    }
  } catch {
    throw new OutboundError('invalid_endpoint');
  }

  const signal = request.signal;
  if (signal.aborted) throw abortError();
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  // Plaintext HTTP exposes credentials and payloads; deny unless explicitly permitted by caller policy.
  if (url.protocol === 'http:' && !policy?.allowHttpOrigin?.(url, hostname)) {
    throw new OutboundError('blocked_address');
  }

  const family = isIP(hostname);
  let records: { address: string; family: number }[];
  let abortLookup: (() => void) | undefined;
  try {
    const aborted = Promise.withResolvers<never>();
    abortLookup = () => aborted.reject(abortError());
    signal.addEventListener('abort', abortLookup, { once: true });
    if (signal.aborted) abortLookup();
    records = await Promise.race([
      family ? Promise.resolve([{ address: hostname, family }]) : transport.resolve(hostname),
      aborted.promise,
    ]);
  } catch {
    if (signal.aborted) throw abortError();
    throw new OutboundError('connection');
  } finally {
    if (abortLookup) signal.removeEventListener('abort', abortLookup);
  }

  if (
    !records.length ||
    records.some(
      (record) =>
        !isPublicAddress(record.address) && !policy?.allowNonPublicAddress?.(url, record.address),
    )
  ) {
    throw new OutboundError('blocked_address');
  }

  const destination = records[0]!;
  if (signal.aborted) throw abortError();
  if (!authorizeDispatch) return sendRequest(request, url, transport, destination, signal);

  // Buffer any guarded request body before acquiring short authorization locks.
  let body: string | Uint8Array | undefined;
  try {
    if (request.body) {
      body =
        typeof init?.body === 'string'
          ? init.body
          : new Uint8Array(
              await new Response(
                request.body.pipeThrough(new TransformStream(), { signal }),
              ).arrayBuffer(),
            );
    }
  } catch {
    if (signal.aborted) throw abortError();
    throw new OutboundError('connection');
  }
  if (signal.aborted) throw abortError();

  const dispatchAbort = new AbortController();
  const dispatchSignal = AbortSignal.any([signal, dispatchAbort.signal]);
  let response: Promise<Response> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    // Race the authorization callback against the caller/deadline signal so a slow
    // DB lock or revoked request never stalls past the operation deadline.
    const aborted = Promise.withResolvers<never>();
    onAbort = () => {
      dispatchAbort.abort();
      aborted.reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const authPromise = authorizeDispatch(() => {
      if (dispatchSignal.aborted) throw abortError();
      response = sendRequest(request, url, transport, destination, dispatchSignal, body);
      // The network can fail while the authorization guard is still committing.
      void response.catch(() => undefined);
    });
    // Prevent an unhandled rejection if the signal aborts before authorizeDispatch settles.
    void authPromise.catch(() => undefined);
    await Promise.race([authPromise, aborted.promise]);
  } catch (error) {
    dispatchAbort.abort();
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
  if (!response) throw new OutboundError('connection');
  return response;
}

async function sendRequest(
  request: Request,
  url: URL,
  transport: OutboundTransport,
  destination: { address: string; family: number },
  signal: AbortSignal,
  serializedBody?: string | Uint8Array,
): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  try {
    let settled = false;
    let responseEnded = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        reject(error);
      } else if (!responseEnded && streamController) {
        responseEnded = true;
        streamController.error(error);
      }
    };
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      agent: false,
      autoSelectFamily: false,
      lookup: (_name, lookupOptions, callback) => {
        if (lookupOptions && typeof lookupOptions === 'object' && lookupOptions.all) {
          callback(
            null,
            [{ address: destination.address, family: destination.family }] as unknown as string,
            destination.family,
          );
          return;
        }
        callback(null, destination.address, destination.family);
      },
    };
    const req = (url.protocol === 'https:' ? transport.httpsRequest : transport.httpRequest)(
      url,
      options,
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          signal.removeEventListener('abort', abort);
          res.destroy();
          fail(new OutboundError('connection'));
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(name, item);
          else if (value !== undefined) headers.set(name, value);
        }
        const noBody =
          request.method === 'HEAD' || status === 204 || status === 205 || status === 304;
        const body = noBody
          ? null
          : new ReadableStream<Uint8Array>({
              start(controller) {
                streamController = controller;
                res.on('data', (chunk: Buffer) => {
                  if (responseEnded) return;
                  controller.enqueue(chunk);
                  if ((controller.desiredSize ?? 0) <= 0) res.pause();
                });
                res.on('end', () => {
                  if (responseEnded) return;
                  responseEnded = true;
                  signal.removeEventListener('abort', abort);
                  controller.close();
                });
                res.on('error', () => {
                  signal.removeEventListener('abort', abort);
                  fail(signal.aborted ? abortError() : new OutboundError('connection'));
                });
                res.on('close', () => {
                  if (!responseEnded) {
                    signal.removeEventListener('abort', abort);
                    fail(signal.aborted ? abortError() : new OutboundError('connection'));
                  }
                });
              },
              pull() {
                res.resume();
              },
              cancel() {
                responseEnded = true;
                signal.removeEventListener('abort', abort);
                res.destroy();
                req.destroy();
              },
            });
        if (noBody) {
          responseEnded = true;
          signal.removeEventListener('abort', abort);
          res.on('error', () => {});
          res.resume();
        }
        try {
          const response = new Response(body, { status, statusText: res.statusMessage, headers });
          settled = true;
          resolve(response);
        } catch {
          res.destroy();
          fail(new OutboundError('connection'));
        }
      },
    );
    const abort = () => {
      fail(abortError());
      req.destroy();
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    req.on('error', () => {
      signal.removeEventListener('abort', abort);
      fail(signal.aborted ? abortError() : new OutboundError('connection'));
    });
    // end(body) queues the entire prepared payload locally without awaiting socket I/O.
    if (serializedBody !== undefined) req.end(serializedBody);
    else if (!request.body) req.end();
    else {
      const reader = request.body.getReader();
      void (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!req.write(value)) {
              const drain = Promise.withResolvers<void>();
              const cleanup = () => {
                req.off('drain', onDrain);
                req.off('error', onError);
                req.off('close', onError);
              };
              const onDrain = () => {
                cleanup();
                drain.resolve();
              };
              const onError = () => {
                cleanup();
                drain.reject();
              };
              req.once('drain', onDrain);
              req.once('error', onError);
              req.once('close', onError);
              await drain.promise;
            }
          }
          req.end();
        } catch {
          fail(signal.aborted ? abortError() : new OutboundError('connection'));
          req.destroy();
        } finally {
          reader.releaseLock();
        }
      })();
      req.on('close', () => {
        void reader.cancel().catch(() => {});
      });
    }
    return await promise;
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (error instanceof OutboundError) throw error;
    throw new OutboundError('connection');
  }
}
