import { createHash, randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { isIP } from 'node:net';
import type { RequestOptions } from 'node:http';
import { isPublicAddress } from '../public-address.js';
import {
  OutboundError,
  productionOutboundTransport,
  type OutboundAddressPolicy,
  type OutboundTransport,
} from './outbound-fetch.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 16 * 1024 * 1024;
const rawUserinfoPattern = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

export interface OutboundWsConnectOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  policy?: OutboundAddressPolicy;
  transport?: OutboundTransport;
}

export interface OutboundWsClient {
  sendText(text: string): void;
  onMessage(listener: (text: string) => void): () => void;
  onClose(listener: (info: { code: number; reason: string }) => void): () => void;
  close(code?: number, reason?: string): void;
  isOpen(): boolean;
}

/** Encode a single masked client-to-server RFC 6455 frame (opcodes: 0x1 text, 0x8 close, 0xA pong). */
function encodeMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const mask = randomBytes(4);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2 + 4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4 + 4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(10 + 4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, masked]);
}

function createSocketWsClient(socket: Duplex, initialHead: Buffer): OutboundWsClient {
  const messageListeners = new Set<(text: string) => void>();
  const closeListeners = new Set<(info: { code: number; reason: string }) => void>();
  const pendingMessages: string[] = [];
  let open = true;
  let closedNotified = false;
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let fragmentOpcode: number | null = null;
  let fragmentChunks: Buffer[] = [];
  let fragmentBytes = 0;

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

  const emitText = (payload: Buffer) => {
    const text = payload.toString('utf8');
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

  const processBuffer = () => {
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          socket.destroy();
          notifyClose(1009, 'message_too_big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > MAX_WS_FRAME_BYTES) {
        socket.destroy();
        notifyClose(1009, 'message_too_big');
        return;
      }
      const maskBytes = masked ? 4 : 0;
      if (buffer.length < offset + maskBytes + payloadLen) return;

      let payload: Buffer;
      if (masked) {
        const maskKey = buffer.subarray(offset, offset + 4);
        const raw = buffer.subarray(offset + 4, offset + 4 + payloadLen);
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = raw[i]! ^ maskKey[i & 3]!;
        }
      } else {
        payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      }
      buffer = buffer.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (open) {
          try {
            socket.write(encodeMaskedClientFrame(0x8, payload.subarray(0, 2)));
          } catch {
            // Ignore write errors during peer close.
          }
        }
        socket.end();
        notifyClose(code, reason);
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (open) {
          try {
            socket.write(encodeMaskedClientFrame(0xa, payload));
          } catch {
            // Ignore write errors.
          }
        }
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          emitText(payload);
        } else {
          fragmentOpcode = opcode;
          fragmentChunks = [payload];
          fragmentBytes = payload.length;
        }
        continue;
      }
      if (opcode === 0x0 && fragmentOpcode !== null) {
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_WS_FRAME_BYTES) {
          socket.destroy();
          notifyClose(1009, 'message_too_big');
          return;
        }
        fragmentChunks.push(payload);
        if (fin) {
          const assembled = Buffer.concat(fragmentChunks);
          fragmentOpcode = null;
          fragmentChunks = [];
          fragmentBytes = 0;
          emitText(assembled);
        }
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  socket.on('error', () => {
    notifyClose(1006, 'socket_error');
  });
  socket.on('close', () => {
    notifyClose(1006, 'socket_closed');
  });

  if (initialHead.length > 0) {
    buffer = Buffer.from(initialHead);
    queueMicrotask(() => processBuffer());
  }

  return {
    sendText(text: string) {
      if (!open) throw new Error('outbound websocket is closed');
      socket.write(encodeMaskedClientFrame(0x1, Buffer.from(text, 'utf8')));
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
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      try {
        socket.write(encodeMaskedClientFrame(0x8, body));
      } catch {
        // Ignore write error while closing.
      }
      socket.end();
      notifyClose(code, reason);
    },
    isOpen() {
      return open;
    },
  };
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
  const transport = options.transport ?? productionOutboundTransport;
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
  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

  return new Promise<OutboundWsClient>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, client?: OutboundWsClient) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(client!);
    };

    const reqOptions: RequestOptions & { autoSelectFamily: boolean } = {
      method: 'GET',
      headers: {
        ...(options.headers ?? {}),
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': wsKey,
        'Sec-WebSocket-Version': '13',
      },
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

    const req = (httpUrl.protocol === 'https:' ? transport.httpsRequest : transport.httpRequest)(
      httpUrl,
      reqOptions,
      (res) => {
        const status = res.statusCode ?? 0;
        res.destroy();
        if (status === 401 || status === 403) {
          finish(new OutboundError('authentication'));
        } else if (status >= 300 && status < 400) {
          finish(new OutboundError('connection'));
        } else if (status === 404 || status === 405 || status === 426 || status === 501) {
          finish(new OutboundError('unsupported'));
        } else {
          finish(new OutboundError('incompatible'));
        }
      },
    );

    const onAbort = () => {
      req.destroy();
      finish(new OutboundError('timeout'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    req.on('upgrade', (res, socket, head) => {
      const accept = res.headers['sec-websocket-accept'];
      if (accept !== expectedAccept) {
        socket.destroy();
        finish(new OutboundError('incompatible'));
        return;
      }
      finish(null, createSocketWsClient(socket, head));
    });

    req.on('error', () => {
      finish(new OutboundError(signal.aborted ? 'timeout' : 'connection'));
    });

    req.end();
  });
}
