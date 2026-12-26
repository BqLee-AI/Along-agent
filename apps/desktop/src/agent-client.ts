import { randomUUID } from 'node:crypto';
import {
  DesktopServerMessageSchema,
  type DesktopActionPayload,
  type DesktopAgentMessage,
  type DesktopServerMessage,
  type DesktopSessionMode,
  type DesktopSingleActionPayload,
  type DesktopWireObservation,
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
  private actionInFlight = false;
  private actArmIdleTimer: ReturnType<typeof setTimeout> | null = null;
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
      if (ev.type === 'human_takeover' && this.activeMode === 'skydive_guide') {
        return;
      }
      this.clearActArmIdleTimer();
      this.pausedByHuman = true;
      this.controlGeneration = Math.max(this.controlGeneration + 1, ev.controlGeneration);
      this.captures.clear();
      this.overlay.clearAll();
      this.overlay.updateSessionIndicatorStatus('已由你接管 · AI 已停手', true);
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
      if (this.activeSessionId && this.isSkydiveSession() && this.vad.flushStreamEnd()) {
        this.options.send({ type: 'skydive_audio_end', session_id: this.activeSessionId });
      }
    }
    this.syncDriverPttWatch();
  }

  setMicMode(mode: SkydiveMicMode): void {
    if (this.micMode === mode) return;
    this.micMode = mode;
    this.clearPttState(false);
    if (this.activeSessionId && this.isSkydiveSession() && this.vad.flushStreamEnd()) {
      this.options.send({ type: 'skydive_audio_end', session_id: this.activeSessionId });
    }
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
    for (const chunk of createPcm16SilenceChunks(this.pttSampleRate, 1000, 200)) {
      this.options.send({
        type: 'skydive_audio_in',
        session_id: this.activeSessionId,
        pcm16_base64: Buffer.from(chunk).toString('base64'),
        sample_rate: this.pttSampleRate,
      });
    }
    this.options.send({
      type: 'skydive_audio_end',
      session_id: this.activeSessionId,
    });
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

  private clearActArmIdleTimer(): void {
    if (this.actArmIdleTimer) {
      clearTimeout(this.actArmIdleTimer);
      this.actArmIdleTimer = null;
    }
  }

  /**
   * Arms physical mouse takeover right before a `skydive_act` pointer/keyboard
   * action; the idle disarm timer is scheduled AFTER the action completes so
   * multi-step batches stay protected throughout execution.
   */
  private async armForSkydiveAction(): Promise<void> {
    if (this.activeMode !== 'skydive_act') return;
    this.clearActArmIdleTimer();
    await this.options.driver.arm(this.controlGeneration);
  }

  private scheduleSkydiveActionDisarm(): void {
    if (this.activeMode !== 'skydive_act' || this.pausedByHuman) return;
    this.clearActArmIdleTimer();
    this.actArmIdleTimer = setTimeout(() => {
      this.actArmIdleTimer = null;
      if (this.activeMode === 'skydive_act' && !this.pausedByHuman && !this.actionInFlight) {
        void this.options.driver.disarm().catch(() => undefined);
      }
    }, 600);
  }

  private isOsNavigationAction(kind: string): boolean {
    return (
      kind === 'list_windows' ||
      kind === 'open_url' ||
      kind === 'launch_app' ||
      kind === 'focus_window'
    );
  }

  private isSkydiveSession(): boolean {
    return this.activeMode === 'skydive_guide' || this.activeMode === 'skydive_act';
  }

  /** Locally triggers the same immediate stop & generation bump as the global emergency hotkey. */
  async requestEmergencyStop(): Promise<void> {
    this.clearActArmIdleTimer();
    this.pausedByHuman = true;
    this.controlGeneration += 1;
    this.captures.clear();
    this.overlay.clearAll();
    this.overlay.updateSessionIndicatorStatus('已由你接管 · AI 已停手', true);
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
    this.clearActArmIdleTimer();
    await this.options.driver.disarm().catch(() => undefined);
    this.overlay.updateSessionIndicatorStatus('正在协同控制桌面…', false);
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
    if (verdict.streamEnded) {
      this.options.send({ type: 'skydive_audio_end', session_id: this.activeSessionId });
      return false;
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
    const frame =
      this.activeMode === 'skydive_act'
        ? await this.options.driver.captureDisplay(target.display_id, {
            maxEdgePx: 1280,
            annotate: true,
          })
        : await this.options.driver.captureDisplay(target.display_id, 1280);
    if (
      this.activeMode === 'skydive_act' &&
      !this.actionInFlight &&
      frame.elements &&
      frame.elements.length > 0
    ) {
      this.captures.record(randomUUID(), target, frame.elements);
    }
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
    this.clearActArmIdleTimer();
    this.clearPttState(false);
    this.activeSessionId = null;
    this.activeMode = null;
    this.captures.clear();
    this.overlay.clearAll();
    this.overlay.clearSessionIndicator();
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
      const sameLease = this.activeSessionId === msg.session_id && this.activeMode === msg.mode;
      this.activeSessionId = msg.session_id;
      this.activeMode = msg.mode;
      this.controlGeneration = msg.control_generation;
      this.pausedByHuman = false;
      this.clearActArmIdleTimer();
      if (!sameLease) {
        this.captures.clear();
        this.frameDiff.reset();
        this.vad.reset();
        this.clearPttState(false);
      }
      this.options.skydiveHooks?.onSessionLease?.(msg.session_id, msg.mode);
      this.syncDriverPttWatch();
      // Only arm immediately for turn-based sessions; skydive_guide never injects input,
      // and skydive_act arms on-demand during active action bursts so moving the mouse
      // right after clicking Start does not immediately lock the session as paused_by_human.
      if (msg.mode === 'turn_based') {
        await this.options.driver.arm(this.controlGeneration);
      } else {
        await this.options.driver.disarm().catch(() => undefined);
      }
      const leaseDisplays = await this.options.driver.getDisplays().catch(() => []);
      this.overlay.setSessionIndicator(leaseDisplays, {
        active: true,
        mode: msg.mode,
        pausedByHuman: false,
        statusText: msg.mode === 'turn_based' ? '准备操控桌面…' : '实时屏幕共享中',
        showPill: msg.mode === 'turn_based',
      });
      this.options.onStatusChange?.('active');
      return;
    }

    if (msg.type === 'session_end') {
      if (this.activeSessionId === msg.session_id) {
        this.clearActArmIdleTimer();
        this.clearPttState(false);
        this.activeSessionId = null;
        this.activeMode = null;
        this.pausedByHuman = false;
        this.captures.clear();
        this.overlay.clearAll();
        this.overlay.clearSessionIndicator();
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
        this.clearActArmIdleTimer();
        await this.options.driver.disarm().catch(() => undefined);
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
      try {
        this.overlay.updateSessionIndicatorStatus(msg.crop ? '正在局部放大查看…' : '正在查看屏幕…');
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

        const wantAnnotate = msg.crop ? false : msg.annotate !== false;
        const frame = await this.options.driver.captureDisplay(target.display_id, {
          maxEdgePx: 1280,
          annotate: wantAnnotate,
          ...(msg.crop ? { crop: msg.crop } : {}),
        });
        const captureId = randomUUID();
        if (!msg.crop) {
          this.captures.record(captureId, target, frame.elements ?? []);
        }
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
          ...(frame.elements && frame.elements.length > 0 ? { elements: frame.elements } : {}),
        });
      } catch (err) {
        this.options.send({
          type: 'action_result',
          request_id: msg.request_id,
          ok: false,
          error_code: 'DESKTOP_ACTION_FAILED',
          message: err instanceof Error ? err.message : 'desktop observe failed',
        });
      }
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
    const action = msg.action;
    const isOsNavigationAction =
      action.kind === 'list_windows' ||
      action.kind === 'open_url' ||
      action.kind === 'launch_app' ||
      action.kind === 'focus_window';
    if (!isOsNavigationAction) {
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
    }

    this.overlay.updateSessionIndicatorStatus(this.describeActionForIndicator(action));

    if (action.kind === 'list_windows') {
      const windows = (await this.options.driver.listWindows?.()) ?? [];
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: true,
        control_generation: this.controlGeneration,
        foreground_app: fg.process,
        windows,
      });
      return;
    }

    const needsInputArm = action.kind !== 'wait' && !this.isOsNavigationAction(action.kind);
    if (needsInputArm) {
      await this.armForSkydiveAction();
    }

    this.actionInFlight = true;
    try {
      if (action.kind === 'batch') {
        let completedSteps = 0;
        let latestFg = fg.process;
        let settleMs = 300;
        for (const step of action.steps) {
          if (this.pausedByHuman || msg.control_generation !== this.controlGeneration) {
            this.options.send({
              type: 'action_result',
              request_id: msg.request_id,
              ok: false,
              error_code: 'DESKTOP_CONTROL_TAKEN_OVER',
              control_generation: this.controlGeneration,
              foreground_app: latestFg,
              completed_steps: completedSteps,
              message: 'control generation superseded by local physical takeover during batch',
            });
            return;
          }
          const stepFg = await this.options.driver.getForegroundWindow();
          latestFg = stepFg.process;
          if (!this.isOsNavigationAction(step.kind)) {
            const stepVerdict = evaluateWindowSafety(stepFg);
            if (!stepVerdict.allowed) {
              this.options.send({
                type: 'action_result',
                request_id: msg.request_id,
                ok: false,
                error_code: stepVerdict.code,
                foreground_app: stepFg.process,
                completed_steps: completedSteps,
                message:
                  stepVerdict.code === 'DESKTOP_APP_BLOCKED'
                    ? 'foreground window is blocked by local safety blacklist'
                    : 'foreground window is elevated and protected by Windows UIPI',
              });
              return;
            }
          }
          this.overlay.updateSessionIndicatorStatus(
            `步骤 ${completedSteps + 1}/${action.steps.length} · ${this.describeActionForIndicator(step)}`,
          );
          const stepOutcome = await this.executeSingleAction(step);
          if (!stepOutcome.ok) {
            this.options.send({
              type: 'action_result',
              request_id: msg.request_id,
              ok: false,
              error_code: stepOutcome.errorCode,
              message: stepOutcome.message,
              control_generation: this.controlGeneration,
              foreground_app: latestFg,
              completed_steps: completedSteps,
            });
            return;
          }
          completedSteps += 1;
          settleMs = Math.max(settleMs, this.postActionSettleMs(step));
          if (completedSteps < action.steps.length) {
            const gapMs =
              step.kind === 'open_url' || step.kind === 'launch_app'
                ? 600
                : step.kind === 'focus_window'
                  ? 260
                  : step.kind === 'wait'
                    ? 0
                    : 120;
            if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
          }
        }

        const postObs = await this.capturePostActionObservation(settleMs);
        this.options.send({
          type: 'action_result',
          request_id: msg.request_id,
          ok: true,
          control_generation: this.controlGeneration,
          foreground_app: postObs?.foreground_app ?? latestFg,
          completed_steps: completedSteps,
          ...(postObs ? { observation: postObs } : {}),
        });
        return;
      }

      const singleOutcome = await this.executeSingleAction(action);
      if (!singleOutcome.ok) {
        this.options.send({
          type: 'action_result',
          request_id: msg.request_id,
          ok: false,
          error_code: singleOutcome.errorCode,
          message: singleOutcome.message,
          control_generation: this.controlGeneration,
          foreground_app: fg.process,
        });
        return;
      }

      const postObs = await this.capturePostActionObservation(this.postActionSettleMs(action));
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: true,
        control_generation: this.controlGeneration,
        foreground_app: postObs?.foreground_app ?? singleOutcome.foregroundApp ?? fg.process,
        ...(postObs ? { observation: postObs } : {}),
      });
    } catch (err) {
      this.options.send({
        type: 'action_result',
        request_id: msg.request_id,
        ok: false,
        error_code: 'DESKTOP_ACTION_FAILED',
        control_generation: this.controlGeneration,
        foreground_app: fg.process,
        message: err instanceof Error ? err.message : 'desktop action execution failed',
      });
    } finally {
      this.actionInFlight = false;
      if (needsInputArm) {
        this.scheduleSkydiveActionDisarm();
      }
    }
  }

  private describeActionForIndicator(action: DesktopActionPayload): string {
    switch (action.kind) {
      case 'open_url':
        return '正在打开网页…';
      case 'launch_app':
        return `正在启动 ${action.app}…`;
      case 'focus_window':
        return `正在切换窗口 ${action.process ?? action.title ?? ''}…`.trim();
      case 'list_windows':
        return '正在读取已打开窗口…';
      case 'click_element':
      case 'double_click_element':
        return `正在点击控件 [${action.element_id}]…`;
      case 'click':
      case 'double_click':
      case 'right_click':
        return '正在点击界面…';
      case 'type_text':
        return '正在输入文字…';
      case 'press_key':
        return `正在按键 ${action.modifiers.length ? `${action.modifiers.join('+')}+` : ''}${action.key}…`;
      case 'scroll':
        return '正在滚动页面…';
      case 'drag':
        return '正在拖拽…';
      case 'move':
        return '正在移动光标…';
      case 'wait':
        return '等待界面响应…';
      case 'batch':
        return `正在执行 ${action.steps.length} 步连续操作…`;
    }
  }

  private postActionSettleMs(action: DesktopSingleActionPayload): number {
    if (action.kind === 'wait' || action.kind === 'move' || action.kind === 'list_windows') {
      return 0;
    }
    if (action.kind === 'launch_app') return 1500;
    if (action.kind === 'open_url') return 900;
    if (action.kind === 'type_text') return 450;
    if (action.kind === 'focus_window') return 350;
    if (action.kind === 'scroll') return 220;
    return 350;
  }

  private async executeSingleAction(
    action: DesktopSingleActionPayload,
  ): Promise<
    | { ok: true; foregroundApp?: string }
    | { ok: false; errorCode: 'DESKTOP_STALE_CAPTURE' | 'DESKTOP_ACTION_FAILED'; message: string }
  > {
    if (action.kind === 'wait') {
      await new Promise((r) => setTimeout(r, action.ms));
      return { ok: true };
    }
    if (action.kind === 'type_text') {
      await this.options.driver.typeText(action.text);
      return { ok: true };
    }
    if (action.kind === 'press_key') {
      await this.options.driver.pressKey(action.key, action.modifiers);
      return { ok: true };
    }
    if (action.kind === 'open_url') {
      if (!this.options.driver.openUrl) {
        return {
          ok: false,
          errorCode: 'DESKTOP_ACTION_FAILED',
          message: 'open_url is not supported by this desktop driver',
        };
      }
      try {
        await this.options.driver.openUrl(action.url);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          errorCode: 'DESKTOP_ACTION_FAILED',
          message: err instanceof Error ? err.message : 'failed to open url',
        };
      }
    }
    if (action.kind === 'launch_app') {
      if (!this.options.driver.launchApp) {
        return {
          ok: false,
          errorCode: 'DESKTOP_ACTION_FAILED',
          message: 'launch_app is not supported by this desktop driver',
        };
      }
      try {
        await this.options.driver.launchApp(action.app);
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          errorCode: 'DESKTOP_ACTION_FAILED',
          message: err instanceof Error ? err.message : 'failed to launch app',
        };
      }
    }
    if (action.kind === 'focus_window') {
      if (!this.options.driver.focusWindow) {
        return {
          ok: false,
          errorCode: 'DESKTOP_ACTION_FAILED',
          message: 'focus_window is not supported by this desktop driver',
        };
      }
      try {
        const focused = await this.options.driver.focusWindow({
          ...(action.process ? { process: action.process } : {}),
          ...(action.title ? { title: action.title } : {}),
        });
        return { ok: true, foregroundApp: focused.process };
      } catch (err) {
        return {
          ok: false,
          errorCode: 'DESKTOP_ACTION_FAILED',
          message: err instanceof Error ? err.message : 'matching window not found',
        };
      }
    }
    if (action.kind === 'list_windows') {
      return { ok: true };
    }

    const displays = await this.options.driver.getDisplays();
    if (action.kind === 'click_element' || action.kind === 'double_click_element') {
      const resolved = this.captures.resolveElement(action.element_id, action.capture_id, displays);
      if (!resolved) {
        return {
          ok: false,
          errorCode: 'DESKTOP_STALE_CAPTURE',
          message: `element [${action.element_id}] not found in capture; re-observe required`,
        };
      }
      const pt = mapNormalizedToPhysical(
        resolved.display,
        resolved.element.x_norm,
        resolved.element.y_norm,
      );
      await this.options.driver.click(
        pt.x,
        pt.y,
        action.kind === 'double_click_element' ? 'double_click' : 'click',
      );
      return { ok: true };
    }

    if (!('display_id' in action)) {
      return { ok: false, errorCode: 'DESKTOP_ACTION_FAILED', message: 'unsupported action' };
    }

    const captureId = 'capture_id' in action ? action.capture_id : undefined;
    const targetDisplay = captureId
      ? this.captures.resolve(captureId, displays)
      : (displays.find((d) => d.display_id === action.display_id) ??
        displays.find((d) => d.primary) ??
        displays[0] ??
        null);
    if (captureId && !targetDisplay) {
      return {
        ok: false,
        errorCode: 'DESKTOP_STALE_CAPTURE',
        message: 'capture_id invalidated by display topology or DPI change; re-observe required',
      };
    }
    if (!targetDisplay) {
      return {
        ok: false,
        errorCode: 'DESKTOP_ACTION_FAILED',
        message: `display ${action.display_id} not found`,
      };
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
    return { ok: true };
  }

  /**
   * Automatically captures a fresh Set-of-Mark annotated frame after a mutating
   * turn-based action so the model sees the updated screen immediately in the
   * same tool result without wasting an extra LLM round-trip on `observe`.
   */
  private async capturePostActionObservation(
    settleMs: number,
  ): Promise<DesktopWireObservation | null> {
    if (
      (this.activeMode !== 'turn_based' && this.activeMode !== 'skydive_act') ||
      this.pausedByHuman
    ) {
      return null;
    }
    if (settleMs > 0) {
      await new Promise((r) => setTimeout(r, settleMs));
    }
    if (
      this.pausedByHuman ||
      (this.activeMode !== 'turn_based' && this.activeMode !== 'skydive_act')
    ) {
      return null;
    }
    try {
      const afterFg = await this.options.driver.getForegroundWindow();
      this.overlay.onForegroundChanged(afterFg.process, afterFg.title);
      if (!evaluateWindowSafety(afterFg).allowed) return null;
      const displays = await this.options.driver.getDisplays();
      const target = displays.find((d) => d.primary) ?? displays[0];
      if (!target) return null;
      const frame = await this.options.driver.captureDisplay(target.display_id, {
        maxEdgePx: 1280,
        annotate: true,
      });
      const captureId = randomUUID();
      this.captures.record(captureId, target, frame.elements ?? []);
      return {
        capture_id: captureId,
        display_id: target.display_id,
        width: frame.width,
        height: frame.height,
        scale_factor: target.scale,
        foreground_app: afterFg.process,
        foreground_title: afterFg.title,
        screenshot_base64: frame.screenshotBase64,
        ...(frame.elements && frame.elements.length > 0 ? { elements: frame.elements } : {}),
      };
    } catch {
      return null;
    }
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
  /** Override WebSocket creation (used by tests to simulate runtime WS quirks). */
  createWebSocket?: (url: string, headers: Record<string, string>) => WebSocket;
  reconnectBaseDelayMs?: number;
  connectTimeoutMs?: number;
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
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private framePumpTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping: Promise<void> = Promise.resolve();
  private attempt = 0;
  private micEnabled = true;
  private micMode: SkydiveMicMode = 'free_mic';
  private screenShareEnabled = true;

  constructor(private readonly options: DesktopWsClientOptions) {}

  start(): void {
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  }

  reconnectNow(): void {
    if (this.stopped) {
      this.stopped = false;
    }
    this.attempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      this.clearConnectionTimers();
      this.stopActiveAgent();
      try {
        old.close(1000, 'manual_reconnect');
      } catch {
        // Ignore close errors on stale socket.
      }
    }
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

  private clearConnectionTimers(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.framePumpTimer) {
      clearInterval(this.framePumpTimer);
      this.framePumpTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const baseDelay = Math.max(10, this.options.reconnectBaseDelayMs ?? 1000);
    const delayMs = Math.min(5_000, baseDelay * 2 ** Math.min(this.attempt++, 3));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private handleSocketClosed(ws: WebSocket, code?: number): void {
    if (this.ws !== ws) return;
    this.clearConnectionTimers();
    this.stopActiveAgent();
    this.ws = null;
    try {
      ws.close();
    } catch {
      // Ignore close errors on already-failed or closed sockets.
    }
    if (code === 4001) {
      this.stopped = true;
      this.options.onStatusChange?.('revoked');
      return;
    }
    this.options.onStatusChange?.('disconnected');
    this.scheduleReconnect();
  }

  private stopActiveAgent(): void {
    const active = this.agent;
    this.agent = null;
    if (!active) return;
    this.stopping = this.stopping
      .catch(() => undefined)
      .then(() => active.stop())
      .catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearConnectionTimers();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      try {
        old.close(1000, 'shutdown');
      } catch {
        // Ignore close errors.
      }
    }
    this.stopActiveAgent();
    await this.stopping;
  }

  private wsEndpoint(): string {
    const base = this.options.apiBaseUrl.replace(/\/+$/, '');
    const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    return `${wsBase}/api/v1/desktop/agent-ws`;
  }

  private connect(): void {
    if (this.stopped) return;
    const headers = { Authorization: `Bearer ${this.options.token}` };
    let ws: WebSocket;
    try {
      ws = this.options.createWebSocket
        ? this.options.createWebSocket(this.wsEndpoint(), headers)
        : new WebSocket(this.wsEndpoint(), { headers } as never);
    } catch {
      this.options.onStatusChange?.('disconnected');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    const connectTimeoutMs = Math.max(50, this.options.connectTimeoutMs ?? 15_000);
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      this.handleSocketClosed(ws);
    }, connectTimeoutMs);

    ws.addEventListener('open', () => {
      if (this.stopped || this.ws !== ws) {
        try {
          ws.close(1000, 'stale');
        } catch {
          // Ignore close errors.
        }
        return;
      }
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.attempt = 0;
      const agent = new DesktopCompanionAgent({
        appVersion: this.options.appVersion,
        driver: this.options.driver,
        overlay: this.options.overlay,
        ...(this.options.skydiveHooks ? { skydiveHooks: this.options.skydiveHooks } : {}),
        send: (msg) => {
          if (this.ws === ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
        },
        onStatusChange: (s) => this.options.onStatusChange?.(s),
      });
      this.agent = agent;
      agent.setMicEnabled(this.micEnabled);
      agent.setMicMode(this.micMode);
      agent.setScreenShareEnabled(this.screenShareEnabled);
      // Serialize incoming WS messages behind `agent.start()` so a `session_lease` pushed
      // immediately upon reconnect never races ahead of `win32-helper.exe` startup.
      let inboundChain: Promise<void> = this.stopping
        .catch(() => undefined)
        .then(() => {
          if (this.stopped || this.ws !== ws || this.agent !== agent) return;
          return agent.start();
        })
        .catch(() => {
          if (this.ws === ws) {
            try {
              ws.close(1011, 'driver_start_failed');
            } catch {
              // Close handler triggers clean backoff reconnect.
            }
          }
        });
      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        const text = typeof ev.data === 'string' ? ev.data : '';
        if (!text) return;
        inboundChain = inboundChain
          .then(() => {
            if (this.ws !== ws || this.agent !== agent) return;
            return agent.handleRawServerText(text);
          })
          .catch(() => undefined);
      });
      this.clearConnectionTimers();
      this.heartbeatTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'heartbeat' }));
        }
      }, 25_000);
      // 1s Skydive vision frame pump (no-op unless a skydive_guide/skydive_act lease is active).
      this.framePumpTimer = setInterval(() => {
        if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
          void this.agent?.captureAndPushSkydiveFrame().catch(() => undefined);
        }
      }, 1000);
    });

    ws.addEventListener('close', (ev) => {
      this.handleSocketClosed(ws, ev.code);
    });

    ws.addEventListener('error', () => {
      // Electron / Node 22 undici WebSocket emits `error` WITHOUT a subsequent `close`
      // when handshake fails (e.g. ECONNREFUSED or HTTP 500 during API restart).
      // Tear down idempotently and schedule backoff reconnect here too.
      this.handleSocketClosed(ws);
    });
  }
}
