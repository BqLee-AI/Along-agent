import { randomUUID } from 'node:crypto';
import {
  DesktopServerMessageSchema,
  type DesktopAgentMessage,
  type DesktopServerMessage,
  type DesktopSessionMode,
} from '@along/contracts';
import type { DesktopDriver } from './driver.js';
import { FrameDiffThrottler } from './frame-diff.js';
import { DesktopOverlayController } from './overlay.js';
import { CaptureRegistry, evaluateWindowSafety, mapNormalizedToPhysical } from './safety.js';
import { AudioVadGate, createPcm16SilenceChunks, type SkydiveMicMode } from './vad.js';

export type { SkydiveMicMode };

export interface CompanionSkydiveHooks {
  onSessionLease?: (sessionId: string, mode: DesktopSessionMode) => void;
  onPttActiveChange?: (active: boolean) => void;
  onAudioOut?: (pcm16Base64: string, sampleRate: 16000 | 24000) => void;
  onTranscript?: (role: 'user' | 'assistant', text: string, final: boolean) => void;
  onStatus?: (msg: Extract<DesktopServerMessage, { type: 'skydive_status' }>) => void;
  onBargeInClearPlayback?: () => void;
  onConfirmRequest?: (
    msg: Extract<DesktopServerMessage, { type: 'skydive_confirm_request' }>,
  ) => void;
  onConfirmCleared?: (
    msg: Extract<DesktopServerMessage, { type: 'skydive_confirm_cleared' }>,
  ) => void;
  onControlResumed?: (
    msg: Extract<DesktopServerMessage, { type: 'skydive_control_resumed' }>,
  ) => void;
}

export interface CompanionAgentOptions {
  appVersion: string;
  driver: DesktopDriver;
  overlay?: DesktopOverlayController;
  frameDiff?: FrameDiffThrottler;
  vad?: AudioVadGate;
  skydiveHooks?: CompanionSkydiveHooks;
  send: (msg: DesktopAgentMessage) => void;
  onStatusChange?: (status: 'dormant' | 'active' | 'paused_by_human') => void;
}

/**
 * Local desktop companion protocol engine.
 * Remains completely dormant (zero screen capture, zero input injection) until
 * the server issues an explicit `session_lease`. Enforces local hard blacklist,
 * UIPI elevation blocking, stale capture invalidation, and 0-RTT physical takeover.
 */
export class DesktopCompanionAgent {
  private activeSessionId: string | null = null;
  private activeMode: DesktopSessionMode | null = null;
  private controlGeneration = 1;
  private pausedByHuman = false;
  private micEnabled = true;
  private micMode: SkydiveMicMode = 'free_mic';
  private pttUiPressed = false;
  private pttKeyPressed = false;
  private pttActive = false;
  private pttSentAudio = false;
  private pttSampleRate: 16000 | 24000 = 16000;
  private screenShareEnabled = true;
  private readonly captures = new CaptureRegistry(16);
  private readonly overlay: DesktopOverlayController;
  private readonly frameDiff: FrameDiffThrottler;
  private readonly vad: AudioVadGate;

  constructor(private readonly options: CompanionAgentOptions) {
    this.overlay = options.overlay ?? new DesktopOverlayController();
    this.frameDiff = options.frameDiff ?? new FrameDiffThrottler();
    this.vad = options.vad ?? new AudioVadGate();
    this.options.driver.onEvent((ev) => {
      if (ev.type === 'ptt_state') {
        this.pttKeyPressed = ev.pressed;
        this.reconcilePttState();
        return;
      }
      this.pausedByHuman = true;
      this.controlGeneration = Math.max(this.controlGeneration + 1, ev.controlGeneration);
      this.captures.clear();
      this.overlay.clearAll();
      this.options.skydiveHooks?.onBargeInClearPlayback?.();
      this.options.onStatusChange?.('paused_by_human');
      if (ev.type === 'human_takeover') {
        this.options.send({
          type: 'human_takeover',
          reason: ev.reason,
          control_generation: this.controlGeneration,
        });
      } else {
        this.options.send({
          type: 'hotkey_kill',
          control_generation: this.controlGeneration,
        });
      }
    });
  }

  setMicEnabled(enabled: boolean): void {
    this.micEnabled = enabled;
    if (!enabled) {
      this.clearPttState(false);
    }
    this.syncDriverPttWatch();
  }

  setMicMode(mode: SkydiveMicMode): void {
    if (this.micMode === mode) return;
    this.micMode = mode;
    this.clearPttState(false);
    this.vad.reset();
    this.syncDriverPttWatch();
  }

  getMicMode(): SkydiveMicMode {
    return this.micMode;
  }

  setPushToTalkUiPressed(pressed: boolean): void {
    this.pttUiPressed = pressed;
    this.reconcilePttState();
  }

  isPushToTalkActive(): boolean {
    return this.pttActive;
  }

  private syncDriverPttWatch(): void {
    const shouldWatch =
      Boolean(this.activeSessionId) &&
      this.isSkydiveSession() &&
      this.micEnabled &&
      this.micMode === 'push_to_talk';
    void this.options.driver.setPushToTalkWatch?.(shouldWatch).catch(() => undefined);
  }

  private emitPttTrailingSilence(): void {
    if (!this.activeSessionId || !this.isSkydiveSession() || !this.pttSentAudio) return;
    this.pttSentAudio = false;
    for (const chunk of createPcm16SilenceChunks(this.pttSampleRate, 800, 200)) {
      this.options.send({
        type: 'skydive_audio_in',
        session_id: this.activeSessionId,
        pcm16_base64: Buffer.from(chunk).toString('base64'),
        sample_rate: this.pttSampleRate,
      });
    }
  }

  private clearPttState(emitSilence: boolean): void {
    const wasActive = this.pttActive;
    this.pttUiPressed = false;
    this.pttKeyPressed = false;
    this.pttActive = false;
    if (wasActive && emitSilence) {
      this.emitPttTrailingSilence();
    } else {
      this.pttSentAudio = false;
    }
    if (wasActive) {
      this.options.skydiveHooks?.onPttActiveChange?.(false);
    }
  }

  private reconcilePttState(): void {
    const eligible =
      Boolean(this.activeSessionId) &&
      this.isSkydiveSession() &&
      this.micEnabled &&
      this.micMode === 'push_to_talk';
    const nextActive = eligible && (this.pttUiPressed || this.pttKeyPressed);
    if (nextActive === this.pttActive) return;

    this.pttActive = nextActive;
    if (nextActive) {
      this.pttSentAudio = false;
      if (this.activeSessionId && this.vad.isAssistantSpeaking()) {
        this.vad.setAssistantSpeaking(false);
        this.options.skydiveHooks?.onBargeInClearPlayback?.();
        this.options.send({ type: 'skydive_barge_in', session_id: this.activeSessionId });
      }
      this.options.skydiveHooks?.onPttActiveChange?.(true);
      return;
    }

    this.emitPttTrailingSilence();
    this.options.skydiveHooks?.onPttActiveChange?.(false);
  }

  setScreenShareEnabled(enabled: boolean): void {
    this.screenShareEnabled = enabled;
    if (!enabled) this.frameDiff.reset();
  }

  private isSkydiveSession(): boolean {
    return this.activeMode === 'skydive_guide' || this.activeMode === 'skydive_act';
  }

  /** Locally triggers the same immediate stop & generation bump as the global emergency hotkey. */
  async requestEmergencyStop(): Promise<void> {
    this.pausedByHuman = true;
    this.controlGeneration += 1;
    this.captures.clear();
    this.overlay.clearAll();
    this.frameDiff.reset();
    this.vad.reset();
    this.clearPttState(false);
    this.options.skydiveHooks?.onBargeInClearPlayback?.();
    await this.options.driver.setPushToTalkWatch?.(false).catch(() => undefined);
    await this.options.driver.disarm().catch(() => undefined);
    this.options.onStatusChange?.('paused_by_human');
    this.options.send({
      type: 'hotkey_kill',
      control_generation: this.controlGeneration,
    });
  }

  /** Submits the local user's confirmation decision for a pending `skydive_act` high-risk action. */
  submitSkydiveConfirmDecision(
    approvalId: string,
    presentationHash: string,
    decision: 'approve' | 'deny',
  ): boolean {
    if (!this.activeSessionId || this.activeMode !== 'skydive_act') return false;
    this.options.send({
      type: 'skydive_confirm_decision',
      session_id: this.activeSessionId,
      approval_id: approvalId,
      presentation_hash: presentationHash,
      decision,
    });
    return true;
  }

  /** Explicitly hands control back to the active `skydive_act` session after a physical takeover. */
  async resumeControlAfterTakeover(): Promise<boolean> {
    if (!this.activeSessionId || this.activeMode !== 'skydive_act' || !this.pausedByHuman) {
      return false;
    }
    this.pausedByHuman = false;
    await this.options.driver.arm(this.controlGeneration);
    this.options.onStatusChange?.('active');
    this.options.send({
      type: 'skydive_resume_control',
      session_id: this.activeSessionId,
      control_generation: this.controlGeneration,
    });
    return true;
  }

  /**
   * Feeds a captured local microphone PCM16 frame through the VAD gate.
   * Suppresses silent frames and immediately emits `skydive_barge_in` on interruption.
   */
  pushMicrophonePcm16(
    pcm16Bytes: Uint8Array,
    sampleRate: 16000 | 24000,
    nowMs = Date.now(),
  ): boolean {
    if (!this.activeSessionId || !this.isSkydiveSession() || !this.micEnabled) {
      return false;
    }
    if (this.micMode === 'push_to_talk') {
      if (!this.pttActive) return false;
      this.pttSampleRate = sampleRate;
      this.pttSentAudio = true;
      this.options.send({
        type: 'skydive_audio_in',
        session_id: this.activeSessionId,
        pcm16_base64: Buffer.from(pcm16Bytes).toString('base64'),
        sample_rate: sampleRate,
      });
      return true;
    }
    const verdict = this.vad.processPcm16(pcm16Bytes, nowMs);
    if (verdict.bargeIn) {
      this.options.skydiveHooks?.onBargeInClearPlayback?.();
      this.options.send({ type: 'skydive_barge_in', session_id: this.activeSessionId });
    }
    if (!verdict.send) return false;
    this.options.send({
      type: 'skydive_audio_in',
      session_id: this.activeSessionId,
      pcm16_base64: Buffer.from(pcm16Bytes).toString('base64'),
      sample_rate: sampleRate,
    });
    return true;
  }

  /**
   * Captures a single display frame for Skydive live vision, enforcing local hard
   * safety blacklist/UIPI guards BEFORE frame-diff throttling.
   */
  async captureAndPushSkydiveFrame(nowMs = Date.now(), displayId?: string): Promise<boolean> {
    if (!this.activeSessionId || !this.isSkydiveSession() || !this.screenShareEnabled) {
      return false;
    }
    const fg = await this.options.driver.getForegroundWindow();
    this.overlay.onForegroundChanged(fg.process, fg.title);
    const safety = evaluateWindowSafety(fg);
    if (!safety.allowed) {
      this.frameDiff.reset();
      this.options.send({
        type: 'skydive_blocked',
        session_id: this.activeSessionId,
        error_code: safety.code,
        foreground_app: fg.process,
      });
      return false;
    }
    const displays = await this.options.driver.getDisplays();
    const target =
      (displayId ? displays.find((d) => d.display_id === displayId) : undefined) ??
      displays.find((d) => d.primary) ??
      displays[0];
    if (!target) return false;
    const frame = await this.options.driver.captureDisplay(target.display_id, 1280);
    const diff = this.frameDiff.evaluate(frame.screenshotBase64, nowMs);
    if (!diff.send) return false;
    this.options.send({
      type: 'skydive_video_frame',
      session_id: this.activeSessionId,
      display_id: target.display_id,
      width: frame.width,
      height: frame.height,
      foreground_app: fg.process,
      jpeg_base64: frame.screenshotBase64,
    });
    return true;
  }

  async start(): Promise<void> {
    await this.options.driver.start();
    this.options.send({
      type: 'hello',
      platform: 'windows',
      app_version: this.options.appVersion,
      capabilities: [
        'observe',
        'input',
        'overlay',
        'skydive_guide',
        'skydive_act',
        'physical_takeover',
        'hotkey_kill',
      ],
    });
    this.options.onStatusChange?.('dormant');
  }

  async stop(): Promise<void> {
    this.clearPttState(false);
    this.activeSessionId = null;
    this.activeMode = null;
    this.captures.clear();
    this.overlay.clearAll();
    this.frameDiff.reset();
    this.vad.reset();
    await this.options.driver.setPushToTalkWatch?.(false).catch(() => undefined);
    await this.options.driver.disarm().catch(() => undefined);
    await this.options.driver.stop();
  }

  async handleRawServerText(rawText: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      return;
    }
    const parsed = DesktopServerMessageSchema.safeParse(json);
    if (!parsed.success) return;
    await this.handleServerMessage(parsed.data);
  }

  async handleServerMessage(msg: DesktopServerMessage): Promise<void> {
    if (msg.type === 'session_lease') {
      this.activeSessionId = msg.session_id;
      this.activeMode = msg.mode;
      this.controlGeneration = msg.control_generation;
      this.pausedByHuman = false;
      this.captures.clear();
      this.frameDiff.reset();
      this.vad.reset();
      this.clearPttState(false);
      this.options.skydiveHooks?.onSessionLease?.(msg.session_id, msg.mode);
      this.syncDriverPttWatch();
      await this.options.driver.arm(this.controlGeneration);
      this.options.onStatusChange?.('active');
      return;
    }

    if (msg.type === 'session_end') {
      if (this.activeSessionId === msg.session_id) {
        this.clearPttState(false);
        this.activeSessionId = null;
        this.activeMode = null;
        this.pausedByHuman = false;
        this.captures.clear();
        this.overlay.clearAll();
        this.frameDiff.reset();
        this.vad.reset();
        this.options.skydiveHooks?.onBargeInClearPlayback?.();
        await this.options.driver.setPushToTalkWatch?.(false).catch(() => undefined);
        await this.options.driver.disarm();
        this.options.onStatusChange?.('dormant');
      }
      return;
    }

    if (msg.type === 'skydive_audio_out') {
      if (this.activeSessionId === msg.session_id) {
        this.vad.setAssistantSpeaking(true);
        this.options.skydiveHooks?.onAudioOut?.(msg.pcm16_base64, msg.sample_rate);
      }
      return;
    }

    if (msg.type === 'skydive_transcript') {
      if (this.activeSessionId === msg.session_id) {
        this.options.skydiveHooks?.onTranscript?.(msg.role, msg.text, msg.final);
      }
      return;
    }

    if (msg.type === 'skydive_status') {
      if (this.activeSessionId === msg.session_id || msg.state === 'ended') {
        this.options.skydiveHooks?.onStatus?.(msg);
      }
      return;
    }

    if (msg.type === 'skydive_barge_in_ack') {
      if (this.activeSessionId === msg.session_id) {
        this.vad.setAssistantSpeaking(false);
        this.options.skydiveHooks?.onBargeInClearPlayback?.();
      }
      return;
    }

    if (msg.type === 'skydive_confirm_request') {
      if (this.activeSessionId === msg.session_id) {
        this.options.skydiveHooks?.onConfirmRequest?.(msg);
      }
      return;
    }

    if (msg.type === 'skydive_confirm_cleared') {
      if (this.activeSessionId === msg.session_id) {
        this.options.skydiveHooks?.onConfirmCleared?.(msg);
      }
      return;
    }

    if (msg.type === 'skydive_control_resumed') {
      if (this.activeSessionId === msg.session_id) {
        this.controlGeneration = Math.max(this.controlGeneration, msg.control_generation);
        this.pausedByHuman = false;
        await this.options.driver.arm(this.controlGeneration);
        this.options.onStatusChange?.('active');
        this.options.skydiveHooks?.onControlResumed?.(msg);
      }
      return;
    }

    if (!this.activeSessionId) {
      if (msg.type === 'overlay_command') {
        this.options.send({
          type: 'overlay_ack',
          request_id: msg.request_id,
          ok: false,
          rendered_count: 0,
        });
        return;
      }
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: 'DESKTOP_ACTION_FAILED',
        message: 'desktop companion is dormant without an active session lease',
      });
      return;
    }

    if (msg.type === 'overlay_command') {
      if (this.pausedByHuman) {
        this.overlay.clearAll();
        this.options.send({
          type: 'overlay_ack',
          request_id: msg.request_id,
          ok: false,
          rendered_count: 0,
          cleared: true,
        });
        return;
      }
      const fg = await this.options.driver.getForegroundWindow();
      this.overlay.onForegroundChanged(fg.process, fg.title);
      const displays = await this.options.driver.getDisplays();
      const result = this.overlay.apply(msg.primitives, displays);
      this.options.send({
        type: 'overlay_ack',
        request_id: msg.request_id,
        ok: true,
        rendered_count: result.renderedCount,
        ...(result.cleared ? { cleared: true } : {}),
      });
      return;
    }

    if (msg.type === 'observe_request') {
      const fg = await this.options.driver.getForegroundWindow();
      this.overlay.onForegroundChanged(fg.process, fg.title);
      const verdict = evaluateWindowSafety(fg);
      if (!verdict.allowed) {
        this.options.send({
          type: 'action_result',
          request_id: msg.request_id,
          ok: false,
          error_code: verdict.code,
          foreground_app: fg.process,
          message:
            verdict.code === 'DESKTOP_APP_BLOCKED'
              ? 'foreground window is on the local non-overridable safety blacklist'
              : 'foreground window requires elevated privilege (UIPI blocked)',
        });
        return;
      }

      const displays = await this.options.driver.getDisplays();
      const target =
        (msg.display_id ? displays.find((d) => d.display_id === msg.display_id) : undefined) ??
        displays.find((d) => d.primary) ??
        displays[0];
      if (!target) {
        this.options.send({
          type: 'action_result',
          request_id: msg.request_id,
          ok: false,
          error_code: 'DESKTOP_ACTION_FAILED',
          message: 'no active display available',
        });
        return;
      }

      const frame = await this.options.driver.captureDisplay(target.display_id, 1280);
      const captureId = randomUUID();
      this.captures.record(captureId, target);
      this.options.send({
        type: 'observe_result',
        request_id: msg.request_id,
        capture_id: captureId,
        display_id: target.display_id,
        width: frame.width,
        height: frame.height,
        scale_factor: target.scale,
        foreground_app: fg.process,
        foreground_title: fg.title,
        screenshot_base64: frame.screenshotBase64,
      });
      return;
    }

    // action_request: hard local guardrail forbids all input injection in `skydive_guide` mode.
    if (this.activeMode === 'skydive_guide') {
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: 'DESKTOP_MODE_ACTION_FORBIDDEN',
        control_generation: this.controlGeneration,
        message: 'skydive_guide mode strictly forbids mouse/keyboard injection on this companion',
      });
      return;
    }
    if (this.pausedByHuman || msg.control_generation !== this.controlGeneration) {
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: 'DESKTOP_CONTROL_TAKEN_OVER',
        control_generation: this.controlGeneration,
        message: 'control generation superseded by local physical takeover',
      });
      return;
    }

    const fg = await this.options.driver.getForegroundWindow();
    this.overlay.onForegroundChanged(fg.process, fg.title);
    const verdict = evaluateWindowSafety(fg);
    if (!verdict.allowed) {
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: verdict.code,
        foreground_app: fg.process,
        message:
          verdict.code === 'DESKTOP_APP_BLOCKED'
            ? 'foreground window is blocked by local safety blacklist'
            : 'foreground window is elevated and protected by Windows UIPI',
      });
      return;
    }

    const action = msg.action;
    if (action.kind === 'wait') {
      await new Promise((r) => setTimeout(r, action.ms));
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: true,
        control_generation: this.controlGeneration,
        foreground_app: fg.process,
      });
      return;
    }

    if (action.kind === 'type_text') {
      await this.options.driver.typeText(action.text);
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: true,
        control_generation: this.controlGeneration,
        foreground_app: fg.process,
      });
      return;
    }

    if (action.kind === 'press_key') {
      await this.options.driver.pressKey(action.key, action.modifiers);
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: true,
        control_generation: this.controlGeneration,
        foreground_app: fg.process,
      });
      return;
    }

    const displays = await this.options.driver.getDisplays();
    const captureId = 'capture_id' in action ? action.capture_id : undefined;
    const targetDisplay = captureId
      ? this.captures.resolve(captureId, displays)
      : (displays.find((d) => d.display_id === action.display_id) ?? null);
    if (captureId && !targetDisplay) {
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: 'DESKTOP_STALE_CAPTURE',
        message: 'capture_id invalidated by display topology or DPI change; re-observe required',
      });
      return;
    }
    if (!targetDisplay) {
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: 'DESKTOP_ACTION_FAILED',
        message: `display ${action.display_id} not found`,
      });
      return;
    }

    if (action.kind === 'drag') {
      const from = mapNormalizedToPhysical(targetDisplay, action.from_x_norm, action.from_y_norm);
      const to = mapNormalizedToPhysical(targetDisplay, action.to_x_norm, action.to_y_norm);
      await this.options.driver.drag(from.x, from.y, to.x, to.y);
    } else if (action.kind === 'scroll') {
      const pt = mapNormalizedToPhysical(targetDisplay, action.x_norm, action.y_norm);
      await this.options.driver.scroll(pt.x, pt.y, action.delta_x, action.delta_y);
    } else if (action.kind === 'move') {
      const pt = mapNormalizedToPhysical(targetDisplay, action.x_norm, action.y_norm);
      await this.options.driver.move(pt.x, pt.y);
    } else {
      const pt = mapNormalizedToPhysical(targetDisplay, action.x_norm, action.y_norm);
      await this.options.driver.click(pt.x, pt.y, action.kind);
    }

    this.options.send({
      type: 'action_result',
      request_id: msg.request_id,
      ok: true,
      control_generation: this.controlGeneration,
      foreground_app: fg.process,
    });
  }
}

export interface DesktopWsClientOptions {
  apiBaseUrl: string;
  token: string;
  appVersion: string;
  driver: DesktopDriver;
  overlay?: DesktopOverlayController;
  skydiveHooks?: CompanionSkydiveHooks;
  onStatusChange?: (
    status: 'disconnected' | 'dormant' | 'active' | 'paused_by_human' | 'revoked',
  ) => void;
}

/**
 * Outbound encrypted WebSocket transport connecting the Windows companion to
 * Along's `/api/v1/desktop/agent-ws` control plane with bounded reconnect backoff.
 * Stops reconnecting permanently on revocation (`close code 4001`).
 */
export class DesktopWsClient {
  private ws: WebSocket | null = null;
  private agent: DesktopCompanionAgent | null = null;
  private stopped = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private framePumpTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private micEnabled = true;
  private micMode: SkydiveMicMode = 'free_mic';
  private screenShareEnabled = true;

  constructor(private readonly options: DesktopWsClientOptions) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  pushMicrophonePcm16(pcm16Bytes: Uint8Array, sampleRate: 16000 | 24000): boolean {
    return this.agent?.pushMicrophonePcm16(pcm16Bytes, sampleRate) ?? false;
  }

  setMicEnabled(enabled: boolean): void {
    this.micEnabled = enabled;
    this.agent?.setMicEnabled(enabled);
  }

  setMicMode(mode: SkydiveMicMode): void {
    this.micMode = mode;
    this.agent?.setMicMode(mode);
  }

  setPushToTalkUiPressed(pressed: boolean): void {
    this.agent?.setPushToTalkUiPressed(pressed);
  }

  setScreenShareEnabled(enabled: boolean): void {
    this.screenShareEnabled = enabled;
    this.agent?.setScreenShareEnabled(enabled);
  }

  submitSkydiveConfirmDecision(
    approvalId: string,
    presentationHash: string,
    decision: 'approve' | 'deny',
  ): boolean {
    return (
      this.agent?.submitSkydiveConfirmDecision(approvalId, presentationHash, decision) ?? false
    );
  }

  async resumeControlAfterTakeover(): Promise<boolean> {
    return (await this.agent?.resumeControlAfterTakeover()) ?? false;
  }

  async requestEmergencyStop(): Promise<void> {
    await this.agent?.requestEmergencyStop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.framePumpTimer) clearInterval(this.framePumpTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.framePumpTimer = null;
    this.reconnectTimer = null;
    if (this.ws) {
      try {
        this.ws.close(1000, 'shutdown');
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    if (this.agent) {
      await this.agent.stop();
      this.agent = null;
    }
  }

  private wsEndpoint(): string {
    const base = this.options.apiBaseUrl.replace(/\/+$/, '');
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    return `${wsBase}/api/v1/desktop/agent-ws`;
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = new WebSocket(this.wsEndpoint(), {
      headers: { Authorization: `Bearer ${this.options.token}` },
    } as never);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.attempt = 0;
      const agent = new DesktopCompanionAgent({
        appVersion: this.options.appVersion,
        driver: this.options.driver,
        overlay: this.options.overlay,
        ...(this.options.skydiveHooks ? { skydiveHooks: this.options.skydiveHooks } : {}),
        send: (msg) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
        },
        onStatusChange: (s) => this.options.onStatusChange?.(s),
      });
      this.agent = agent;
      agent.setMicEnabled(this.micEnabled);
      agent.setMicMode(this.micMode);
      agent.setScreenShareEnabled(this.screenShareEnabled);
      void agent.start();
      this.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat' }));
        }
      }, 25_000);
      // 1s Skydive vision frame pump (no-op unless a skydive_guide/skydive_act lease is active).
      this.framePumpTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          void this.agent?.captureAndPushSkydiveFrame().catch(() => undefined);
        }
      }, 1000);
    });

    ws.addEventListener('message', (ev) => {
      const text = typeof ev.data === 'string' ? ev.data : '';
      if (text && this.agent) void this.agent.handleRawServerText(text);
    });

    ws.addEventListener('close', (ev) => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.framePumpTimer) {
        clearInterval(this.framePumpTimer);
        this.framePumpTimer = null;
      }
      if (this.agent) {
        void this.agent.stop();
        this.agent = null;
      }
      this.ws = null;
      if (ev.code === 4001) {
        this.stopped = true;
        this.options.onStatusChange?.('revoked');
        return;
      }
      this.options.onStatusChange?.('disconnected');
      if (!this.stopped) {
        const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt++, 5));
        this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
      }
    });

    ws.addEventListener('error', () => {
      // Close event handles cleanup and backoff.
    });
  }
}
