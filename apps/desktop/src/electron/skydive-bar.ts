import type { DesktopServerMessage } from '@along/contracts';

export interface SkydiveBarPendingConfirmation {
  approvalId: string;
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
    font-family: "Segoe UI", system-ui, sans-serif; color: #f8fafc; overflow: hidden;
  }
  .bar {
    display: flex; align-items: center; gap: 10px; padding: 8px 14px;
    border-radius: 999px; background: rgba(15, 23, 42, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.35); font-size: 12px;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #22c55e; flex-shrink: 0; }
  .dot.reconnecting { background: #f59e0b; }
  .pill { padding: 2px 8px; border-radius: 999px; background: rgba(37, 99, 235, 0.3); font-weight: 600; }
  .timer { font-variant-numeric: tabular-nums; color: #cbd5e1; }
  .transcript { max-width: 220px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #e2e8f0; }
</style>
</head>
<body>
  <div class="bar" id="bar">
    <span class="dot" id="dot"></span>
    <span class="pill" id="mode">Skydive 指导</span>
    <span class="timer" id="timer">00:00 / 10:00</span>
    <span class="transcript" id="transcript">等待语音指令…</span>
  </div>
<script>
function fmt(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(s / 60)).padStart(2, '0');
  const r = String(s % 60).padStart(2, '0');
  return m + ':' + r;
}
window.__alongUpdateSkydiveBar = function(st) {
  const dot = document.getElementById('dot');
  const mode = document.getElementById('mode');
  const timer = document.getElementById('timer');
  const tr = document.getElementById('transcript');
  if (dot) dot.className = 'dot' + (st.state === 'reconnecting' ? ' reconnecting' : '');
  if (mode) {
    mode.textContent = st.pausedByHuman
      ? '人工已接管'
      : st.mode === 'skydive_guide'
        ? 'Skydive 指导 (只看不控)'
        : 'Skydive 语音直控';
  }
  if (timer) timer.textContent = fmt(st.activeSec) + ' / ' + fmt(st.maxDurationSec);
  if (tr) {
    if (st.pendingConfirmation) tr.textContent = '待确认: ' + st.pendingConfirmation.actionSummary;
    else if (st.lastTranscript) tr.textContent = st.lastTranscript;
  }
};
</script>
</body>
</html>`;

export const SKYDIVE_BAR_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(SKYDIVE_BAR_HTML)}`;

/**
 * Non-focusable floating Electron status bar for Skydive sessions.
 * Displays live mode, elapsed/max timer, mic/screen state, and latest transcript
 * without stealing focus from the target desktop application.
 */
export class ElectronSkydiveBar {
  private win: SkydiveBarWindow | null = null;
  private snapshot: SkydiveBarStatusSnapshot | null = null;

  constructor(private readonly WindowCtor: SkydiveBarWindowCtor) {}

  update(snapshot: SkydiveBarStatusSnapshot): void {
    this.snapshot = snapshot;
    if (snapshot.state === 'ended') {
      this.hide();
      return;
    }
    const win = this.ensureWindow();
    win.setAlwaysOnTop(true, 'floating');
    const serialized = JSON.stringify(snapshot);
    void Promise.resolve(
      win.webContents.executeJavaScript(`window.__alongUpdateSkydiveBar?.(${serialized});`),
    ).catch(() => undefined);
    win.showInactive();
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.hide();
    }
  }

  dispose(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = null;
    this.snapshot = null;
  }

  getSnapshot(): SkydiveBarStatusSnapshot | null {
    return this.snapshot;
  }

  private ensureWindow(): SkydiveBarWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new this.WindowCtor({
      width: 460,
      height: 44,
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
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    void Promise.resolve(win.loadURL(SKYDIVE_BAR_DATA_URL)).catch(() => undefined);
    this.win = win;
    return win;
  }
}

export type SkydiveDownlinkEvent = Extract<
  DesktopServerMessage,
  { type: 'skydive_audio_out' | 'skydive_transcript' | 'skydive_status' | 'skydive_barge_in_ack' }
>;
