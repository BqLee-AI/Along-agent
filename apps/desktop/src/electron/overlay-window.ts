import type {
  DesktopSessionIndicatorState,
  LogicalDisplayBounds,
  OverlaySurface,
  ResolvedOverlayItem,
} from '../overlay.js';

export interface ElectronOverlayWindowOptions {
  x: number;
  y: number;
  width: number;
  height: number;
  transparent: true;
  frame: false;
  focusable: false;
  skipTaskbar: true;
  alwaysOnTop: true;
  resizable: false;
  movable: false;
  hasShadow: false;
  show: false;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
  };
}

export interface ElectronOverlayWindow {
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  setContentProtection?(protect: boolean): void;
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
  showInactive(): void;
  hide(): void;
  close(): void;
  isDestroyed(): boolean;
  loadURL(url: string): Promise<void> | void;
  webContents: {
    executeJavaScript(code: string): Promise<unknown> | void;
    once?(event: string, listener: () => void): void;
  };
}

export type ElectronOverlayWindowCtor = new (
  options: ElectronOverlayWindowOptions,
) => ElectronOverlayWindow;

const OVERLAY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden; background: transparent; pointer-events: none; user-select: none;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
  }
  svg { position: fixed; inset: 0; width: 100vw; height: 100vh; display: block; overflow: visible; z-index: 2; }
  @keyframes along-pulse {
    0% { opacity: 0.95; transform: scale(0.82); }
    70% { opacity: 0.25; transform: scale(1.38); }
    100% { opacity: 0; transform: scale(1.52); }
  }
  .pulse-wave { transform-box: fill-box; transform-origin: center; animation: along-pulse 1.15s ease-out infinite; }
  @keyframes along-border-breathe {
    0%, 100% {
      box-shadow:
        inset 0 0 0 3px rgba(164, 223, 197, 0.88),
        inset 0 0 24px rgba(164, 223, 197, 0.30),
        inset 0 0 56px rgba(31, 111, 74, 0.22);
    }
    50% {
      box-shadow:
        inset 0 0 0 3.5px rgba(164, 223, 197, 1),
        inset 0 0 34px rgba(164, 223, 197, 0.44),
        inset 0 0 74px rgba(31, 111, 74, 0.30);
    }
  }
  @keyframes along-dot-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.82); }
  }
  #session-frame {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 1;
    display: none;
    border-radius: 6px;
    animation: along-border-breathe 2.2s ease-in-out infinite;
  }
  #session-frame.visible { display: block; }
  #session-frame.paused {
    animation: none;
    box-shadow:
      inset 0 0 0 3px rgba(245, 158, 11, 0.94),
      inset 0 0 28px rgba(245, 158, 11, 0.32);
  }
  #session-frame.guide {
    animation: none;
    box-shadow:
      inset 0 0 0 2.5px rgba(34, 197, 94, 0.78),
      inset 0 0 20px rgba(34, 197, 94, 0.22);
  }
  #session-pill {
    position: fixed;
    top: 14px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 3;
    display: none;
    align-items: center;
    gap: 10px;
    padding: 7px 15px;
    border-radius: 999px;
    background: rgba(21, 21, 21, 0.90);
    border: 1px solid rgba(164, 223, 197, 0.42);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 0 18px rgba(164, 223, 197, 0.18);
    color: #ededed;
    font-size: 12.5px;
    font-weight: 500;
    letter-spacing: 0.01em;
    white-space: nowrap;
    max-width: 82vw;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  #session-pill.visible { display: inline-flex; }
  #session-pill.paused {
    border-color: rgba(245, 158, 11, 0.72);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 0 16px rgba(245, 158, 11, 0.24);
  }
  .pill-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #a4dfc5;
    box-shadow: 0 0 10px #a4dfc5;
    flex-shrink: 0;
    animation: along-dot-pulse 1.3s ease-in-out infinite;
  }
  #session-pill.paused .pill-dot {
    background: #f59e0b;
    box-shadow: 0 0 10px #f59e0b;
    animation: none;
  }
  .pill-title { font-weight: 600; color: #ededed; }
  .pill-step { color: #a4dfc5; max-width: 340px; overflow: hidden; text-overflow: ellipsis; }
  #session-pill.paused .pill-step { color: #fde68a; }
  .pill-sep { opacity: 0.35; }
  .pill-hint { color: #9aa19d; font-size: 11.5px; }
</style>
</head>
<body>
<div id="session-frame"></div>
<div id="session-pill">
  <span class="pill-dot"></span>
  <span class="pill-title" id="pill-title">Along 正在操控电脑</span>
  <span class="pill-sep" id="pill-sep-step">·</span>
  <span class="pill-step" id="pill-step"></span>
  <span class="pill-sep" id="pill-sep-hint">·</span>
  <span class="pill-hint" id="pill-hint">移动鼠标或 Ctrl+Alt+Backspace 随时接管</span>
</div>
<svg id="stage" xmlns="http://www.w3.org/2000/svg"></svg>
<script>
const PALETTE = {
  accent: '#1f6f4a',
  warning: '#d97706',
  danger: '#dc2626',
  success: '#16a34a',
};
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function badge(x, y, text, color) {
  const safe = esc(text);
  const w = Math.min(320, Math.max(48, text.length * 8 + 18));
  const rx = Math.max(8, x);
  const ry = Math.max(26, y - 8);
  return '<g>' +
    '<rect x="' + rx + '" y="' + (ry - 22) + '" width="' + w + '" height="24" rx="6" fill="' + color + '" fill-opacity="0.92" />' +
    '<text x="' + (rx + 9) + '" y="' + (ry - 6) + '" fill="#ffffff" font-size="12" font-weight="600">' + safe + '</text>' +
  '</g>';
}
window.__alongRenderSessionIndicator = function(state) {
  const frame = document.getElementById('session-frame');
  const pill = document.getElementById('session-pill');
  const titleEl = document.getElementById('pill-title');
  const stepEl = document.getElementById('pill-step');
  const sepStep = document.getElementById('pill-sep-step');
  const hintEl = document.getElementById('pill-hint');
  const sepHint = document.getElementById('pill-sep-hint');
  if (!frame || !pill) return;
  if (!state || !state.active) {
    frame.className = '';
    pill.className = '';
    return;
  }
  const cls = ['visible'];
  if (state.pausedByHuman) cls.push('paused');
  else if (state.mode === 'skydive_guide') cls.push('guide');
  frame.className = cls.join(' ');
  if (!state.showPill) {
    pill.className = '';
    return;
  }
  pill.className = state.pausedByHuman ? 'visible paused' : 'visible';
  if (titleEl) {
    titleEl.textContent = state.pausedByHuman ? '已由你接管 · AI 已停手' : 'Along 正在操控电脑';
  }
  const step = typeof state.statusText === 'string' ? state.statusText.trim() : '';
  if (stepEl && sepStep) {
    stepEl.textContent = step;
    const showStep = !state.pausedByHuman && step.length > 0;
    stepEl.style.display = showStep ? '' : 'none';
    sepStep.style.display = showStep ? '' : 'none';
  }
  if (hintEl && sepHint) {
    const showHint = !state.pausedByHuman;
    hintEl.style.display = showHint ? '' : 'none';
    sepHint.style.display = showHint ? '' : 'none';
  }
};
window.__alongRenderOverlay = function(items) {
  const svg = document.getElementById('stage');
  if (!svg) return;
  if (!Array.isArray(items) || items.length === 0) {
    svg.innerHTML = '';
    return;
  }
  let defs = '<defs>';
  for (const [k, hex] of Object.entries(PALETTE)) {
    defs += '<marker id="arr-' + k + '" markerWidth="10" markerHeight="10" refX="8" refY="3.5" orient="auto">' +
      '<polygon points="0 0, 10 3.5, 0 7" fill="' + hex + '" /></marker>';
  }
  defs += '</defs>';
  let body = '';
  for (const it of items) {
    const hex = PALETTE[it.color] || PALETTE.accent;
    if (it.kind === 'highlight_box') {
      body += '<rect x="' + it.x + '" y="' + it.y + '" width="' + it.width + '" height="' + it.height + '" rx="8" fill="' + hex + '" fill-opacity="0.14" stroke="' + hex + '" stroke-width="3" />';
      if (it.label) body += badge(it.x, it.y, it.label, hex);
    } else if (it.kind === 'pulse_ring') {
      body += '<circle class="pulse-wave" cx="' + it.x + '" cy="' + it.y + '" r="' + it.radius + '" fill="none" stroke="' + hex + '" stroke-width="3" />';
      body += '<circle cx="' + it.x + '" cy="' + it.y + '" r="' + Math.max(5, Math.round(it.radius * 0.35)) + '" fill="' + hex + '" fill-opacity="0.88" />';
      if (it.label) body += badge(it.x + it.radius + 6, it.y, it.label, hex);
    } else if (it.kind === 'arrow') {
      body += '<line x1="' + it.fromX + '" y1="' + it.fromY + '" x2="' + it.toX + '" y2="' + it.toY + '" stroke="' + hex + '" stroke-width="3.5" stroke-linecap="round" marker-end="url(#arr-' + it.color + ')" />';
      if (it.label) body += badge(Math.round((it.fromX + it.toX) / 2), Math.round((it.fromY + it.toY) / 2), it.label, hex);
    } else if (it.kind === 'callout') {
      body += badge(it.x, it.y + 24, it.text, hex);
    }
  }
  svg.innerHTML = defs + body;
};
</script>
</body>
</html>`;

export const OVERLAY_DATA_URL = `data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`;

/**
 * Per-display transparent, click-through, non-focusable Electron overlay surface.
 * Uses `focusable: false`, `showInactive()`, `setContentProtection(true)` (excluded from
 * GDI screen captures on Windows 10/11), and `setIgnoreMouseEvents(true, { forward: true })`
 * so annotations & active-control border never steal focus or pollute model screenshots.
 */
export class ElectronOverlaySurface implements OverlaySurface {
  private readonly windows = new Map<string, ElectronOverlayWindow>();
  private readonly latestItems = new Map<string, readonly ResolvedOverlayItem[]>();
  private readonly indicatorByDisplay = new Map<string, DesktopSessionIndicatorState>();

  constructor(private readonly WindowCtor: ElectronOverlayWindowCtor) {}

  syncDisplay(bounds: LogicalDisplayBounds, items: readonly ResolvedOverlayItem[]): void {
    if (items.length === 0) {
      this.clearDisplay(bounds.display_id);
      return;
    }
    this.latestItems.set(bounds.display_id, items);
    const win = this.ensureWindow(bounds);
    win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setAlwaysOnTop(true, 'screen-saver');
    const serialized = JSON.stringify(items);
    void Promise.resolve(
      win.webContents.executeJavaScript(`window.__alongRenderOverlay?.(${serialized});`),
    ).catch(() => undefined);
    win.showInactive();
  }

  syncSessionIndicator(
    displays: readonly LogicalDisplayBounds[],
    state: DesktopSessionIndicatorState | null,
  ): void {
    if (!state || !state.active || displays.length === 0) {
      const prevIds = Array.from(this.indicatorByDisplay.keys());
      this.indicatorByDisplay.clear();
      for (const displayId of prevIds) {
        const win = this.windows.get(displayId);
        if (!win || win.isDestroyed()) continue;
        void Promise.resolve(
          win.webContents.executeJavaScript('window.__alongRenderSessionIndicator?.(null);'),
        ).catch(() => undefined);
        const items = this.latestItems.get(displayId);
        if (!items || items.length === 0) {
          win.hide();
        }
      }
      return;
    }

    const activeIds = new Set(displays.map((d) => d.display_id));
    for (const prevId of Array.from(this.indicatorByDisplay.keys())) {
      if (!activeIds.has(prevId)) {
        this.indicatorByDisplay.delete(prevId);
        const win = this.windows.get(prevId);
        if (win && !win.isDestroyed()) {
          void Promise.resolve(
            win.webContents.executeJavaScript('window.__alongRenderSessionIndicator?.(null);'),
          ).catch(() => undefined);
          if ((this.latestItems.get(prevId)?.length ?? 0) === 0) {
            win.hide();
          }
        }
      }
    }

    displays.forEach((bounds, idx) => {
      const displayState: DesktopSessionIndicatorState = {
        ...state,
        showPill: state.showPill && idx === 0,
      };
      this.indicatorByDisplay.set(bounds.display_id, displayState);
      const win = this.ensureWindow(bounds);
      win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
      win.setIgnoreMouseEvents(true, { forward: true });
      win.setAlwaysOnTop(true, 'screen-saver');
      const serialized = JSON.stringify(displayState);
      void Promise.resolve(
        win.webContents.executeJavaScript(`window.__alongRenderSessionIndicator?.(${serialized});`),
      ).catch(() => undefined);
      win.showInactive();
    });
  }

  clearDisplay(displayId: string): void {
    this.latestItems.delete(displayId);
    const win = this.windows.get(displayId);
    if (!win || win.isDestroyed()) {
      this.windows.delete(displayId);
      return;
    }
    void Promise.resolve(
      win.webContents.executeJavaScript('window.__alongRenderOverlay?.([]);'),
    ).catch(() => undefined);
    if (!this.indicatorByDisplay.has(displayId)) {
      win.hide();
    }
  }

  clearAll(): void {
    for (const displayId of Array.from(this.windows.keys())) {
      this.clearDisplay(displayId);
    }
  }

  dispose(): void {
    this.indicatorByDisplay.clear();
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) win.close();
    }
    this.windows.clear();
  }

  private ensureWindow(bounds: LogicalDisplayBounds): ElectronOverlayWindow {
    const existing = this.windows.get(bounds.display_id);
    if (existing && !existing.isDestroyed()) return existing;
    const win = new this.WindowCtor({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      transparent: true,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      resizable: false,
      movable: false,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setContentProtection?.(true);
    win.webContents.once?.('did-finish-load', () => {
      if (win.isDestroyed()) return;
      const pendingIndicator = this.indicatorByDisplay.get(bounds.display_id);
      if (pendingIndicator) {
        void Promise.resolve(
          win.webContents.executeJavaScript(
            `window.__alongRenderSessionIndicator?.(${JSON.stringify(pendingIndicator)});`,
          ),
        ).catch(() => undefined);
      }
      const pending = this.latestItems.get(bounds.display_id);
      if (pending && pending.length > 0) {
        void Promise.resolve(
          win.webContents.executeJavaScript(
            `window.__alongRenderOverlay?.(${JSON.stringify(pending)});`,
          ),
        ).catch(() => undefined);
      }
    });
    void Promise.resolve(win.loadURL(OVERLAY_DATA_URL)).catch(() => undefined);
    this.windows.set(bounds.display_id, win);
    return win;
  }
}
