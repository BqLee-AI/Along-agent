import { describe, expect, test } from 'bun:test';
import type { DesktopAgentMessage } from '@along/contracts';
import { DesktopCompanionAgent } from '../src/agent-client.js';
import type { DesktopDriver, DriverEvent, ForegroundWindowInfo } from '../src/driver.js';
import { FrameDiffThrottler } from '../src/frame-diff.js';
import { AudioVadGate } from '../src/vad.js';
import {
  ElectronSkydiveBar,
  SKYDIVE_AUDIO_CONSTRAINTS,
  type SkydiveBarWindow,
  type SkydiveBarWindowOptions,
} from '../src/electron/skydive-bar.js';

function makePcm16(amplitude: number, samples = 320): Uint8Array {
  const buf = new ArrayBuffer(samples * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, Math.round(amplitude * 32767 * (i % 2 === 0 ? 1 : -1)), true);
  }
  return new Uint8Array(buf);
}

describe('Phase 2B Skydive companion frame-diff, VAD/AEC, floating bar & hard no-injection guard', () => {
  test('FrameDiffThrottler drops static frames to <= 0.2 FPS and caps active frames to <= 1 FPS', () => {
    const throttler = new FrameDiffThrottler({
      activeMinIntervalMs: 1000,
      staticKeepaliveMs: 5000,
    });
    const staticFrame = 'A'.repeat(600);
    let sentStatic = 0;
    for (let t = 0; t < 10_000; t += 1000) {
      if (throttler.evaluate(staticFrame, t).send) sentStatic += 1;
    }
    // Over 10 seconds of static screen: t=0 (first) and t=5000 (keepalive) -> 2 frames = 0.2 FPS.
    expect(sentStatic).toBe(2);

    // Changing frame at t=5500 is throttled (< 1000ms since t=5000), passes at t=6000.
    const changedFrame = 'Z'.repeat(600);
    expect(throttler.evaluate(changedFrame, 5500)).toMatchObject({
      send: false,
      reason: 'throttled_active',
    });
    expect(throttler.evaluate(changedFrame, 6000)).toMatchObject({
      send: true,
      reason: 'active_change',
    });
  });

  test('AudioVadGate suppresses silence and triggers bargeIn when user interrupts assistant playback', () => {
    const vad = new AudioVadGate({ speechRmsThreshold: 0.02, bargeInFrames: 2, hangoverMs: 400 });
    const silence = makePcm16(0.001);
    const speech = makePcm16(0.25);

    expect(vad.processPcm16(silence, 1000)).toMatchObject({
      send: false,
      speaking: false,
      bargeIn: false,
    });
    vad.setAssistantSpeaking(true);
    expect(vad.processPcm16(speech, 1100)).toMatchObject({
      send: true,
      speaking: true,
      bargeIn: false,
    });
    expect(vad.processPcm16(speech, 1120)).toMatchObject({
      send: true,
      speaking: true,
      bargeIn: true,
    });
    // Hangover keeps tail open briefly, then emits a one-shot streamEnded cue and drops subsequent silence.
    expect(vad.processPcm16(silence, 1300)).toMatchObject({ send: true, streamEnded: false });
    expect(vad.processPcm16(silence, 1700)).toMatchObject({ send: false, streamEnded: true });
    expect(vad.processPcm16(silence, 1764)).toMatchObject({ send: false, streamEnded: false });
  });

  test('companion enforces local hard action ban in skydive_guide and blocks frames on sensitive windows', async () => {
    let fg: ForegroundWindowInfo = { process: 'WeChat.exe', title: '微信', privilege: 'standard' };
    let frameSeq = 0;
    const executed: string[] = [];
    const driver: DesktopDriver = {
      async start() {},
      async stop() {},
      onEvent() {},
      async arm() {},
      async disarm() {},
      async getDisplays() {
        return [
          {
            display_id: 'DISPLAY1',
            primary: true,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1,
          },
        ];
      },
      async getForegroundWindow() {
        return fg;
      },
      async captureDisplay() {
        frameSeq += 1;
        return { width: 1280, height: 720, screenshotBase64: `${frameSeq}${'B'.repeat(400)}` };
      },
      async move() {
        executed.push('move');
      },
      async click() {
        executed.push('click');
      },
      async drag() {
        executed.push('drag');
      },
      async scroll() {
        executed.push('scroll');
      },
      async typeText() {
        executed.push('type');
      },
      async pressKey() {
        executed.push('key');
      },
    };

    const sent: DesktopAgentMessage[] = [];
    let clearedPlayback = 0;
    const agent = new DesktopCompanionAgent({
      appVersion: '0.1.0',
      driver,
      skydiveHooks: {
        onBargeInClearPlayback: () => {
          clearedPlayback += 1;
        },
      },
      send: (msg) => sent.push(msg),
    });

    await agent.start();
    await agent.handleServerMessage({
      type: 'session_lease',
      session_id: 'sky-1',
      mode: 'skydive_guide',
      control_generation: 1,
    });

    // Local hard ban: ANY action_request in skydive_guide is rejected with zero driver calls.
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-1',
      control_generation: 1,
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 500, y_norm: 500 },
    });
    expect(executed).toEqual([]);
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-1',
      ok: false,
      error_code: 'DESKTOP_MODE_ACTION_FORBIDDEN',
    });

    // Safe window pushes initial frame; switching to password manager emits skydive_blocked & zero frames.
    expect(await agent.captureAndPushSkydiveFrame(1000)).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      type: 'skydive_video_frame',
      foreground_app: 'WeChat.exe',
    });

    fg = { process: '1Password.exe', title: 'Vault', privilege: 'standard' };
    expect(await agent.captureAndPushSkydiveFrame(2500)).toBe(false);
    expect(sent.at(-1)).toMatchObject({
      type: 'skydive_blocked',
      error_code: 'DESKTOP_APP_BLOCKED',
      foreground_app: '1Password.exe',
    });

    // Audio playback + user speech interruption clears playback & emits skydive_barge_in.
    await agent.handleServerMessage({
      type: 'skydive_audio_out',
      session_id: 'sky-1',
      pcm16_base64: 'AAAA',
      sample_rate: 24000,
    });
    const speech = makePcm16(0.3);
    expect(agent.pushMicrophonePcm16(speech, 16000, 3000)).toBe(true);
    expect(agent.pushMicrophonePcm16(speech, 16000, 3020)).toBe(true);
    expect(clearedPlayback).toBeGreaterThanOrEqual(1);
    expect(sent.some((m) => m.type === 'skydive_barge_in')).toBe(true);

    // Verify ElectronSkydiveBar uses non-focusable floating flags & Chromium AEC constraints.
    expect(SKYDIVE_AUDIO_CONSTRAINTS.audio.echoCancellation).toBe(true);
    let capturedOpts: SkydiveBarWindowOptions | null = null;
    const execCalls: string[] = [];
    const loadCallbacks: Array<() => void> = [];
    class FakeBarWin implements SkydiveBarWindow {
      private destroyed = false;
      readonly webContents = {
        executeJavaScript: (code: string) => {
          execCalls.push(code);
        },
        once: (ev: string, fn: () => void) => {
          if (ev === 'did-finish-load') loadCallbacks.push(fn);
        },
      };
      constructor(opts: SkydiveBarWindowOptions) {
        capturedOpts = opts;
      }
      setAlwaysOnTop() {}
      showInactive() {}
      hide() {}
      close() {
        this.destroyed = true;
      }
      isDestroyed() {
        return this.destroyed;
      }
      loadURL() {}
    }
    const bar = new ElectronSkydiveBar(FakeBarWin, undefined, undefined, () => ({
      x: 0,
      y: 0,
      width: 1920,
      height: 1040,
    }));
    bar.update({
      sessionId: 'sky-1',
      mode: 'skydive_guide',
      state: 'live',
      activeSec: 12,
      maxDurationSec: 600,
      remainingDailySec: 3588,
      micEnabled: true,
      screenEnabled: true,
    });
    expect(capturedOpts!.focusable).toBe(false);
    expect(capturedOpts!.alwaysOnTop).toBe(true);
    expect(capturedOpts!.x).toBe(1920 - capturedOpts!.width - 20);
    expect(capturedOpts!.y).toBe(1040 - capturedOpts!.height - 16);
    const beforeLoad = execCalls.length;
    for (const cb of loadCallbacks) cb();
    expect(execCalls.length).toBeGreaterThan(beforeLoad);
    bar.dispose();
    await agent.stop();
  });

  test('skydive_act allows controlled clicks, confirms high-risk actions, and enforces takeover/blacklist', async () => {
    const sent: DesktopAgentMessage[] = [];
    const clicks: Array<[number, number]> = [];
    let emitDriverEvent: ((ev: DriverEvent) => void) | null = null;
    let fg: ForegroundWindowInfo = {
      process: 'notepad.exe',
      title: 'Untitled',
      privilege: 'standard',
    };
    const driver: DesktopDriver = {
      async start() {},
      async stop() {},
      async arm() {},
      async disarm() {},
      async getDisplays() {
        return [
          {
            display_id: 'DISPLAY1',
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1,
            primary: true,
          },
        ];
      },
      async getForegroundWindow() {
        return fg;
      },
      async captureDisplay() {
        return { width: 1280, height: 720, screenshotBase64: '/9j/act-frame' };
      },
      async click(x, y) {
        clicks.push([x, y]);
      },
      async move() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
      onEvent(listener) {
        emitDriverEvent = listener;
        return () => {
          emitDriverEvent = null;
        };
      },
    };

    const confirmEvents: string[] = [];
    const agent = new DesktopCompanionAgent({
      appVersion: '0.3.0',
      driver,
      send: (m) => sent.push(m),
      skydiveHooks: {
        onConfirmRequest: (req) => confirmEvents.push(`req:${req.approval_id}`),
        onConfirmCleared: (clr) => confirmEvents.push(`clr:${clr.status}`),
      },
    });
    await agent.start();
    await agent.handleServerMessage({
      type: 'session_lease',
      session_id: 'sky-act-1',
      mode: 'skydive_act',
      control_generation: 1,
    });

    // Controlled click executes in skydive_act.
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-ok',
      control_generation: 1,
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 500, y_norm: 500 },
    });
    expect(clicks).toHaveLength(1);

    // High-risk confirmation round-trip.
    const approvalId = '11111111-1111-4111-8111-111111111111';
    const hash = 'a'.repeat(64);
    await agent.handleServerMessage({
      type: 'skydive_confirm_request',
      session_id: 'sky-act-1',
      approval_id: approvalId,
      presentation_hash: hash,
      control_generation: 1,
      reason: 'high_risk_action',
      foreground_app: 'notepad.exe',
      action_summary: '点击高风险目标: 确认发送',
    });
    expect(agent.submitSkydiveConfirmDecision(approvalId, hash, 'approve')).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      type: 'skydive_confirm_decision',
      approval_id: approvalId,
      decision: 'approve',
    });

    // Physical takeover blocks stale generation until explicit resume.
    emitDriverEvent!({ type: 'human_takeover', reason: 'human_mouse_move', controlGeneration: 2 });
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-stale',
      control_generation: 1,
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 100, y_norm: 100 },
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-stale',
      ok: false,
      error_code: 'DESKTOP_CONTROL_TAKEN_OVER',
    });
    expect(await agent.resumeControlAfterTakeover()).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      type: 'skydive_resume_control',
      control_generation: 2,
    });

    // Local blacklist still blocks action_request in skydive_act.
    fg = { process: 'Bitwarden.exe', title: 'Vault', privilege: 'standard' };
    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-blocked',
      control_generation: 2,
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 200, y_norm: 200 },
    });
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-blocked',
      ok: false,
      error_code: 'DESKTOP_APP_BLOCKED',
    });
    expect(confirmEvents).toEqual([`req:${approvalId}`]);
    await agent.stop();
  });

  test('push_to_talk blocks bystander audio & barge-in when released, streams on Right-Ctrl or UI hold, and flushes trailing silence', async () => {
    const sent: DesktopAgentMessage[] = [];
    const pttWatchCalls: boolean[] = [];
    const pttHookEvents: boolean[] = [];
    let emitDriverEvent: ((ev: DriverEvent) => void) | null = null;
    let clearedPlayback = 0;

    const driver: DesktopDriver = {
      async start() {},
      async stop() {},
      onEvent(listener) {
        emitDriverEvent = listener;
      },
      async arm() {},
      async disarm() {},
      async setPushToTalkWatch(enabled) {
        pttWatchCalls.push(enabled);
      },
      async getDisplays() {
        return [];
      },
      async getForegroundWindow() {
        return { process: 'notepad.exe', title: 'Untitled', privilege: 'standard' };
      },
      async captureDisplay() {
        return { width: 1280, height: 720, screenshotBase64: '' };
      },
      async move() {},
      async click() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
    };

    const agent = new DesktopCompanionAgent({
      appVersion: '0.3.0',
      driver,
      skydiveHooks: {
        onPttActiveChange: (active) => pttHookEvents.push(active),
        onBargeInClearPlayback: () => {
          clearedPlayback += 1;
        },
      },
      send: (msg) => sent.push(msg),
    });

    await agent.start();
    await agent.handleServerMessage({
      type: 'session_lease',
      session_id: 'sky-ptt-1',
      mode: 'skydive_act',
      control_generation: 1,
    });

    // Switch to push_to_talk -> enables native key watcher.
    agent.setMicMode('push_to_talk');
    expect(pttWatchCalls.at(-1)).toBe(true);

    // Assistant is speaking; loud bystander speech while PTT is NOT pressed is completely blocked.
    await agent.handleServerMessage({
      type: 'skydive_audio_out',
      session_id: 'sky-ptt-1',
      pcm16_base64: 'AAAA',
      sample_rate: 24000,
    });
    const loud = makePcm16(0.6);
    const soft = makePcm16(0.005);
    expect(agent.pushMicrophonePcm16(loud, 16000, 1000)).toBe(false);
    expect(agent.pushMicrophonePcm16(loud, 16000, 1020)).toBe(false);
    expect(sent.filter((m) => m.type === 'skydive_audio_in')).toHaveLength(0);
    expect(sent.filter((m) => m.type === 'skydive_barge_in')).toHaveLength(0);

    // Global Right-Ctrl press (driver ptt_state) must NOT trigger human_takeover; it interrupts playback & streams even soft speech.
    emitDriverEvent!({ type: 'ptt_state', pressed: true });
    expect(agent.isPushToTalkActive()).toBe(true);
    expect(sent.filter((m) => m.type === 'human_takeover')).toHaveLength(0);
    expect(sent.filter((m) => m.type === 'skydive_barge_in')).toHaveLength(1);
    expect(clearedPlayback).toBe(1);
    expect(agent.pushMicrophonePcm16(soft, 16000, 1100)).toBe(true);

    // Releasing Right-Ctrl emits 5 x 200ms zero-PCM16 silence tail frames + skydive_audio_end so Gemini Live & OpenAI VAD close the turn immediately.
    const beforeRelease = sent.filter((m) => m.type === 'skydive_audio_in').length;
    emitDriverEvent!({ type: 'ptt_state', pressed: false });
    expect(agent.isPushToTalkActive()).toBe(false);
    const afterRelease = sent.filter((m) => m.type === 'skydive_audio_in');
    expect(afterRelease.length - beforeRelease).toBe(5);
    expect(sent.filter((m) => m.type === 'skydive_audio_end')).toHaveLength(1);
    const lastTail = afterRelease.at(-1)!;
    if (lastTail.type === 'skydive_audio_in') {
      const tailBytes = Buffer.from(lastTail.pcm16_base64, 'base64');
      expect(tailBytes.byteLength).toBe(6400);
      expect(tailBytes.every((b) => b === 0)).toBe(true);
    }

    // UI button hold also opens PTT; switching back to free_mic disables watcher and restores VAD with stream-end flush.
    agent.setPushToTalkUiPressed(true);
    expect(agent.isPushToTalkActive()).toBe(true);
    expect(agent.pushMicrophonePcm16(loud, 16000, 1200)).toBe(true);
    agent.setMicMode('free_mic');
    expect(agent.isPushToTalkActive()).toBe(false);
    expect(pttWatchCalls.at(-1)).toBe(false);
    expect(agent.pushMicrophonePcm16(loud, 16000, 1300)).toBe(true);
    expect(agent.pushMicrophonePcm16(makePcm16(0.001), 16000, 2500)).toBe(false);
    expect(sent.filter((m) => m.type === 'skydive_audio_end')).toHaveLength(2);
    expect(pttHookEvents).toEqual([true, false, true, false]);

    await agent.stop();
  });

  test('skydive_guide never arms mouse takeover and skydive_act arms on-demand only when executing actions', async () => {
    const armEvents: string[] = [];
    let emitDriverEvent: ((ev: DriverEvent) => void) | null = null;
    const driver: DesktopDriver = {
      async start() {},
      async stop() {},
      onEvent(listener) {
        emitDriverEvent = listener;
      },
      async arm() {
        armEvents.push('arm');
      },
      async disarm() {
        armEvents.push('disarm');
      },
      async getDisplays() {
        return [
          {
            display_id: 'DISPLAY1',
            primary: true,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1,
          },
        ];
      },
      async getForegroundWindow() {
        return { process: 'explorer.exe', title: 'Desktop', privilege: 'standard' };
      },
      async captureDisplay() {
        return { width: 1280, height: 720, screenshotBase64: 'AAA' };
      },
      async move() {},
      async click() {},
      async drag() {},
      async scroll() {},
      async typeText() {},
      async pressKey() {},
    };

    const sent: DesktopAgentMessage[] = [];
    const agent = new DesktopCompanionAgent({
      appVersion: '0.3.0',
      driver,
      send: (msg) => sent.push(msg),
    });
    await agent.start();

    // skydive_guide disarms on lease and ignores mouse takeover events.
    await agent.handleServerMessage({
      type: 'session_lease',
      session_id: 'sky-guide-no-arm',
      mode: 'skydive_guide',
      control_generation: 1,
    });
    expect(armEvents).toEqual(['disarm']);
    emitDriverEvent!({
      type: 'human_takeover',
      reason: 'physical_mouse_move',
      controlGeneration: 2,
    });
    expect(sent.filter((m) => m.type === 'human_takeover')).toHaveLength(0);

    // skydive_act stays disarmed at session_lease until an actual action executes.
    armEvents.length = 0;
    await agent.handleServerMessage({
      type: 'session_lease',
      session_id: 'sky-act-lazy-arm',
      mode: 'skydive_act',
      control_generation: 1,
    });
    expect(armEvents).toEqual(['disarm']);

    await agent.handleServerMessage({
      type: 'action_request',
      request_id: 'act-open-edge',
      control_generation: 1,
      action: { kind: 'press_key', key: 'r', modifiers: ['win'] },
    });
    expect(armEvents).toEqual(['disarm', 'arm']);
    expect(sent.at(-1)).toMatchObject({
      type: 'action_result',
      request_id: 'act-open-edge',
      ok: true,
    });

    await agent.stop();
  });
});
