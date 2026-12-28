import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Pool } from 'pg';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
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
const MAX_WS_PAYLOAD_BYTES = 6 * 1024 * 1024;

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_WS_PAYLOAD_BYTES,
  perMessageDeflate: false,
});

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

function extractBearer(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

function rawDataToUtf8(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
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

  wss.handleUpgrade(req, socket, head, (ws) => {
    let closed = false;
    let unsubOwnerDisabled: (() => void) | null = null;
    let unsubDeviceRevoke: (() => void) | null = null;

    const teardown = () => {
      closed = true;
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
      deps.desktopHub.unregisterConnection(auth.deviceId, transport);
    };

    const transport: DesktopLiveTransport = {
      deviceId: auth.deviceId,
      ownerId: auth.ownerId,
      send(payload: string) {
        if (closed || ws.readyState !== WebSocket.OPEN) throw new Error('socket closed');
        ws.send(payload);
      },
      close(code = 1000, reason = '') {
        if (closed) return;
        teardown();
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(code, reason.slice(0, 120));
          else ws.terminate();
        } catch {
          ws.terminate();
        }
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
    unsubOwnerDisabled = signalHub
      ? signalHub.subscribeOwnerDisabled(auth.ownerId, triggerAuthRecheck)
      : null;
    unsubDeviceRevoke = signalHub
      ? signalHub.subscribeDesktopDeviceRevocation(auth.ownerId, auth.deviceId, triggerAuthRecheck)
      : null;

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const msg = deps.desktopHub.handleIncomingMessage(auth.deviceId, rawDataToUtf8(data));
      if (msg?.type === 'hello') {
        void updateDesktopDeviceSeen(deps.pool, auth.ownerId, auth.deviceId, {
          appVersion: msg.app_version,
          capabilities: msg.capabilities,
        }).catch(() => undefined);
      } else if (msg?.type === 'heartbeat') {
        void updateDesktopDeviceSeen(deps.pool, auth.ownerId, auth.deviceId).catch(() => undefined);
      }
    });
    ws.on('close', teardown);
    ws.on('error', teardown);
  });

  return true;
}
