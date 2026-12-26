import { describe, expect, test } from 'bun:test';
import type { DesktopAgentMessage, DesktopServerMessage } from '@along/contracts';
import { DesktopCompanionAgent, DesktopWsClient } from '../src/agent-client.js';
import type { DesktopDriver, DriverEvent, ForegroundWindowInfo } from '../src/driver.js';
import { DesktopOverlayController } from '../src/overlay.js';
import type { DisplayGeometry } from '../src/safety.js';

function createFakeDriver() {
  let listener: ((ev: DriverEvent) => void) | null = null;
  let armed = false;
  let foreground: ForegroundWindowInfo = {
    process: 'notepad.exe',
    title: 'Untitled - Notepad',
    privilege: 'standard',
  };
  const displays: DisplayGeometry[] = [
    { display_id: 'DISPLAY1', primary: true, x: 0, y: 0, width: 1920, height: 1080, scale: 1 },
  ];
  const executed: string[] = [];

  const driver: DesktopDriver = {
    async start() {},
    async stop() {},
    onEvent(fn) {
      listener = fn;
    },
    async arm() {
      armed = true;
    },
    async disarm() {
      armed = false;
    },
    async getDisplays() {
      return displays;
    },
    async getForegroundWindow() {
      return foreground;
    },
    async captureDisplay(displayId) {
      executed.push(`capture:${displayId}`);
      return {
        width: 1280,
        height: 720,
        screenshotBase64: 'FAKE_JPEG_BASE64',
      };
    },
    async move(x, y) {
      executed.push(`move:${x},${y}`);
    },
    async click(x, y, kind) {
      executed.push(`${kind}:${x},${y}`);
    },
    async drag(x1, y1, x2, y2) {
      executed.push(`drag:${x1},${y1}->${x2},${y2}`);
    },
    async scroll(x, y, dx, dy) {
      executed.push(`scroll:${x},${y},${dx},${dy}`);
    },
    async typeText(text) {
      executed.push(`type:${text}`);
    },
    async pressKey(key, modifiers) {
      executed.push(`key:${modifiers.join('+')}+${key}`);
    },
  };

  return {
    driver,
    executed,
    isArmed: () => armed,
    setForeground: (fg: ForegroundWindowInfo) => {
      foreground = fg;
    },
    emitDriverEvent: (ev: DriverEvent) => listener?.(ev),
  };
}

describe('DesktopCompanionAgent control loop, dormancy, blacklist and human takeover', () => {
  test('stays dormant without active lease, arms on session_lease, blocks sensitive apps, and halts on physical takeover', async () => {
    const fake = createFakeDriver();
    const sent: DesktopAgentMessage[] = [];
    const overlay = new DesktopOverlayController();

    const agent = new DesktopCompanionAgent({
      appVersion: '0.1.0',
      driver: fake.driver,
      overlay,
      send: (msg) => sent.push(msg),
    });

    await agent.start();
    // Initial hello announces capabilities; driver remains disarmed (dormant).
    expect(sent[0]?.type).toBe('hello');
    expect(fake.isArmed()).toBe(false);

    // Observe and overlay requests without an active lease must be rejected while dormant.
    await agent.handleServerMessage({ type: 'observe_request', request_id: 'obs-no-lease' });
    expect(fake.executed).toEqual([]);
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'obs-no-lease',
      ok: false,
      error_code: 'DESKTOP_ACTION_FAILED',
    });
    await agent.handleServerMessage({
      type: 'overlay_command',
      request_id: 'ov-no-lease',
      primitives: [
        {
          kind: 'pulse_ring',
          display_id: 'DISPLAY1',
          x_norm: 500,
          y_norm: 500,
          radius_norm: 24,
          color: 'accent',
          ttl_ms: 2500,
        },
      ],
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'overlay_ack',
      request_id: 'ov-no-lease',
      ok: false,
      rendered_count: 0,
    });
    expect(overlay.activeCount()).toBe(0);

    // Server issues session_lease -> agent arms native driver.
    const leaseMsg: DesktopServerMessage = {
      type: 'session_lease',
      session_id: 'sess-1',
      mode: 'turn_based',
      control_generation: 1,
    };
    await agent.handleServerMessage(leaseMsg);
    expect(fake.isArmed()).toBe(true);

    // Observe on allowed app captures screen and returns observe_result.
    await agent.handleServerMessage({ type: 'observe_request', request_id: 'obs-1' });
    const obsReply = sent.at(-1);
    expect(obsReply?.type).toBe('observe_result');
    if (obsReply?.type !== 'observe_result') throw new Error('expected observe_result');
    expect(obsReply.foreground_app).toBe('notepad.exe');
    expect(obsReply.screenshot_base64).toBe('FAKE_JPEG_BASE64');

    // Click using valid capture_id and current control_generation maps to physical coords.
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-1',
      control_generation: 1,
      action: {
        kind: 'click',
        display_id: 'DISPLAY1',
        x_norm: 500,
        y_norm: 500,
        capture_id: obsReply.capture_id,
      },
    });
    expect(fake.executed).toContain('click:960,540');
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-1',
      ok: true,
    });

    // Switching foreground to password manager refuses screenshot upload and action injection.
    const capturesBeforeBlocked = fake.executed.filter((e) => e.startsWith('capture:')).length;
    expect(capturesBeforeBlocked).toBe(2);
    fake.setForeground({ process: '1Password.exe', title: 'Vault', privilege: 'standard' });
    await agent.handleServerMessage({ type: 'observe_request', request_id: 'obs-blocked' });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'obs-blocked',
      ok: false,
      error_code: 'DESKTOP_APP_BLOCKED',
    });
    expect(fake.executed.filter((e) => e.startsWith('capture:')).length).toBe(
      capturesBeforeBlocked,
    );

    // Elevated admin window returns DESKTOP_ELEVATED_WINDOW_BLOCKED without injecting input.
    fake.setForeground({
      process: 'powershell.exe',
      title: 'Administrator: PowerShell',
      privilege: 'elevated',
    });
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-elevated',
      control_generation: 1,
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 500, y_norm: 500 },
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-elevated',
      ok: false,
      error_code: 'DESKTOP_ELEVATED_WINDOW_BLOCKED',
    });

    // Physical mouse takeover clears active overlays immediately, bumps local generation,
    // emits human_takeover upstream, and rejects subsequent stale-generation action.
    fake.setForeground({ process: 'notepad.exe', title: 'Untitled', privilege: 'standard' });
    await agent.handleServerMessage({
      type: 'overlay_command',
      request_id: 'ov-active',
      primitives: [
        {
          kind: 'highlight_box',
          display_id: 'DISPLAY1',
          x_norm: 200,
          y_norm: 200,
          width_norm: 150,
          height_norm: 80,
          color: 'accent',
          ttl_ms: 5000,
        },
      ],
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'overlay_ack',
      request_id: 'ov-active',
      ok: true,
      rendered_count: 1,
    });
    expect(overlay.activeCount()).toBe(1);

    fake.emitDriverEvent({
      type: 'human_takeover',
      reason: 'physical_mouse_move',
      controlGeneration: 2,
    });
    expect(overlay.activeCount()).toBe(0);
    expect(sent.at(-1)).toEqual({
      type: 'human_takeover',
      reason: 'physical_mouse_move',
      control_generation: 2,
    });

    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-stale-gen',
      control_generation: 1,
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 100, y_norm: 100 },
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-stale-gen',
      ok: false,
      error_code: 'DESKTOP_CONTROL_TAKEN_OVER',
    });

    // Session end disarms driver cleanly and clears session indicator.
    await agent.handleServerMessage({ type: 'session_end', session_id: 'sess-1', reason: 'done' });
    expect(fake.isArmed()).toBe(false);
    expect(overlay.getSessionIndicator()).toBeNull();
    await agent.stop();
  });

  test('supports OS shortcuts, Set-of-Mark click_element, batching, auto post-action observation, and screen indicator lifecycle', async () => {
    const fake = createFakeDriver();
    fake.driver.openUrl = async (url) => {
      fake.executed.push(`open_url:${url}`);
    };
    fake.driver.captureDisplay = async (displayId) => {
      fake.executed.push(`capture:${displayId}`);
      return {
        width: 1280,
        height: 720,
        screenshotBase64: 'FAKE_JPEG_BASE64',
        elements: [
          {
            id: 7,
            role: 'input',
            name: '搜索框',
            x_norm: 500,
            y_norm: 200,
            width_norm: 200,
            height_norm: 40,
          },
        ],
      };
    };

    const sent: DesktopAgentMessage[] = [];
    const overlay = new DesktopOverlayController();
    const agent = new DesktopCompanionAgent({
      appVersion: '0.1.0',
      driver: fake.driver,
      overlay,
      send: (msg) => sent.push(msg),
    });

    await agent.start();
    await agent.handleServerMessage({
      type: 'session_lease',
      session_id: 'sess-som',
      mode: 'turn_based',
      control_generation: 1,
    });
    expect(overlay.getSessionIndicator()).toMatchObject({
      active: true,
      mode: 'turn_based',
      pausedByHuman: false,
      showPill: true,
    });

    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'req-open',
      control_generation: 1,
      action: { kind: 'open_url', url: 'https://www.douyin.com' },
    });
    const openRes = sent.at(-1);
    expect(openRes).toMatchObject({
      type: 'action_result',
      request_id: 'req-open',
      ok: true,
      observation: {
        display_id: 'DISPLAY1',
        screenshot_base64: 'FAKE_JPEG_BASE64',
        elements: [{ id: 7, role: 'input', name: '搜索框' }],
      },
    });

    const captureId =
      openRes?.type === 'action_result' ? openRes.observation?.capture_id : undefined;
    expect(typeof captureId).toBe('string');

    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'req-batch',
      control_generation: 1,
      action: {
        kind: 'batch',
        steps: [
          { kind: 'click_element', element_id: 7, capture_id: captureId },
          { kind: 'type_text', text: '测试视频' },
          { kind: 'press_key', key: 'enter', modifiers: [] },
        ],
      },
    });
    const batchRes = sent.at(-1);
    expect(batchRes).toMatchObject({
      type: 'action_result',
      request_id: 'req-batch',
      ok: true,
      completed_steps: 3,
      observation: { screenshot_base64: 'FAKE_JPEG_BASE64' },
    });
    expect(fake.executed).toContain('open_url:https://www.douyin.com');
    expect(fake.executed).toContain('click:960,216');
    expect(fake.executed).toContain('type:测试视频');
    expect(fake.executed).toContain('key:+enter');

    // Driver exceptions must return a structured DESKTOP_ACTION_FAILED reply immediately
    // instead of dropping the WS response and forcing a 20s TOOL_EFFECT_UNKNOWN timeout.
    fake.driver.pressKey = async () => {
      throw new Error('unsupported key: badkey');
    };
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'req-bad-key',
      control_generation: 1,
      action: { kind: 'press_key', key: 'badkey', modifiers: [] },
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'req-bad-key',
      ok: false,
      error_code: 'DESKTOP_ACTION_FAILED',
      message: 'unsupported key: badkey',
    });

    await agent.handleServerMessage({
      type: 'session_end',
      session_id: 'sess-som',
      reason: 'done',
    });
    expect(overlay.getSessionIndicator()).toBeNull();
    await agent.stop();
  });

  test('DesktopWsClient reconnects after error-without-close handshake failures (Electron/undici quirk)', async () => {
    const fake = createFakeDriver();
    const statuses: string[] = [];
    let created = 0;

    class FakeWs {
      static readonly OPEN = 1;
      readyState = 0;
      private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, ev: unknown = {}) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }

    const sockets: FakeWs[] = [];
    const client = new DesktopWsClient({
      apiBaseUrl: 'http://127.0.0.1:3000',
      token: 'along_dsk_test',
      appVersion: '0.3.0',
      driver: fake.driver,
      reconnectBaseDelayMs: 15,
      connectTimeoutMs: 500,
      onStatusChange: (s) => statuses.push(s),
      createWebSocket: () => {
        created += 1;
        const ws = new FakeWs();
        sockets.push(ws);
        if (created === 1) {
          // Simulate Electron 35 / undici failing handshake with error ONLY (no close event).
          setTimeout(() => ws.emit('error', new Event('error')), 5);
        } else {
          setTimeout(() => {
            ws.readyState = 1;
            ws.emit('open');
          }, 5);
        }
        return ws as unknown as WebSocket;
      },
    });

    client.start();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(created).toBeGreaterThanOrEqual(2);
    expect(statuses).toContain('disconnected');
    expect(statuses).toContain('dormant');

    // Abrupt close after open followed by another error-only failure still recovers cleanly.
    sockets.at(-1)?.emit('close', { code: 1006 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(created).toBeGreaterThanOrEqual(3);
    expect(statuses.at(-1)).toBe('dormant');

    await client.stop();
  });
});
