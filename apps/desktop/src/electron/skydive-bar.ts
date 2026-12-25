import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DesktopServerMessage } from '@along/contracts';
import type { SkydiveMicMode } from '../vad.js';

export interface SkydiveBarPendingConfirmation {
  approvalId: string;
  presentationHash?: string;
  actionSummary: string;
  reason: 'high_risk_action' | 'out_of_scope_app';
}

export interface SkydiveBarStatusSnapshot {
  sessionId: string;
  mode: 'skydive_guide' | 'skydive_act';
  state: 'connecting' | 'live' | 'reconnecting' | 'ended';
  activeSec: number;
  maxDurationSec: number;
  remainingDailySec: number;
  micEnabled: boolean;
  micMode?: SkydiveMicMode;
  pttActive?: boolean;
  screenEnabled: boolean;
  pausedByHuman?: boolean;
  pendingConfirmation?: SkydiveBarPendingConfirmation | null;
  lastTranscript?: string;
}

export interface SkydiveBarWindowOptions {
  width: number;
  height: number;
  frame: false;
  transparent: true;
  focusable: false;
  skipTaskbar: true;
  alwaysOnTop: true;
  resizable: false;
  show: false;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
    preload?: string;
  };
}

export interface SkydiveBarWindow {
  setAlwaysOnTop(flag: boolean, level?: string): void;
  showInactive(): void;
  hide(): void;
  close(): void;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void> | void;
  webContents: {
    executeJavaScript(code: string): Promise<unknown> | void;
    send?(channel: string, ...args: unknown[]): void;
    once?(event: string, listener: () => void): void;
  };
}

export type SkydiveBarWindowCtor = new (options: SkydiveBarWindowOptions) => SkydiveBarWindow;

/**
 * Chromium `getUserMedia` audio constraints enforcing built-in hardware/software
 * acoustic echo cancellation (AEC), noise suppression, and auto-gain control so
 * assistant voice playback never leaks back into the microphone to cause false barge-ins.
 */
export const SKYDIVE_AUDIO_CONSTRAINTS = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
    sampleRate: 16000,
  },
  video: false,
} as const;

const SKYDIVE_BAR_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; background: transparent;
    font-family: "Segoe UI", system-ui, sans-serif; color: #f8fafc; overflow: hidden; user-select: none;
  }
  .wrap { display: flex; flex-direction: column; gap: 6px; padding: 4px; }
  .bar {
    display: flex; align-items: center; gap: 8px; padding: 7px 12px;
    border-radius: 999px; background: rgba(15, 23, 42, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.35); font-size: 12px;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; flex-shrink: 0; }
  .dot.reconnecting { background: #f59e0b; }
  .dot.paused { background: #ef4444; }
  .dot.speaking { box-shadow: 0 0 0 4px rgba(34, 197, 94, 0.35); }
  .pill { padding: 2px 8px; border-radius: 999px; background: rgba(37, 99, 235, 0.32); font-weight: 600; white-space: nowrap; }
  .timer { font-variant-numeric: tabular-nums; color: #cbd5e1; white-space: nowrap; }
  .transcript { flex: 1; min-width: 80px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #e2e8f0; }
  button {
    cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.35); background: rgba(30, 41, 59, 0.9);
    color: #f8fafc; border-radius: 999px; padding: 3px 9px; font-size: 11px; font-weight: 600; white-space: nowrap;
  }
  button.off { opacity: 0.55; }
  button.mode-ptt { background: rgba(14, 116, 144, 0.85); border-color: rgba(56, 189, 248, 0.7); }
  button.ptt-hold { background: rgba(30, 64, 175, 0.88); border-color: rgba(96, 165, 250, 0.75); }
  button.ptt-hold.active { background: rgba(22, 163, 74, 0.95); border-color: rgba(134, 239, 172, 0.9); box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.35); }
  button.danger { background: rgba(220, 38, 38, 0.85); border-color: rgba(248, 113, 113, 0.7); }
  button.ok { background: rgba(22, 163, 74, 0.88); border-color: rgba(74, 222, 128, 0.7); }
  .confirm {
    display: none; align-items: center; gap: 8px; padding: 7px 12px; border-radius: 12px;
    background: rgba(120, 53, 15, 0.95); border: 1px solid rgba(251, 191, 36, 0.6); font-size: 12px;
  }
  .confirm.visible { display: flex; }
  .confirm-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="bar" id="bar">
      <span class="dot" id="dot"></span>
      <span class="pill" id="mode">Skydive 指导</span>
      <span class="timer" id="timer">00:00 / 10:00</span>
      <span class="transcript" id="transcript">正在开启麦克风…</span>
      <button type="button" id="micModeBtn" title="切换自由麦 / 按住说话">自由麦</button>
      <button type="button" id="pttBtn" class="ptt-hold" style="display:none" title="按住此按钮或键盘右Ctrl说话">按住说话(右Ctrl)</button>
      <button type="button" id="micBtn">麦:开</button>
      <button type="button" id="scrBtn">屏:开</button>
      <button type="button" id="resumeBtn" class="ok" style="display:none">交回控制</button>
      <button type="button" id="stopBtn" class="danger">急停</button>
    </div>
    <div class="confirm" id="confirmBar">
      <span class="confirm-text" id="confirmText"></span>
      <button type="button" id="approveBtn" class="ok">确认执行</button>
      <button type="button" id="denyBtn" class="danger">拒绝</button>
    </div>
  </div>
<script>
const AUDIO_CONSTRAINTS = ${JSON.stringify(SKYDIVE_AUDIO_CONSTRAINTS)};
let currentState = null;
let micStream = null;
let captureCtx = null;
let captureProc = null;
let muteGain = null;
let micStarting = false;
let micStatusText = '';
let playCtx = null;
let playNextTime = 0;
let activeSources = [];

function fmt(sec) {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

function downsampleTo16kPcm16(input, inRate) {
  const outRate = 16000;
  if (inRate === outRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return new Uint8Array(out.buffer);
  }
  const ratio = inRate / outRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(input.length - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, input[idx]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

function setTranscriptFallback(text) {
  micStatusText = text;
  const tr = document.getElementById('transcript');
  if (tr && (!currentState || (!currentState.lastTranscript && !currentState.pendingConfirmation))) {
    tr.textContent = text;
  }
}

async function ensureMicRunning(shouldRun) {
  if (!shouldRun) {
    micStarting = false;
    if (captureProc) { try { captureProc.disconnect(); } catch {} captureProc = null; }
    if (muteGain) { try { muteGain.disconnect(); } catch {} muteGain = null; }
    if (captureCtx) { try { await captureCtx.close(); } catch {} captureCtx = null; }
    if (micStream) {
      for (const t of micStream.getTracks()) t.stop();
      micStream = null;
    }
    return;
  }
  if (micStream || micStarting) return;
  if (!window.alongSkydive) {
    setTranscriptFallback('桌面音频桥未就绪');
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setTranscriptFallback('当前上下文不支持麦克风采集');
    return;
  }
  micStarting = true;
  try {
    micStream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    captureCtx = new AudioCtx({ sampleRate: 16000 });
    if (captureCtx.state === 'suspended') {
      await captureCtx.resume();
    }
    const src = captureCtx.createMediaStreamSource(micStream);
    captureProc = captureCtx.createScriptProcessor(1024, 1, 1);
    muteGain = captureCtx.createGain();
    muteGain.gain.value = 0;
    const dot = document.getElementById('dot');
    captureProc.onaudioprocess = (ev) => {
      if (!currentState || !currentState.micEnabled || currentState.state === 'ended') return;
      const isPtt = currentState.micMode === 'push_to_talk';
      if (isPtt && !currentState.pttActive) {
        if (dot) dot.classList.remove('speaking');
        return;
      }
      const samples = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
      const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
      if (dot) dot.classList.toggle('speaking', isPtt ? Boolean(currentState.pttActive) : rms >= 0.015);
      const pcm = downsampleTo16kPcm16(samples, captureCtx.sampleRate);
      window.alongSkydive.pushAudioIn(pcm, 16000);
    };
    src.connect(captureProc);
    captureProc.connect(muteGain);
    muteGain.connect(captureCtx.destination);
    setTranscriptFallback(
      currentState && currentState.micMode === 'push_to_talk'
        ? '按住右Ctrl或按钮说话（已屏蔽旁人）'
        : '麦克风已就绪，请直接说话…',
    );
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    setTranscriptFallback('麦克风启动失败: ' + msg);
  } finally {
    micStarting = false;
  }
}

window.__alongClearSkydivePlayback = function() {
  for (const node of activeSources) {
    try { node.stop(); } catch {}
  }
  activeSources = [];
  if (playCtx) playNextTime = playCtx.currentTime;
};

window.__alongPlaySkydiveAudio = function(pcm16Base64, sampleRate) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!playCtx) playCtx = new AudioCtx();
    if (playCtx.state === 'suspended') void playCtx.resume();
    const bin = atob(pcm16Base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pcm = new Int16Array(bytes.buffer);
    const buf = playCtx.createBuffer(1, pcm.length, sampleRate || 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const node = playCtx.createBufferSource();
    node.buffer = buf;
    node.connect(playCtx.destination);
    const startAt = Math.max(playCtx.currentTime, playNextTime);
    node.start(startAt);
    playNextTime = startAt + buf.duration;
    activeSources.push(node);
    node.onended = () => {
      activeSources = activeSources.filter((n) => n !== node);
    };
  } catch {}
};

if (window.alongSkydive) {
  window.alongSkydive.onAudioOut((b64, rate) => window.__alongPlaySkydiveAudio(b64, rate));
  window.alongSkydive.onClearPlayback(() => window.__alongClearSkydivePlayback());
}

document.getElementById('micModeBtn')?.addEventListener('click', () => {
  if (!currentState || !window.alongSkydive) return;
  const next = currentState.micMode === 'push_to_talk' ? 'free_mic' : 'push_to_talk';
  window.alongSkydive.setMicMode(next);
});
const pttBtnEl = document.getElementById('pttBtn');
if (pttBtnEl) {
  let holdingPtt = false;
  const releasePtt = () => {
    if (!holdingPtt) return;
    holdingPtt = false;
    window.alongSkydive?.setPttPressed(false);
  };
  pttBtnEl.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    if (!currentState || currentState.micMode !== 'push_to_talk' || !currentState.micEnabled) return;
    holdingPtt = true;
    try { pttBtnEl.setPointerCapture(ev.pointerId); } catch {}
    window.alongSkydive?.setPttPressed(true);
  });
  pttBtnEl.addEventListener('pointerup', releasePtt);
  pttBtnEl.addEventListener('pointercancel', releasePtt);
  pttBtnEl.addEventListener('lostpointercapture', releasePtt);
  window.addEventListener('blur', releasePtt);
}
document.getElementById('micBtn')?.addEventListener('click', () => {
  if (!currentState || !window.alongSkydive) return;
  window.alongSkydive.setMicEnabled(!currentState.micEnabled);
});
document.getElementById('scrBtn')?.addEventListener('click', () => {
  if (!currentState || !window.alongSkydive) return;
  window.alongSkydive.setScreenEnabled(!currentState.screenEnabled);
});
document.getElementById('stopBtn')?.addEventListener('click', () => {
  window.__alongClearSkydivePlayback();
  void ensureMicRunning(false);
  window.alongSkydive?.emergencyStop();
});
document.getElementById('resumeBtn')?.addEventListener('click', () => {
  window.alongSkydive?.resumeControl();
});
document.getElementById('approveBtn')?.addEventListener('click', () => {
  const c = currentState && currentState.pendingConfirmation;
  if (c && c.presentationHash) window.alongSkydive?.decideConfirm(c.approvalId, c.presentationHash, 'approve');
});
document.getElementById('denyBtn')?.addEventListener('click', () => {
  const c = currentState && currentState.pendingConfirmation;
  if (c && c.presentationHash) window.alongSkydive?.decideConfirm(c.approvalId, c.presentationHash, 'deny');
});

window.__alongUpdateSkydiveBar = function(st) {
  currentState = st;
  const dot = document.getElementById('dot');
  const mode = document.getElementById('mode');
  const timer = document.getElementById('timer');
  const tr = document.getElementById('transcript');
  const micModeBtn = document.getElementById('micModeBtn');
  const pttBtn = document.getElementById('pttBtn');
  const micBtn = document.getElementById('micBtn');
  const scrBtn = document.getElementById('scrBtn');
  const resumeBtn = document.getElementById('resumeBtn');
  const confirmBar = document.getElementById('confirmBar');
  const confirmText = document.getElementById('confirmText');
  const isPtt = st.micMode === 'push_to_talk';
  const pttLive = isPtt && Boolean(st.pttActive) && Boolean(st.micEnabled);
  if (dot) {
    dot.className =
      'dot' +
      (st.pausedByHuman ? ' paused' : st.state === 'reconnecting' ? ' reconnecting' : '') +
      (pttLive ? ' speaking' : '');
  }
  if (mode) {
    mode.textContent = st.pausedByHuman
      ? '人工已接管'
      : st.mode === 'skydive_guide'
        ? 'Skydive 指导 (只看不控)'
        : 'Skydive 语音直控';
  }
  if (timer) timer.textContent = fmt(st.activeSec) + ' / ' + fmt(st.maxDurationSec);
  if (micModeBtn) {
    micModeBtn.textContent = isPtt ? '按住说话' : '自由麦';
    micModeBtn.className = isPtt ? 'mode-ptt' : '';
  }
  if (pttBtn) {
    pttBtn.style.display = isPtt && st.micEnabled ? 'inline-block' : 'none';
    pttBtn.textContent = pttLive ? '正在收音(松开发送)' : '按住说话(右Ctrl)';
    pttBtn.className = pttLive ? 'ptt-hold active' : 'ptt-hold';
  }
  if (tr) {
    if (st.pendingConfirmation) tr.textContent = '待确认: ' + st.pendingConfirmation.actionSummary;
    else if (pttLive) tr.textContent = '正在收音，松开即发送…';
    else if (st.lastTranscript) tr.textContent = st.lastTranscript;
    else if (isPtt && st.micEnabled) tr.textContent = '按住右Ctrl或按钮说话（已屏蔽旁人）';
    else if (micStatusText) tr.textContent = micStatusText;
  }
  if (micBtn) {
    micBtn.textContent = st.micEnabled ? '麦:开' : '麦:关';
    micBtn.className = st.micEnabled ? '' : 'off';
  }
  if (scrBtn) {
    scrBtn.textContent = st.screenEnabled ? '屏:开' : '屏:关';
    scrBtn.className = st.screenEnabled ? '' : 'off';
  }
  if (resumeBtn) {
    resumeBtn.style.display = st.pausedByHuman && st.mode === 'skydive_act' ? 'inline-block' : 'none';
  }
  if (confirmBar && confirmText) {
    if (st.pendingConfirmation) {
      confirmText.textContent = '高危确认：' + st.pendingConfirmation.actionSummary;
      confirmBar.className = 'confirm visible';
    } else {
      confirmBar.className = 'confirm';
    }
  }
  void ensureMicRunning(st.state !== 'ended' && Boolean(st.micEnabled));
  if (st.state === 'ended') window.__alongClearSkydivePlayback();
};
</script>
</body>
</html>`;

export const SKYDIVE_BAR_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(SKYDIVE_BAR_HTML)}`;

/**
 * Materializes the floating Skydive bar HTML on local disk and returns its `file://` URL.
 * Chromium treats `data:` URLs as opaque insecure origins where `navigator.mediaDevices` is
 * `undefined`; loading from `file://` keeps `sandbox: true` while enabling Web Audio AEC mic capture.
 */
export function ensureSkydiveBarFileUrl(uiDir: string): string {
  mkdirSync(uiDir, { recursive: true });
  const filePath = join(uiDir, 'skydive-bar.html');
  writeFileSync(filePath, SKYDIVE_BAR_HTML, 'utf8');
  return pathToFileURL(filePath).href;
}

/**
 * Non-focusable floating Electron status bar for Skydive sessions.
 * Displays live mode, elapsed/max timer, mic/screen toggles, high-risk confirmation
 * controls, and hosts Chromium Web Audio AEC mic capture + gapless PCM16 speaker playback.
 */
export class ElectronSkydiveBar {
  private win: SkydiveBarWindow | null = null;
  private snapshot: SkydiveBarStatusSnapshot | null = null;

  constructor(
    private readonly WindowCtor: SkydiveBarWindowCtor,
    private readonly preloadPath?: string,
    private readonly uiDir?: string,
  ) {}

  update(snapshot: SkydiveBarStatusSnapshot): void {
    this.snapshot = snapshot;
    if (snapshot.state === 'ended') {
      this.clearPlayback();
      this.hide();
      return;
    }
    const win = this.ensureWindow();
    win.setAlwaysOnTop(true, 'floating');
    this.pushSnapshotToRenderer(win, snapshot);
    win.showInactive();
  }

  playAudioOut(pcm16Base64: string, sampleRate: 16000 | 24000): void {
    if (!this.win || this.win.isDestroyed()) return;
    if (typeof this.win.webContents.send === 'function') {
      this.win.webContents.send('along:skydive:audio-out', { pcm16Base64, sampleRate });
      return;
    }
    void Promise.resolve(
      this.win.webContents.executeJavaScript(
        `window.__alongPlaySkydiveAudio?.(${JSON.stringify(pcm16Base64)}, ${sampleRate});`,
      ),
    ).catch(() => undefined);
  }

  clearPlayback(): void {
    if (!this.win || this.win.isDestroyed()) return;
    if (typeof this.win.webContents.send === 'function') {
      this.win.webContents.send('along:skydive:clear-playback');
      return;
    }
    void Promise.resolve(
      this.win.webContents.executeJavaScript('window.__alongClearSkydivePlayback?.();'),
    ).catch(() => undefined);
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed()) {
      void Promise.resolve(
        this.win.webContents.executeJavaScript(
          'window.__alongUpdateSkydiveBar?.({ state: "ended", micEnabled: false, screenEnabled: false, activeSec: 0, maxDurationSec: 1, mode: "skydive_guide" });',
        ),
      ).catch(() => undefined);
      this.win.hide();
    }
  }

  dispose(): void {
    this.clearPlayback();
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = null;
    this.snapshot = null;
  }

  getSnapshot(): SkydiveBarStatusSnapshot | null {
    return this.snapshot;
  }

  private pushSnapshotToRenderer(win: SkydiveBarWindow, snapshot: SkydiveBarStatusSnapshot): void {
    const serialized = JSON.stringify(snapshot);
    void Promise.resolve(
      win.webContents.executeJavaScript(`window.__alongUpdateSkydiveBar?.(${serialized});`),
    ).catch(() => undefined);
  }

  private ensureWindow(): SkydiveBarWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new this.WindowCtor({
      width: 820,
      height: 96,
      frame: false,
      transparent: true,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      resizable: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...(this.preloadPath ? { preload: this.preloadPath } : {}),
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    win.webContents.once?.('did-finish-load', () => {
      if (this.snapshot && this.snapshot.state !== 'ended' && !win.isDestroyed()) {
        this.pushSnapshotToRenderer(win, this.snapshot);
      }
    });
    const url = this.uiDir ? ensureSkydiveBarFileUrl(this.uiDir) : SKYDIVE_BAR_DATA_URL;
    void Promise.resolve(win.loadURL(url)).catch(() => undefined);
    this.win = win;
    return win;
  }
}

export type SkydiveDownlinkEvent = Extract<
  DesktopServerMessage,
  { type: 'skydive_audio_out' | 'skydive_transcript' | 'skydive_status' | 'skydive_barge_in_ack' }
>;
