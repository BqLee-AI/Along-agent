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
  transcriptRole?: 'user' | 'assistant';
  lastTranscript?: string;
}

export interface SkydiveBarWindowOptions {
  x?: number;
  y?: number;
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  frame: false;
  transparent: true;
  focusable: false;
  skipTaskbar: true;
  alwaysOnTop: true;
  resizable: boolean;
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
  setContentProtection?(protect: boolean): void;
  getBounds?(): { x: number; y: number; width: number; height: number };
  setBounds?(bounds: { x: number; y: number; width: number; height: number }): void;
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

export interface SkydiveWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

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
  :root {
    --bg: rgba(18, 19, 19, 0.94);
    --surface: rgba(38, 41, 40, 0.88);
    --surface-hover: rgba(56, 61, 59, 0.96);
    --brand: #a4dfc5;
    --brand-deep: #1f6f4a;
    --brand-ink: #193529;
    --fg: #ededed;
    --muted: #9aa19d;
    --border: rgba(164, 223, 197, 0.24);
    --border-subtle: rgba(255, 255, 255, 0.08);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; background: transparent;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    color: var(--fg); overflow: hidden; user-select: none;
    -webkit-font-smoothing: antialiased;
  }
  .wrap {
    width: 100%; height: 100%; padding: 5px;
    display: flex; flex-direction: column; justify-content: flex-end; gap: 6px;
  }
  .card {
    position: relative;
    display: flex; flex-direction: column; gap: 6px;
    padding: 7px 10px;
    border-radius: 16px;
    background: var(--bg);
    border: 1px solid var(--border);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.52), inset 0 1px 0 rgba(255, 255, 255, 0.07);
  }
  body.compact .card {
    padding: 5px 8px;
    border-radius: 999px;
    gap: 0;
  }
  body.compact .row-sub,
  body.compact .resize-grip,
  body.compact .hide-compact { display: none !important; }

  .row-main {
    display: flex; align-items: center; gap: 6px; min-width: 0;
    cursor: grab;
  }
  .row-main:active { cursor: grabbing; }
  .grip-icon {
    color: #636b67; flex-shrink: 0; display: inline-flex; align-items: center;
  }
  .brand-wrap {
    position: relative; display: inline-flex; align-items: center; flex-shrink: 0;
  }
  .dot {
    position: absolute; right: -2px; bottom: -2px;
    width: 7px; height: 7px; border-radius: 50%;
    background: var(--brand);
    border: 1.5px solid #121313;
    transition: box-shadow 120ms ease, background 120ms ease;
  }
  .dot.reconnecting, .dot.paused { background: #f59e0b; }
  .dot.speaking { box-shadow: 0 0 0 3px rgba(164, 223, 197, 0.36); }

  .mode-chip {
    font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px;
    background: rgba(164, 223, 197, 0.13); color: var(--brand);
    border: 1px solid rgba(164, 223, 197, 0.22); white-space: nowrap; flex-shrink: 0;
  }
  .mode-chip.paused {
    background: rgba(245, 158, 11, 0.16); color: #fcd34d;
    border-color: rgba(245, 158, 11, 0.34);
  }
  .wave {
    display: inline-flex; align-items: center; gap: 2.5px; height: 20px; padding: 0 4px;
    flex-shrink: 0;
  }
  .wave-bar {
    width: 3px; height: 4px; border-radius: 999px;
    background: var(--brand); opacity: 0.78;
    transition: background 180ms ease, opacity 180ms ease;
    will-change: height;
  }
  .wave.ai .wave-bar {
    background: #6ee7b7; opacity: 0.96;
    box-shadow: 0 0 8px rgba(110, 231, 183, 0.42);
  }
  .wave.user .wave-bar {
    background: #a4dfc5; opacity: 1;
    box-shadow: 0 0 8px rgba(164, 223, 197, 0.5);
  }
  .wave.paused .wave-bar { background: #f59e0b; opacity: 0.72; box-shadow: none; }
  .wave.muted .wave-bar { background: #5a635f; opacity: 0.55; box-shadow: none; }
  .timer {
    font-size: 11px; font-variant-numeric: tabular-nums; color: var(--muted);
    white-space: nowrap; flex-shrink: 0;
  }
  .spacer { flex: 1; min-width: 2px; }
  .divider {
    width: 1px; height: 14px; background: rgba(255, 255, 255, 0.08); flex-shrink: 0;
  }

  .row-sub {
    display: flex; align-items: center; gap: 6px; min-width: 0; padding-left: 2px;
    flex: 1; min-height: 22px;
  }
  .role-tag {
    display: none; font-size: 10px; font-weight: 700; padding: 2px 6px;
    border-radius: 999px; flex-shrink: 0; letter-spacing: 0.01em;
  }
  .role-tag.user {
    display: inline-flex; background: rgba(255, 255, 255, 0.09); color: #dce2df;
  }
  .role-tag.assistant {
    display: inline-flex; background: rgba(164, 223, 197, 0.16); color: var(--brand);
  }
  .transcript-box {
    flex: 1; min-width: 50px; overflow-x: auto; overflow-y: hidden;
    scrollbar-width: none; cursor: grab;
  }
  .transcript-box::-webkit-scrollbar { display: none; }
  .transcript {
    display: inline-block; min-width: 100%; font-size: 12px; line-height: 1.4;
    color: #dde3e0; white-space: nowrap;
  }
  body.tall .transcript-box {
    overflow-x: hidden; overflow-y: auto; max-height: 82px;
  }
  body.tall .transcript {
    white-space: normal; word-break: break-word;
  }

  button {
    cursor: pointer;
    border: 1px solid var(--border-subtle);
    background: var(--surface);
    color: var(--fg);
    border-radius: 999px;
    padding: 0;
    height: 28px;
    min-width: 28px;
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    font-size: 11px; font-weight: 600; line-height: 1;
    white-space: nowrap; flex-shrink: 0;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease, transform 100ms ease;
  }
  button svg { width: 14px; height: 14px; flex-shrink: 0; }
  button:hover { background: var(--surface-hover); border-color: rgba(255, 255, 255, 0.16); }
  button:active { transform: scale(0.94); }
  button.pill-btn { padding: 0 9px; }
  button.off {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(248, 113, 113, 0.28);
    color: #fca5a5;
  }
  button.brand {
    background: var(--brand); color: var(--brand-ink); border-color: transparent;
  }
  button.brand:hover { background: #bcebd7; }
  button.mode-ptt {
    background: rgba(164, 223, 197, 0.16); color: var(--brand);
    border-color: rgba(164, 223, 197, 0.38);
  }
  button.ptt-hold {
    padding: 0 9px;
    background: rgba(31, 111, 74, 0.36); color: #dcfce7;
    border-color: rgba(164, 223, 197, 0.42);
  }
  button.ptt-hold.active {
    background: var(--brand); color: var(--brand-ink); border-color: var(--brand);
    box-shadow: 0 0 0 3px rgba(164, 223, 197, 0.28);
  }
  button.danger {
    background: rgba(220, 38, 38, 0.18); color: #fca5a5;
    border-color: rgba(248, 113, 113, 0.32);
  }
  button.danger:hover { background: rgba(220, 38, 38, 0.34); color: #fecaca; }
  button.ghost {
    background: transparent; border-color: transparent; color: var(--muted);
  }
  button.ghost:hover { background: rgba(255, 255, 255, 0.08); color: var(--fg); }

  .confirm {
    display: none; align-items: center; gap: 6px; padding: 6px 9px; border-radius: 13px;
    background: rgba(66, 32, 6, 0.95); border: 1px solid rgba(251, 191, 36, 0.45); font-size: 11.5px;
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.4);
  }
  .confirm.visible { display: flex; }
  .confirm-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #fde68a; }

  .resize-grip {
    position: absolute; right: 4px; bottom: 4px; width: 11px; height: 11px;
    cursor: nwse-resize; opacity: 0.32;
    background: linear-gradient(135deg, transparent 48%, var(--brand) 48%, var(--brand) 60%, transparent 60%, transparent 74%, var(--brand) 74%, var(--brand) 86%, transparent 86%);
  }
  .resize-grip:hover { opacity: 0.85; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="confirm" id="confirmBar">
      <span class="confirm-text" id="confirmText"></span>
      <button type="button" id="approveBtn" class="brand" title="确认执行" aria-label="确认执行">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
      </button>
      <button type="button" id="denyBtn" class="danger" title="拒绝" aria-label="拒绝">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    <div class="card" id="card">
      <div class="row-main" id="dragHandle" title="拖动移动到屏幕任意位置">
        <span class="grip-icon" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="5" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="19" r="1"/></svg>
        </span>
        <span class="brand-wrap">
          <svg width="20" height="20" viewBox="0 0 96 96" style="border-radius:6px;display:block" aria-hidden="true"><rect width="96" height="96" rx="22" fill="#1F6F4A"/><g transform="translate(16.9 71.9) scale(0.0346)"><path d="M594 -109Q594 -52 560.5 -26.0Q527 0 473 0H184Q130 0 96.0 -25.5Q62 -51 62 -109Q62 -157 87.5 -180.5Q113 -204 144 -233Q172 -259 186.0 -291.0Q200 -323 212 -358L439 -1039Q445 -1056 450.5 -1073.5Q456 -1091 456 -1110Q456 -1133 440.5 -1146.0Q425 -1159 405.0 -1172.5Q385 -1186 369.5 -1209.0Q354 -1232 354 -1275Q354 -1332 387.5 -1358.0Q421 -1384 475 -1384H1195Q1249 -1384 1282.5 -1358.5Q1316 -1333 1316 -1275Q1316 -1234 1302.0 -1211.5Q1288 -1189 1270.0 -1176.0Q1252 -1163 1238.0 -1149.0Q1224 -1135 1224 -1111Q1224 -1094 1228.5 -1077.5Q1233 -1061 1238 -1045L1445 -440Q1461 -393 1470.5 -355.0Q1480 -317 1499.0 -284.5Q1518 -252 1561 -219Q1595 -194 1609.0 -173.5Q1623 -153 1623 -109Q1623 -51 1589.5 -25.5Q1556 0 1502 0H991Q937 0 903.0 -25.5Q869 -51 869 -109Q869 -150 886.5 -173.0Q904 -196 927.5 -209.5Q951 -223 968.5 -234.5Q986 -246 986 -263Q986 -277 982.5 -291.0Q979 -305 974 -318L942 -420H474L469 -406Q461 -382 448.0 -352.5Q435 -323 435 -298Q435 -270 459.0 -252.5Q483 -235 514.5 -218.5Q546 -202 570.0 -177.0Q594 -152 594 -109ZM547 -643H871L711 -1144Z" fill="#F6F1E8"/></g></svg>
          <span class="dot" id="dot"></span>
        </span>
        <div class="wave" id="wave" aria-hidden="true">
          <span class="wave-bar"></span>
          <span class="wave-bar"></span>
          <span class="wave-bar"></span>
          <span class="wave-bar"></span>
          <span class="wave-bar"></span>
        </div>
        <span class="mode-chip hide-compact" id="mode">直控</span>
        <span class="timer hide-compact" id="timer">00:00</span>
        <span class="spacer"></span>
        <button type="button" id="micModeBtn" class="hide-compact" title="切换自由麦 / 按住说话" aria-label="切换语音模式"></button>
        <button type="button" id="micBtn" title="开关麦克风" aria-label="开关麦克风"></button>
        <button type="button" id="scrBtn" class="hide-compact" title="开关屏幕共享" aria-label="开关屏幕共享"></button>
        <button type="button" id="resumeBtn" class="brand pill-btn" style="display:none" title="交回 AI 操控权限（语音一直保持在线，并非断联）" aria-label="继续操控">
          <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          <span>继续操控</span>
        </button>
        <span class="divider hide-compact"></span>
        <button type="button" id="stopBtn" class="danger" title="立即停止 (Ctrl+Alt+Backspace)" aria-label="立即停止">
          <svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
        </button>
        <button type="button" id="foldBtn" class="ghost" title="折叠 / 展开" aria-label="折叠或展开"></button>
      </div>
      <div class="row-sub">
        <span class="role-tag" id="roleTag"></span>
        <div class="transcript-box" id="transcriptBox" title="拖动可移动">
          <span class="transcript" id="transcript">就绪，请说话…</span>
        </div>
        <button type="button" id="pttBtn" class="ptt-hold" style="display:none" title="按住此按钮或键盘右Ctrl说话">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>
          <span id="pttLabel">右Ctrl</span>
        </button>
      </div>
      <div class="resize-grip" id="resizeGrip" title="拖动调整大小"></div>
    </div>
  </div>
<script>
const ICONS = {
  micOn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
  micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
  scrOn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
  scrOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M17 17H4a2 2 0 0 1-2-2V5c0-1.1.9-2 2-2h2"/><path d="M10 3h10a2 2 0 0 1 2 2v10a2 2 0 0 1-.59 1.41"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
  freeMic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/></svg>',
  pttMode: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.01"/><path d="M10 8h.01"/><path d="M14 8h.01"/><path d="M18 8h.01"/><path d="M8 12h.01"/><path d="M12 12h.01"/><path d="M16 12h.01"/><path d="M7 16h10"/></svg>',
  fold: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
  expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
};

const AUDIO_CONSTRAINTS = ${JSON.stringify(SKYDIVE_AUDIO_CONSTRAINTS)};
let currentState = null;
let isCompact = false;
let micStream = null;
let captureCtx = null;
let captureSrc = null;
let captureProc = null;
let muteGain = null;
let micStarting = false;
let micStatusText = '';
let playCtx = null;
let playAnalyser = null;
let playBins = null;
let playNextTime = 0;
let activeSources = [];
let userMicLevel = 0;
let smoothBars = [4, 4, 4, 4, 4];
let rafId = 0;

const waveEl = document.getElementById('wave');
const waveBars = waveEl ? Array.from(waveEl.querySelectorAll('.wave-bar')) : [];

function stopWaveLoop() {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function startWaveLoop() {
  if (rafId || waveBars.length === 0) return;
  const tick = (t) => {
    if (!currentState || currentState.state === 'ended') {
      rafId = 0;
      return;
    }
    const paused = Boolean(currentState && currentState.pausedByHuman);
    const muted = Boolean(currentState && !currentState.micEnabled);
    const aiPlaying = activeSources.length > 0 && playAnalyser && playBins;
    let aiLevel = 0;
    const targets = [4, 4, 4, 4, 4];

    if (aiPlaying) {
      playAnalyser.getByteFrequencyData(playBins);
      const pick = [2, 5, 9, 14, 20];
      for (let i = 0; i < 5; i++) {
        const v = (playBins[pick[i]] || 0) / 255;
        aiLevel = Math.max(aiLevel, v);
        targets[i] = Math.max(4, Math.min(18, 4 + v * 15));
      }
    }

    const userActive = !muted && userMicLevel > 0.012;
    if (waveEl) {
      waveEl.className =
        'wave' +
        (paused
          ? ' paused'
          : aiLevel > 0.06
            ? ' ai'
            : userActive
              ? ' user'
              : muted
                ? ' muted'
                : '');
    }

    if (muted && aiLevel <= 0.04) {
      for (let i = 0; i < 5; i++) targets[i] = 4;
    } else if (aiLevel > 0.05) {
      // targets already populated from live assistant spectrum
    } else if (userActive) {
      const gain = Math.min(1, userMicLevel * 5.8);
      const weights = [0.65, 0.92, 1.0, 0.88, 0.62];
      for (let i = 0; i < 5; i++) {
        const shimmer = 0.72 + 0.28 * Math.sin(t * 0.015 + i * 1.35);
        targets[i] = 4 + gain * 14 * weights[i] * shimmer;
      }
    } else {
      // Gentle living idle shimmer while listening.
      for (let i = 0; i < 5; i++) {
        targets[i] = 4.2 + 2.4 * (0.5 + 0.5 * Math.sin(t * 0.0042 + i * 0.9));
      }
    }

    userMicLevel *= 0.86;
    for (let i = 0; i < waveBars.length; i++) {
      const alpha = targets[i] > smoothBars[i] ? 0.36 : 0.2;
      smoothBars[i] += (targets[i] - smoothBars[i]) * alpha;
      waveBars[i].style.height = smoothBars[i].toFixed(1) + 'px';
    }
    rafId = requestAnimationFrame(tick);
  };
  rafId = requestAnimationFrame(tick);
}

// Seed initial icons immediately.
document.getElementById('micModeBtn').innerHTML = ICONS.freeMic;
document.getElementById('micBtn').innerHTML = ICONS.micOn;
document.getElementById('scrBtn').innerHTML = ICONS.scrOn;
document.getElementById('foldBtn').innerHTML = ICONS.fold;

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
  const trBox = document.getElementById('transcriptBox');
  const roleTag = document.getElementById('roleTag');
  if (tr && (!currentState || (!currentState.lastTranscript && !currentState.pendingConfirmation))) {
    tr.textContent = text;
  }
}

let micOpSeq = 0;

async function ensureMicRunning(shouldRun) {
  if (!shouldRun) {
    micOpSeq += 1;
    micStarting = false;
    const oldSrc = captureSrc;
    const oldProc = captureProc;
    const oldGain = muteGain;
    const oldCtx = captureCtx;
    const oldStream = micStream;
    captureSrc = null;
    captureProc = null;
    muteGain = null;
    captureCtx = null;
    micStream = null;
    if (oldSrc) { try { oldSrc.disconnect(); } catch {} }
    if (oldProc) { try { oldProc.disconnect(); } catch {} }
    if (oldGain) { try { oldGain.disconnect(); } catch {} }
    if (oldStream) {
      for (const t of oldStream.getTracks()) t.stop();
    }
    if (oldCtx) { try { await oldCtx.close(); } catch {} }
    return;
  }
  if (micStarting) return;
  if (micStream) {
    const alive = micStream.getAudioTracks().some((t) => t.readyState === 'live');
    if (alive && captureCtx && captureCtx.state !== 'closed') {
      if (captureCtx.state === 'suspended') {
        void captureCtx.resume().catch(() => undefined);
      }
      return;
    }
    await ensureMicRunning(false);
  }
  if (!window.alongSkydive) {
    setTranscriptFallback('音频桥未就绪');
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setTranscriptFallback('不支持麦克风采集');
    return;
  }
  const opSeq = ++micOpSeq;
  micStarting = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
    if (opSeq !== micOpSeq) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx({ sampleRate: 16000 });
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (opSeq !== micOpSeq) {
      for (const t of stream.getTracks()) t.stop();
      try { await ctx.close(); } catch {}
      return;
    }
    micStream = stream;
    captureCtx = ctx;
    captureSrc = captureCtx.createMediaStreamSource(micStream);
    captureProc = captureCtx.createScriptProcessor(1024, 1, 1);
    muteGain = captureCtx.createGain();
    muteGain.gain.value = 0;
    const dot = document.getElementById('dot');
    captureProc.onaudioprocess = (ev) => {
      if (!currentState || !currentState.micEnabled || currentState.state === 'ended' || !captureCtx) return;
      const isPtt = currentState.micMode === 'push_to_talk';
      if (isPtt && !currentState.pttActive) {
        if (dot) dot.classList.remove('speaking');
        return;
      }
      const samples = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i];
      const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
      userMicLevel = Math.max(userMicLevel, rms);
      if (dot) dot.classList.toggle('speaking', isPtt ? Boolean(currentState.pttActive) : rms >= 0.012);
      const pcm = downsampleTo16kPcm16(samples, captureCtx.sampleRate);
      window.alongSkydive.pushAudioIn(pcm, 16000);
    };
    captureSrc.connect(captureProc);
    captureProc.connect(muteGain);
    muteGain.connect(captureCtx.destination);
    setTranscriptFallback(
      currentState && currentState.micMode === 'push_to_talk'
        ? '按住右Ctrl说话'
        : '麦克风已就绪，请说话…',
    );
  } catch (err) {
    if (opSeq === micOpSeq) {
      const msg = err && err.message ? err.message : String(err);
      setTranscriptFallback('麦克风失败: ' + msg);
    }
  } finally {
    if (opSeq === micOpSeq) {
      micStarting = false;
    }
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
    if (!playCtx) {
      playCtx = new AudioCtx();
      playAnalyser = playCtx.createAnalyser();
      playAnalyser.fftSize = 128;
      playAnalyser.smoothingTimeConstant = 0.72;
      playBins = new Uint8Array(playAnalyser.frequencyBinCount);
      playAnalyser.connect(playCtx.destination);
    }
    if (playCtx.state === 'suspended') void playCtx.resume();
    const bin = atob(pcm16Base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const pcm = new Int16Array(bytes.buffer);
    if (pcm.length === 0) return;
    const rate = sampleRate || 24000;
    const buf = playCtx.createBuffer(1, pcm.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;

    const now = playCtx.currentTime;
    const freshStart = playNextTime < now + 0.012;
    if (freshStart) {
      // Soft 2.5ms fade-in + 45ms jitter lead-in prevents crackles/pops on utterance start.
      const ramp = Math.min(Math.floor(rate * 0.0025), Math.floor(ch.length / 4));
      for (let i = 0; i < ramp; i++) {
        ch[i] *= i / Math.max(1, ramp);
      }
      playNextTime = now + 0.045;
    }

    const node = playCtx.createBufferSource();
    node.buffer = buf;
    node.connect(playAnalyser || playCtx.destination);
    node.start(playNextTime);
    playNextTime += buf.duration;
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

function bindDragArea(el) {
  if (!el) return;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  el.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || ev.target.closest('button')) return;
    dragging = true;
    lastX = ev.screenX;
    lastY = ev.screenY;
    try { el.setPointerCapture(ev.pointerId); } catch {}
  });
  el.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const dx = Math.round(ev.screenX - lastX);
    const dy = Math.round(ev.screenY - lastY);
    if (dx !== 0 || dy !== 0) {
      lastX = ev.screenX;
      lastY = ev.screenY;
      window.alongSkydive?.moveBy(dx, dy);
    }
  });
  const endDrag = () => { dragging = false; };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
}
bindDragArea(document.getElementById('dragHandle'));
bindDragArea(document.getElementById('transcriptBox'));

function syncTallLayout() {
  document.body.classList.toggle('tall', !isCompact && window.innerHeight >= 116);
}
window.addEventListener('resize', syncTallLayout);
syncTallLayout();

const grip = document.getElementById('resizeGrip');
if (grip) {
  let resizing = false;
  let startX = 0;
  let startY = 0;
  let startW = 0;
  let startH = 0;
  grip.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    resizing = true;
    startX = ev.screenX;
    startY = ev.screenY;
    startW = window.outerWidth;
    startH = window.outerHeight;
    try { grip.setPointerCapture(ev.pointerId); } catch {}
  });
  grip.addEventListener('pointermove', (ev) => {
    if (!resizing) return;
    const nextW = Math.max(300, Math.min(860, Math.round(startW + (ev.screenX - startX))));
    const nextH = Math.max(84, Math.min(186, Math.round(startH + (ev.screenY - startY))));
    window.alongSkydive?.resizeTo(nextW, nextH);
  });
  const endResize = () => { resizing = false; };
  grip.addEventListener('pointerup', endResize);
  grip.addEventListener('pointercancel', endResize);
}

document.getElementById('foldBtn')?.addEventListener('click', () => {
  isCompact = !isCompact;
  document.body.classList.toggle('compact', isCompact);
  const foldBtn = document.getElementById('foldBtn');
  if (foldBtn) foldBtn.innerHTML = isCompact ? ICONS.expand : ICONS.fold;
  window.alongSkydive?.setCompact(isCompact);
});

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
  const trBox = document.getElementById('transcriptBox');
  const roleTag = document.getElementById('roleTag');
  const micModeBtn = document.getElementById('micModeBtn');
  const pttBtn = document.getElementById('pttBtn');
  const pttLabel = document.getElementById('pttLabel');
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
      ? '已暂停操控'
      : st.mode === 'skydive_guide'
        ? '指导'
        : '直控';
    mode.className = 'mode-chip hide-compact' + (st.pausedByHuman ? ' paused' : '');
  }
  if (timer) timer.textContent = fmt(st.activeSec);
  if (micModeBtn) {
    micModeBtn.innerHTML = isPtt ? ICONS.pttMode : ICONS.freeMic;
    micModeBtn.title = isPtt ? '当前：按住说话（点击切回自由麦）' : '当前：自由麦（点击切按住说话）';
    micModeBtn.className = 'hide-compact' + (isPtt ? ' mode-ptt' : '');
  }
  if (pttBtn) {
    pttBtn.style.display = isPtt && st.micEnabled ? 'inline-flex' : 'none';
    if (pttLabel) pttLabel.textContent = pttLive ? '收音中' : '右Ctrl';
    pttBtn.className = pttLive ? 'ptt-hold active' : 'ptt-hold';
  }
  if (tr) {
    let showRole = '';
    if (st.pendingConfirmation) {
      tr.textContent = '待确认: ' + st.pendingConfirmation.actionSummary;
    } else if (st.pausedByHuman) {
      tr.textContent = '已暂停操控（语音在线），点「继续操控」交回 AI';
    } else if (pttLive) {
      showRole = 'user';
      tr.textContent = st.lastTranscript && st.transcriptRole === 'user' ? st.lastTranscript : '正在收音，松开发送…';
    } else if (st.lastTranscript) {
      showRole = st.transcriptRole || '';
      tr.textContent = st.lastTranscript;
    } else if (isPtt && st.micEnabled) {
      tr.textContent = '按住右Ctrl说话';
    } else if (micStatusText) {
      tr.textContent = micStatusText;
    }
    if (roleTag) {
      roleTag.className = showRole ? 'role-tag ' + showRole : 'role-tag';
      roleTag.textContent = showRole === 'user' ? '你' : showRole === 'assistant' ? 'Along' : '';
    }
    if (trBox) {
      trBox.scrollLeft = trBox.scrollWidth;
      trBox.scrollTop = trBox.scrollHeight;
    }
  }
  if (micBtn) {
    micBtn.innerHTML = st.micEnabled ? ICONS.micOn : ICONS.micOff;
    micBtn.title = st.micEnabled ? '点击静音麦克风' : '点击开启麦克风';
    micBtn.className = st.micEnabled ? '' : 'off';
  }
  if (scrBtn) {
    scrBtn.innerHTML = st.screenEnabled ? ICONS.scrOn : ICONS.scrOff;
    scrBtn.title = st.screenEnabled ? '点击暂停屏幕共享' : '点击开启屏幕共享';
    scrBtn.className = 'hide-compact' + (st.screenEnabled ? '' : ' off');
  }
  if (resumeBtn) {
    resumeBtn.style.display = st.pausedByHuman && st.mode === 'skydive_act' ? 'inline-flex' : 'none';
  }
  if (confirmBar && confirmText) {
    if (st.pendingConfirmation) {
      if (isCompact) {
        isCompact = false;
        document.body.classList.remove('compact');
        const foldBtn = document.getElementById('foldBtn');
        if (foldBtn) foldBtn.innerHTML = ICONS.fold;
        window.alongSkydive?.setCompact(false);
      }
      confirmText.textContent = st.pendingConfirmation.actionSummary;
      confirmBar.className = 'confirm visible';
    } else {
      confirmBar.className = 'confirm';
    }
  }
  void ensureMicRunning(st.state !== 'ended' && Boolean(st.micEnabled));
  if (st.state === 'ended') {
    stopWaveLoop();
    window.__alongClearSkydivePlayback();
  } else {
    startWaveLoop();
  }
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

const DEFAULT_EXPANDED_WIDTH = 410;
const DEFAULT_EXPANDED_HEIGHT = 104;
const COMPACT_WIDTH = 224;
const COMPACT_HEIGHT = 50;

/**
 * Non-focusable, IME-style draggable & resizable floating Electron bar anchored to
 * the bottom-right corner of the primary display workArea. Excluded from GDI screenshots
 * via `setContentProtection(true)` so it never pollutes vision frames.
 */
export class ElectronSkydiveBar {
  private win: SkydiveBarWindow | null = null;
  private snapshot: SkydiveBarStatusSnapshot | null = null;
  private expandedSize = { width: DEFAULT_EXPANDED_WIDTH, height: DEFAULT_EXPANDED_HEIGHT };
  private compact = false;

  constructor(
    private readonly WindowCtor: SkydiveBarWindowCtor,
    private readonly preloadPath?: string,
    private readonly uiDir?: string,
    private readonly getWorkArea?: () => SkydiveWorkArea | undefined,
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

  moveBy(dx: number, dy: number): void {
    if (!this.win || this.win.isDestroyed() || !this.win.getBounds || !this.win.setBounds) return;
    const cur = this.win.getBounds();
    this.win.setBounds({
      x: Math.round(cur.x + dx),
      y: Math.round(cur.y + dy),
      width: cur.width,
      height: cur.height,
    });
  }

  resizeTo(width: number, height: number): void {
    if (!this.win || this.win.isDestroyed() || !this.win.getBounds || !this.win.setBounds) return;
    const w = Math.max(320, Math.min(860, Math.round(width)));
    const h = Math.max(88, Math.min(190, Math.round(height)));
    this.expandedSize = { width: w, height: h };
    const cur = this.win.getBounds();
    this.win.setBounds({ x: cur.x, y: cur.y, width: w, height: h });
  }

  setCompact(compact: boolean): void {
    this.compact = compact;
    if (!this.win || this.win.isDestroyed() || !this.win.getBounds || !this.win.setBounds) return;
    const cur = this.win.getBounds();
    const targetW = compact ? COMPACT_WIDTH : this.expandedSize.width;
    const targetH = compact ? COMPACT_HEIGHT : this.expandedSize.height;
    // Anchor bottom-right corner so folding/expanding feels like an IME bar.
    const nextX = cur.x + (cur.width - targetW);
    const nextY = cur.y + (cur.height - targetH);
    this.win.setBounds({ x: nextX, y: nextY, width: targetW, height: targetH });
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
    const width = this.compact ? COMPACT_WIDTH : this.expandedSize.width;
    const height = this.compact ? COMPACT_HEIGHT : this.expandedSize.height;
    const area = this.getWorkArea?.();
    const x = area ? Math.max(area.x + 12, area.x + area.width - width - 20) : undefined;
    const y = area ? Math.max(area.y + 12, area.y + area.height - height - 16) : undefined;
    const win = new this.WindowCtor({
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      width,
      height,
      minWidth: COMPACT_WIDTH,
      minHeight: COMPACT_HEIGHT,
      maxWidth: 860,
      maxHeight: 190,
      frame: false,
      transparent: true,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      resizable: true,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...(this.preloadPath ? { preload: this.preloadPath } : {}),
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection?.(true);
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
