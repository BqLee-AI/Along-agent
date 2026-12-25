import { describe, expect, test } from 'bun:test';
import {
  DESKTOP_TOKEN_PATTERN,
  DesktopDeviceCreateSchema,
  DesktopNormalizedCoordSchema,
} from '@along/contracts';
import { buildActionPreviewOverlay } from '../src/agent/tools/desktop-use.js';
import {
  createDesktopAgentHub,
  hashDesktopToken,
  isDesktopTokenFormat,
  issueDesktopToken,
  sanitizeDesktopAuditSummary,
} from '../src/features/desktop/public.js';
import { createApp } from '../src/http/app.js';

describe('desktop control plane (contracts, tokens, hub, HTTP scope)', () => {
  test('issues along_dsk_ tokens and rejects extension token prefix', () => {
    const issued = issueDesktopToken();
    expect(issued.raw).toMatch(DESKTOP_TOKEN_PATTERN);
    expect(issued.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(hashDesktopToken(issued.raw)).toBe(issued.hash);
    expect(isDesktopTokenFormat(issued.raw)).toBe(true);
    expect(isDesktopTokenFormat(`along_ext_${'a'.repeat(43)}`)).toBe(false);
    expect(DesktopDeviceCreateSchema.safeParse({ name: 'Win11-Workstation' }).success).toBe(true);
    expect(DesktopDeviceCreateSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(
      DesktopNormalizedCoordSchema.safeParse({ display_id: 'DISPLAY1', x_norm: 500, y_norm: 250 })
        .success,
    ).toBe(true);
    expect(
      DesktopNormalizedCoordSchema.safeParse({ display_id: 'DISPLAY1', x_norm: 1001, y_norm: 0 })
        .success,
    ).toBe(false);
  });

  test('audit summary sanitizer strips raw images and secret-like keys', () => {
    const clean = sanitizeDesktopAuditSummary({
      action: 'click',
      foreground_app: 'notepad.exe',
      x_norm: 420,
      y_norm: 310,
      screenshot: 'data:image/png;base64,AAAA',
      image_base64: 'BBBB',
      password: 'secret',
      token: 'along_dsk_xxx',
      nested: {
        ok: true,
        apiKey: 'sk-123456',
        image: 'rawbytes',
      },
    });
    expect(clean).toEqual({
      action: 'click',
      foreground_app: 'notepad.exe',
      x_norm: 420,
      y_norm: 310,
      nested: { ok: true },
    });
  });

  test('hub enforces single exclusive lease, human takeover generation bump, and unknown effect on drop', async () => {
    const hub = createDesktopAgentHub();
    const sent: string[] = [];
    let closed = false;

    hub.registerConnection({
      deviceId: 'dev-1',
      ownerId: 'owner-1',
      send: (payload) => {
        sent.push(payload);
      },
      close: () => {
        closed = true;
      },
    });

    const lease1 = hub.acquireLease({
      deviceId: 'dev-1',
      ownerId: 'owner-1',
      sessionId: 'sess-1',
      mode: 'turn_based',
    });
    expect(lease1.ok).toBe(true);
    if (!lease1.ok) throw new Error('expected lease1 ok');
    expect(lease1.controlGeneration).toBe(1);

    // Concurrent second lease on same device must fail.
    const lease2 = hub.acquireLease({
      deviceId: 'dev-1',
      ownerId: 'owner-1',
      sessionId: 'sess-2',
      mode: 'turn_based',
    });
    expect(lease2).toEqual({ ok: false, code: 'DESKTOP_DEVICE_BUSY' });

    // Overlay commands succeed only for the matching owner & active lease, and stop on human takeover.
    const preview = buildActionPreviewOverlay({
      kind: 'click',
      display_id: 'DISPLAY1',
      x_norm: 420,
      y_norm: 310,
    });
    expect(preview?.kind).toBe('pulse_ring');
    expect(
      hub.sendOverlay({
        deviceId: 'dev-1',
        ownerId: 'owner-1',
        sessionId: 'sess-1',
        primitives: [preview!],
      }),
    ).toBe(true);
    expect(sent.some((raw) => raw.includes('"type":"overlay_command"'))).toBe(true);
    expect(
      hub.sendOverlay({
        deviceId: 'dev-1',
        ownerId: 'owner-2',
        sessionId: 'sess-1',
        primitives: [{ kind: 'clear' }],
      }),
    ).toBe(false);
    expect(buildActionPreviewOverlay({ kind: 'type_text', text: 'hello' })).toBeNull();
    expect(
      buildActionPreviewOverlay({
        kind: 'drag',
        display_id: 'DISPLAY1',
        from_x_norm: 100,
        from_y_norm: 100,
        to_x_norm: 400,
        to_y_norm: 300,
      })?.kind,
    ).toBe('arrow');

    // Human takeover increments control_generation and blocks stale-generation dispatch and overlays.
    const genAfterTakeover = hub.recordHumanTakeover('dev-1', 'human_mouse_move');
    expect(genAfterTakeover).toBe(2);
    expect(
      hub.sendOverlay({
        deviceId: 'dev-1',
        ownerId: 'owner-1',
        sessionId: 'sess-1',
        primitives: [{ kind: 'clear' }],
      }),
    ).toBe(false);

    const staleAttempt = await hub.dispatchCommand({
      deviceId: 'dev-1',
      ownerId: 'owner-1',
      sessionId: 'sess-1',
      expectedGeneration: 1,
      command: { type: 'observe_request', request_id: 'req-stale' },
      timeoutMs: 1000,
    });
    expect(staleAttempt).toEqual({ ok: false, code: 'DESKTOP_CONTROL_TAKEN_OVER' });

    // Resuming at new generation dispatches; mid-flight disconnect yields TOOL_EFFECT_UNKNOWN.
    const inFlight = hub.dispatchCommand({
      deviceId: 'dev-1',
      ownerId: 'owner-1',
      sessionId: 'sess-1',
      expectedGeneration: 2,
      command: {
        type: 'action_request',
        request_id: 'req-click-1',
        control_generation: 2,
        action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 500, y_norm: 500 },
      },
      timeoutMs: 2000,
    });

    expect(sent.length).toBeGreaterThanOrEqual(1);
    hub.disconnectDevice('dev-1', 'revoked');
    expect(closed).toBe(true);

    const dropped = await inFlight;
    expect(dropped).toEqual({ ok: false, code: 'TOOL_EFFECT_UNKNOWN' });

    const afterOffline = await hub.dispatchCommand({
      deviceId: 'dev-1',
      ownerId: 'owner-1',
      sessionId: 'sess-1',
      expectedGeneration: 2,
      command: { type: 'observe_request', request_id: 'req-after-offline' },
      timeoutMs: 500,
    });
    expect(afterOffline).toEqual({ ok: false, code: 'DESKTOP_DEVICE_OFFLINE' });
  });

  test('HTTP desktop device routes reject unauthenticated and sessionless actors', async () => {
    const unauthApp = createApp({
      pool: null,
      resolveActor: async () => null,
      apiRateLimitEnabled: false,
    });
    const res401 = await unauthApp.handle(new Request('http://localhost/api/v1/desktop/devices'));
    expect(res401.status).toBe(401);

    const sessionlessApp = createApp({
      pool: null,
      resolveActor: async () => ({
        ownerId: '00000000-0000-4000-8000-000000000001',
        sessionId: null,
        displayName: 'User',
        timezoneId: null,
      }),
      apiRateLimitEnabled: false,
    });
    const res403 = await sessionlessApp.handle(
      new Request('http://localhost/api/v1/desktop/devices'),
    );
    expect(res403.status).toBe(403);
  });
});
