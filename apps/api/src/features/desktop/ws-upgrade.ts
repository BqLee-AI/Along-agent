import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Pool } from 'pg';
import { getSignalHub, type SignalHub } from '../../db/signal-hub.js';
import {
  authenticateDesktopToken,
  isDesktopDeviceActive,
  isDesktopTokenFormat,
  updateDesktopDeviceSeen,
  type DesktopTokenAuthenticator,
} from './devices.js';
import type { DesktopAgentHub, DesktopLiveTransport } from './hub.js';

export const DESKTOP_AGENT_WS_PATH = '/api/v1/desktop/agent-ws';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 6 * 1024 * 1024;

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`,
    );
  } catch {
    // Ignore broken pipe while rejecting upgrade.
  }
  socket.destroy();
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeCloseFrame(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason.slice(0, 120), 'utf8');
  const body = Buffer.allocUnsafe(2 + reasonBuf.length);
  body.writeUInt16BE(code, 0);
  reasonBuf.copy(body, 2);
  return encodeWsFrame(0x8, body);
}

function extractBearer(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

export interface DesktopWsUpgradeDeps {
  pool: Pool | null;
  desktopHub: DesktopAgentHub;
  authenticate?: DesktopTokenAuthenticator;
  signalHub?: SignalHub;
  verifyDeviceActive?: (ownerId: string, deviceId: string) => Promise<boolean>;
}

/**
 * RFC 6455 WebSocket upgrade handler for outbound Windows companion agents.
 * Authenticates `along_dsk_` credentials BEFORE writing HTTP 101 so invalid,
 * revoked, or extension-scoped tokens never establish a socket.
 */
export async function handleDesktopAgentWsUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: DesktopWsUpgradeDeps,
): Promise<boolean> {
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (pathname !== DESKTOP_AGENT_WS_PATH) return false;

  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
    rejectUpgrade(socket, 400, 'Bad Request');
    return true;
  }

  const token = extractBearer(req);
  if (!token) {
    rejectUpgrade(socket, 401, 'Unauthorized');
    return true;
  }
  if (!isDesktopTokenFormat(token)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return true;
  }

  const auth = deps.authenticate
    ? await deps.authenticate(token)
    : await authenticateDesktopToken(deps.pool, token);
  if (!auth) {
    rejectUpgrade(socket, 401, 'Unauthorized');
    return true;
  }

  const accept = createHash('sha1').update(`${key.trim()}${WS_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'),
  );

  let closed = false;
  const transport: DesktopLiveTransport = {
    deviceId: auth.deviceId,
    ownerId: auth.ownerId,
    send(payload: string) {
      if (closed || socket.destroyed) throw new Error('socket closed');
      socket.write(encodeWsFrame(0x1, Buffer.from(payload, 'utf8')));
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      try {
        if (!socket.destroyed) socket.write(encodeCloseFrame(code, reason));
      } catch {
        // Ignore write error during teardown.
      }
      socket.end();
      socket.destroy();
    },
  };

  deps.desktopHub.registerConnection(transport);
  void updateDesktopDeviceSeen(deps.pool, auth.ownerId, auth.deviceId).catch(() => undefined);

  // Subscribe to cross-replica revocation and owner deactivation signals so a live
  // companion socket drops promptly even when revocation commits on another replica.
  const signalHub = deps.signalHub ?? (deps.pool ? getSignalHub(deps.pool) : null);
  let checkingAuth = false;
  let recheckQueued = false;
  const triggerAuthRecheck = () => {
    if (closed) return;
    if (checkingAuth) {
      recheckQueued = true;
      return;
    }
    checkingAuth = true;
    void (async () => {
      try {
        do {
          recheckQueued = false;
          const active = deps.verifyDeviceActive
            ? await deps.verifyDeviceActive(auth.ownerId, auth.deviceId)
            : await isDesktopDeviceActive(deps.pool, auth.ownerId, auth.deviceId);
          if (closed) return;
          if (!active) {
            deps.desktopHub.disconnectDevice(auth.deviceId, 'revoked');
            return;
          }
        } while (recheckQueued && !closed);
      } catch {
        // Transient DB failure should not spuriously disconnect a healthy companion.
      } finally {
        checkingAuth = false;
      }
    })();
  };
  let unsubOwnerDisabled: (() => void) | null = signalHub
    ? signalHub.subscribeOwnerDisabled(auth.ownerId, triggerAuthRecheck)
    : null;
  let unsubDeviceRevoke: (() => void) | null = signalHub
    ? signalHub.subscribeDesktopDeviceRevocation(auth.ownerId, auth.deviceId, triggerAuthRecheck)
    : null;

  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragmentedChunks: Buffer[] | null = null;
  let fragmentedSize = 0;

  function teardown() {
    if (!closed) closed = true;
    if (unsubOwnerDisabled) {
      const fn = unsubOwnerDisabled;
      unsubOwnerDisabled = null;
      fn();
    }
    if (unsubDeviceRevoke) {
      const fn = unsubDeviceRevoke;
      unsubDeviceRevoke = null;
      fn();
    }
    deps.desktopHub.unregisterConnection(auth!.deviceId, transport);
  }

  function processFrames() {
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (!masked) {
        // RFC 6455 §5.1: client-to-server frames MUST be masked.
        transport.close(1002, 'unmasked client frame');
        return;
      }
      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          transport.close(1009, 'frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        transport.close(1009, 'frame too large');
        return;
      }
      const frameEnd = offset + 4 + payloadLen;
      if (buffer.length < frameEnd) return;

      const maskKey = buffer.subarray(offset, offset + 4);
      const rawPayload = Buffer.from(buffer.subarray(offset + 4, frameEnd));
      for (let i = 0; i < rawPayload.length; i++) {
        rawPayload[i] = rawPayload[i]! ^ maskKey[i & 3]!;
      }
      buffer = buffer.subarray(frameEnd);

      if (opcode === 0x8) {
        transport.close(1000, 'client close');
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!socket.destroyed) socket.write(encodeWsFrame(0xa, rawPayload));
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }
      if (opcode === 0x1 || opcode === 0x0) {
        if (opcode === 0x1 && !fin) {
          fragmentedChunks = [rawPayload];
          fragmentedSize = rawPayload.length;
          continue;
        }
        let messageBuf: Buffer;
        if (opcode === 0x0) {
          if (!fragmentedChunks) {
            transport.close(1002, 'unexpected continuation');
            return;
          }
          fragmentedSize += rawPayload.length;
          if (fragmentedSize > MAX_WS_PAYLOAD_BYTES) {
            transport.close(1009, 'message too large');
            return;
          }
          fragmentedChunks.push(rawPayload);
          if (!fin) continue;
          messageBuf = Buffer.concat(fragmentedChunks);
          fragmentedChunks = null;
          fragmentedSize = 0;
        } else {
          messageBuf = rawPayload;
        }

        const msg = deps.desktopHub.handleIncomingMessage(
          auth!.deviceId,
          messageBuf.toString('utf8'),
        );
        if (msg?.type === 'hello') {
          void updateDesktopDeviceSeen(deps.pool, auth!.ownerId, auth!.deviceId, {
            appVersion: msg.app_version,
            capabilities: msg.capabilities,
          }).catch(() => undefined);
        } else if (msg?.type === 'heartbeat') {
          void updateDesktopDeviceSeen(deps.pool, auth!.ownerId, auth!.deviceId).catch(
            () => undefined,
          );
        }
      }
    }
  }

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    processFrames();
  });
  socket.on('close', teardown);
  socket.on('end', teardown);
  socket.on('error', teardown);

  if (buffer.length > 0) processFrames();
  return true;
}
