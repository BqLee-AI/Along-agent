import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocket, type ClientOptions, type RawData } from 'ws';
import { isPublicAddress } from '../public-address.js';
import {
  OutboundError,
  productionOutboundTransport,
  type OutboundAddressPolicy,
  type OutboundTransport,
} from './outbound-fetch.js';

const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024;
const rawUserinfoPattern = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

export interface OutboundWsTransport {
  resolve: OutboundTransport['resolve'];
  createConnection?: (options: {
    protocol: 'ws:' | 'wss:';
    host: string;
    port: number;
    address: string;
    family: number;
    servername: string | undefined;
  }) => Duplex;
}

export interface OutboundWsConnectOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  policy?: OutboundAddressPolicy;
  transport?: OutboundWsTransport;
}

export interface OutboundWsClient {
  sendText(text: string): void;
  onMessage(listener: (text: string) => void): () => void;
  onClose(listener: (info: { code: number; reason: string }) => void): () => void;
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
}

function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function wrapWsClient(
  ws: WebSocket,
  pendingMessages: string[],
): {
  client: OutboundWsClient;
  emitText: (text: string) => void;
  notifyClose: (code: number, reason: string) => void;
} {
  const messageListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(info: { code: number; reason: string }) => void>();
  let open = true;
  let closedNotified = false;

  const notifyClose = (code: number, reason: string) => {
    if (closedNotified) return;
    closedNotified = true;
    open = false;
    for (const listener of closeListeners) {
      try {
        listener({ code, reason });
      } catch {
        // Isolate listener failures on teardown.
      }
    }
    messageListeners.clear();
    closeListeners.clear();
  };

  const emitText = (text: string) => {
    if (messageListeners.size === 0) {
      // Upstream servers (e.g. OpenAI Realtime) may pipeline `session.created` in the same
      // TCP read as `101 Switching Protocols` before the caller attaches `onMessage`.
      if (pendingMessages.length < 64) pendingMessages.push(text);
      return;
    }
    for (const listener of messageListeners) {
      try {
        listener(text);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const client: OutboundWsClient = {
    sendText(text: string) {
      if (!open || ws.readyState !== WebSocket.OPEN) {
        throw new Error('outbound websocket is closed');
      }
      ws.send(text);
    },
    onMessage(listener) {
      messageListeners.add(listener);
      if (pendingMessages.length > 0) {
        const queued = pendingMessages.splice(0, pendingMessages.length);
        queueMicrotask(() => {
          if (!messageListeners.has(listener)) return;
          for (const text of queued) {
            try {
              listener(text);
            } catch {
              // Isolate subscriber errors.
            }
          }
        });
      }
      return () => {
        messageListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(code = 1000, reason = '') {
      if (!open) return;
      open = false;
      const safeReason = Buffer.from(reason, 'utf8').subarray(0, 123).toString('utf8');
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(code, safeReason);
        else ws.terminate();
      } catch {
        ws.terminate();
      }
      notifyClose(code, reason);
    },
    isOpen() {
      return open;
    },
  };

  return { client, emitText, notifyClose };
}

/**
 * SSRF-safe RFC 6455 outbound WebSocket connector sharing the exact same DNS-pinning
 * and address-policy boundary as `outboundFetchWithOptions`.
 * - Accepts `wss:` by default; `ws:` is permitted ONLY when `policy.allowHttpOrigin`
 *   explicitly approves the equivalent `http:` origin.
 * - Rejects URL userinfo, redirects, and non-public DNS answers before opening a socket.
 * - Pins TCP to the verified IP while preserving original-hostname TLS SNI/certificate checks.
 */
export async function connectOutboundWsWithOptions(
  rawUrl: string,
  options: OutboundWsConnectOptions = {},
): Promise<OutboundWsClient> {
  const transport: OutboundWsTransport = options.transport ?? productionOutboundTransport;
  const policy = options.policy;
  const timeoutMs = options.timeoutMs ?? 12_000;

  let wsUrl: URL;
  let httpUrl: URL;
  try {
    if (rawUserinfoPattern.test(rawUrl.trim())) throw new Error();
    wsUrl = new URL(rawUrl);
    if (
      !['ws:', 'wss:'].includes(wsUrl.protocol) ||
      wsUrl.username ||
      wsUrl.password ||
      wsUrl.hash
    ) {
      throw new Error();
    }
    httpUrl = new URL(rawUrl);
    httpUrl.protocol = wsUrl.protocol === 'wss:' ? 'https:' : 'http:';
  } catch {
    throw new OutboundError('invalid_endpoint');
  }

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
  if (signal.aborted) throw new OutboundError('timeout');

  const hostname = httpUrl.hostname.replace(/^\[|\]$/g, '');
  if (httpUrl.protocol === 'http:' && !policy?.allowHttpOrigin?.(httpUrl, hostname)) {
    throw new OutboundError('blocked_address');
  }

  const family = isIP(hostname);
  let records: { address: string; family: number }[];
  try {
    records = family
      ? [{ address: hostname, family }]
      : await Promise.race([
          transport.resolve(hostname),
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(new OutboundError('timeout')), {
              once: true,
            });
          }),
        ]);
  } catch (err) {
    if (err instanceof OutboundError) throw err;
    throw new OutboundError(signal.aborted ? 'timeout' : 'connection');
  }

  if (
    !records.length ||
    records.some(
      (record) =>
        !isPublicAddress(record.address) &&
        !policy?.allowNonPublicAddress?.(httpUrl, record.address),
    )
  ) {
    throw new OutboundError('blocked_address');
  }

  const destination = records[0]!;
  const isSecure = wsUrl.protocol === 'wss:';
  const port = Number(wsUrl.port || (isSecure ? 443 : 80));

  return new Promise<OutboundWsClient>((resolve, reject) => {
    let settled = false;
    let wrapped: ReturnType<typeof wrapWsClient> | null = null;
    let ws: WebSocket | null = null;
    const pendingMessages: string[] = [];

    const onAbort = () => {
      ws?.terminate();
      finish(new OutboundError('timeout'));
    };

    const finish = (err: Error | null, client?: OutboundWsClient) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(client!);
    };

    const pinnedLookup: LookupFunction = (_name, lookupOptions, callback) => {
      if (lookupOptions && typeof lookupOptions === 'object' && lookupOptions.all) {
        callback(null, [{ address: destination.address, family: destination.family }]);
        return;
      }
      callback(null, destination.address, destination.family);
    };

    const wsOptions: ClientOptions & {
      autoSelectFamily: boolean;
      lookup?: LookupFunction;
    } = {
      headers: options.headers,
      agent: false as unknown as HttpAgent,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_WS_FRAME_BYTES,
      autoSelectFamily: false,
      lookup: pinnedLookup,
    };

    if (transport.createConnection) {
      const customCreateConnection = transport.createConnection;
      const customAgent = new (isSecure ? HttpsAgent : HttpAgent)({ keepAlive: false });
      (customAgent as unknown as { createConnection: () => Duplex }).createConnection = () =>
        customCreateConnection({
          protocol: isSecure ? 'wss:' : 'ws:',
          host: hostname,
          port,
          address: destination.address,
          family: destination.family,
          servername: isSecure && family === 0 ? hostname : undefined,
        });
      wsOptions.agent = customAgent;
    }

    try {
      ws = new WebSocket(wsUrl, wsOptions);
    } catch (err) {
      finish(err instanceof Error ? err : new OutboundError('connection'));
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });

    ws.on('unexpected-response', (req, res) => {
      const status = res.statusCode ?? 0;
      res.destroy();
      req.destroy();
      if (status === 401 || status === 403) {
        finish(new OutboundError('authentication'));
      } else if (status >= 300 && status < 400) {
        finish(new OutboundError('connection'));
      } else if (status === 404 || status === 405 || status === 426 || status === 501) {
        finish(new OutboundError('unsupported'));
      } else {
        finish(new OutboundError('incompatible'));
      }
    });

    ws.on('message', (data) => {
      const text = rawDataToUtf8(data);
      if (wrapped) {
        wrapped.emitText(text);
      } else if (pendingMessages.length < 64) {
        pendingMessages.push(text);
      }
    });

    ws.on('open', () => {
      wrapped = wrapWsClient(ws, pendingMessages);
      finish(null, wrapped.client);
    });

    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8');
      if (wrapped) {
        wrapped.notifyClose(code, reason);
      } else {
        finish(new OutboundError(signal.aborted ? 'timeout' : 'connection'));
      }
    });

    ws.on('error', (err) => {
      if (!settled) {
        const message = err instanceof Error ? err.message : '';
        if (signal.aborted) {
          finish(new OutboundError('timeout'));
        } else if (message.startsWith('Invalid ') || message.startsWith('Server ')) {
          finish(new OutboundError('incompatible'));
        } else {
          finish(new OutboundError('connection'));
        }
        return;
      }
      wrapped?.notifyClose(1006, 'socket_error');
    });
  });
}
