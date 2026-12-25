import type { LogicalDisplayBounds, OverlaySurface, ResolvedOverlayItem } from '../overlay.js';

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
    font-family: "Segoe UI", system-ui, sans-serif;
  }
  svg { width: 100vw; height: 100vh; display: block; overflow: visible; }
  @keyframes along-pulse {
    0% { opacity: 0.95; transform: scale(0.82); }
    70% { opacity: 0.25; transform: scale(1.38); }
    100% { opacity: 0; transform: scale(1.52); }
  }
  .pulse-wave { transform-box: fill-box; transform-origin: center; animation: along-pulse 1.15s ease-out infinite; }
</style>
</head>
<body>
<svg id="stage" xmlns="http://www.w3.org/2000/svg"></svg>
<script>
const PALETTE = {
  accent: '#2563eb',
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
 * Uses `focusable: false`, `showInactive()`, and `setIgnoreMouseEvents(true, { forward: true })`
 * so annotations never steal foreground focus or intercept physical clicks.
 */
export class ElectronOverlaySurface implements OverlaySurface {
  private readonly windows = new Map<string, ElectronOverlayWindow>();
  private readonly latestItems = new Map<string, readonly ResolvedOverlayItem[]>();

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
    win.hide();
  }

  clearAll(): void {
    for (const displayId of Array.from(this.windows.keys())) {
      this.clearDisplay(displayId);
    }
  }

  dispose(): void {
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
    win.webContents.once?.('did-finish-load', () => {
      const pending = this.latestItems.get(bounds.display_id);
      if (pending && pending.length > 0 && !win.isDestroyed()) {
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
