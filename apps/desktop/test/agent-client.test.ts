import { describe, expect, test } from 'bun:test';
import type { DesktopAgentMessage, DesktopServerMessage } from '@along/contracts';
import { DesktopCompanionAgent } from '../src/agent-client.js';
import type { DesktopDriver, DriverEvent, ForegroundWindowInfo } from '../src/driver.js';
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

    const agent = new DesktopCompanionAgent({
      appVersion: '0.1.0',
      driver: fake.driver,
      send: (msg) => sent.push(msg),
    });

    await agent.start();
    // Initial hello announces capabilities; driver remains disarmed (dormant).
    expect(sent[0]?.type).toBe('hello');
    expect(fake.isArmed()).toBe(false);

    // Observe request without an active lease must NOT capture screen.
    await agent.handleServerMessage({ type: 'observe_request', request_id: 'obs-no-lease' });
    expect(fake.executed).toEqual([]);
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'obs-no-lease',
      ok: false,
      error_code: 'DESKTOP_ACTION_FAILED',
    });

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
    fake.setForeground({ process: '1Password.exe', title: 'Vault', privilege: 'standard' });
    await agent.handleServerMessage({ type: 'observe_request', request_id: 'obs-blocked' });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'obs-blocked',
      ok: false,
      error_code: 'DESKTOP_APP_BLOCKED',
    });
    expect(fake.executed.filter((e) => e.startsWith('capture:')).length).toBe(1);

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

    // Physical mouse takeover bumps local generation, emits human_takeover upstream,
    // and rejects subsequent stale-generation action immediately.
    fake.setForeground({ process: 'notepad.exe', title: 'Untitled', privilege: 'standard' });
    fake.emitDriverEvent({
      type: 'human_takeover',
      reason: 'physical_mouse_move',
      controlGeneration: 2,
    });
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

    // Session end disarms driver cleanly.
    await agent.handleServerMessage({ type: 'session_end', session_id: 'sess-1', reason: 'done' });
    expect(fake.isArmed()).toBe(false);
    await agent.stop();
  });
});
