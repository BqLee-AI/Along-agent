import { afterEach, describe, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Pool } from 'pg';
import { SignalHub } from '../src/db/signal-hub.js';
import { serve } from '../src/http/server.js';
import { createDesktopAgentHub, issueDesktopToken } from '../src/features/desktop/public.js';

describe('desktop outbound WebSocket upgrade (/api/v1/desktop/agent-ws)', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  async function startTestServer(validToken: string) {
    const hub = createDesktopAgentHub();
    const deviceId = '00000000-0000-4000-8000-000000000010';
    const ownerId = '00000000-0000-4000-8000-000000000001';
    let revoked = false;

    const server = serve({
      port: 0,
      deps: {
        pool: null,
        apiRateLimitEnabled: false,
        desktopHub: hub,
        authenticateDesktopToken: async (rawToken) => {
          if (revoked || rawToken !== validToken) return null;
          return { deviceId, ownerId, name: 'Test-Win11' };
        },
      },
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;
    return {
      port,
      hub,
      deviceId,
      ownerId,
      revoke: () => {
        revoked = true;
        hub.disconnectDevice(deviceId, 'revoked');
      },
    };
  }

  test('rejects missing, extension-prefix, and invalid tokens before 101 upgrade', async () => {
    const token = issueDesktopToken().raw;
    const { port } = await startTestServer(token);

    for (const headers of [
      {} as Record<string, string>,
      { Authorization: `Bearer along_ext_${'a'.repeat(43)}` },
      { Authorization: `Bearer along_dsk_${'b'.repeat(43)}` },
    ]) {
      const outcome = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/desktop/agent-ws`, {
          headers,
        } as never);
        ws.addEventListener('open', () => {
          ws.close();
          resolve('opened');
        });
        ws.addEventListener('error', () => resolve('rejected'));
        ws.addEventListener('close', () => resolve('rejected'));
      });
      expect(outcome).toBe('rejected');
    }
  });

  test('upgrades valid along_dsk_ token, relays large framed command/result, propagates human takeover, and closes on revoke', async () => {
    const token = issueDesktopToken().raw;
    const { port, hub, deviceId, ownerId, revoke } = await startTestServer(token);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/desktop/agent-ws`, {
      headers: { Authorization: `Bearer ${token}` },
    } as never);

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (e) => reject(e));
    });

    // Wait briefly for hub registration after hello.
    ws.send(
      JSON.stringify({
        type: 'hello',
        platform: 'windows',
        app_version: '0.1.0',
        capabilities: ['observe', 'input'],
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.isOnline(deviceId)).toBe(true);

    const lease = hub.acquireLease({
      deviceId,
      ownerId,
      sessionId: 'sess-ws-1',
      mode: 'turn_based',
    });
    expect(lease.ok).toBe(true);

    // Client responds to observe_request with a >70KB payload (exercises 64-bit/16-bit RFC6455 frame length).
    const bigPreview = 'A'.repeat(70_000);
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'observe_request') {
        ws.send(
          JSON.stringify({
            type: 'observe_result',
            request_id: msg.request_id,
            capture_id: 'cap-1',
            display_id: 'DISPLAY1',
            width: 1280,
            height: 720,
            scale_factor: 1,
            foreground_app: 'notepad.exe',
            foreground_title: 'Untitled',
            screenshot_base64: bigPreview,
          }),
        );
      }
    });

    const reply = await hub.dispatchCommand({
      deviceId,
      ownerId,
      sessionId: 'sess-ws-1',
      expectedGeneration: 1,
      command: { type: 'observe_request', request_id: 'obs-1' },
      timeoutMs: 3000,
    });
    expect(reply.ok).toBe(true);
    if (!reply.ok) throw new Error('expected observe reply ok');
    expect(reply.response.type).toBe('observe_result');
    if (reply.response.type === 'observe_result') {
      expect(reply.response.screenshot_base64.length).toBe(70_000);
    }

    // Client reports physical mouse takeover -> server bumps control_generation.
    ws.send(
      JSON.stringify({
        type: 'human_takeover',
        reason: 'physical_mouse_move',
        control_generation: 2,
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.getControlGeneration(deviceId)).toBe(2);

    // Revoking immediately closes the client WebSocket.
    const closedPromise = new Promise<number>((resolve) => {
      ws.addEventListener('close', (ev) => resolve(ev.code));
    });
    revoke();
    const closeCode = await closedPromise;
    expect(closeCode).toBeGreaterThanOrEqual(1000);
    expect(hub.isOnline(deviceId)).toBe(false);
  });

  test('disconnects live companion on cross-replica desktop_revoke and owner_disabled signals and leaks zero listeners', async () => {
    const token = issueDesktopToken().raw;
    const hub = createDesktopAgentHub();
    const deviceId = '00000000-0000-4000-8000-000000000020';
    const ownerId = '00000000-0000-4000-8000-000000000002';
    let deviceActive = true;

    const fakeListenClient = {
      async connect() {},
      async query() {},
      async end() {},
      on() {},
      removeAllListeners() {},
    };
    const signalHub = new SignalHub({ options: {} } as unknown as Pool, {
      isolateLocalBus: true,
      createClient: () => fakeListenClient,
    });

    const server = serve({
      port: 0,
      deps: {
        pool: null,
        apiRateLimitEnabled: false,
        desktopHub: hub,
        desktopSignalHub: signalHub,
        authenticateDesktopToken: async (rawToken) =>
          rawToken === token && deviceActive ? { deviceId, ownerId, name: 'Replica-Win11' } : null,
        verifyDesktopDeviceActive: async () => deviceActive,
      },
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/desktop/agent-ws`, {
        headers: { Authorization: `Bearer ${token}` },
      } as never);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', (e) => reject(e));
      });
      return ws;
    };

    // 1. Spurious signal while DB still says active must NOT drop a healthy socket.
    const ws1 = await connect();
    expect(signalHub.activeListenerCount).toBe(2);
    signalHub.dispatch({ k: 'desktop_revoke', owner: ownerId, device: deviceId });
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.isOnline(deviceId)).toBe(true);

    // 2. Cross-replica desktop_revoke when DB confirms revoked drops socket & unsubscribes.
    const ws1Closed = new Promise<void>((resolve) => {
      ws1.addEventListener('close', () => resolve());
    });
    deviceActive = false;
    signalHub.dispatch({ k: 'desktop_revoke', owner: ownerId, device: deviceId });
    await ws1Closed;
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.isOnline(deviceId)).toBe(false);
    expect(signalHub.activeListenerCount).toBe(0);

    // 3. Cross-replica owner_disabled drops socket & unsubscribes cleanly.
    deviceActive = true;
    const ws2 = await connect();
    expect(signalHub.activeListenerCount).toBe(2);
    const ws2Closed = new Promise<void>((resolve) => {
      ws2.addEventListener('close', () => resolve());
    });
    deviceActive = false;
    signalHub.dispatch({ k: 'owner_disabled', owner: ownerId });
    await ws2Closed;
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.isOnline(deviceId)).toBe(false);
    expect(signalHub.activeListenerCount).toBe(0);

    await signalHub.close();
  });
});
