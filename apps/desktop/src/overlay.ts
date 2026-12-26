import type { DesktopOverlayColor, DesktopOverlayPrimitive } from '@along/contracts';
import type { DisplayGeometry } from './safety.js';

export interface LogicalDisplayBounds {
  display_id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export type ResolvedOverlayItem =
  | {
      id: string;
      kind: 'highlight_box';
      display_id: string;
      x: number;
      y: number;
      width: number;
      height: number;
      label?: string;
      color: DesktopOverlayColor;
    }
  | {
      id: string;
      kind: 'pulse_ring';
      display_id: string;
      x: number;
      y: number;
      radius: number;
      label?: string;
      color: DesktopOverlayColor;
    }
  | {
      id: string;
      kind: 'arrow';
      display_id: string;
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      label?: string;
      color: DesktopOverlayColor;
    }
  | {
      id: string;
      kind: 'callout';
      display_id: string;
      x: number;
      y: number;
      text: string;
      color: DesktopOverlayColor;
    };

export interface DesktopSessionIndicatorState {
  active: boolean;
  mode: 'turn_based' | 'skydive_act' | 'skydive_guide';
  pausedByHuman: boolean;
  statusText?: string;
  showPill: boolean;
}

export interface OverlaySurface {
  syncDisplay(bounds: LogicalDisplayBounds, items: readonly ResolvedOverlayItem[]): void;
  clearDisplay(displayId: string): void;
  clearAll(): void;
  syncSessionIndicator?(
    displays: readonly LogicalDisplayBounds[],
    state: DesktopSessionIndicatorState | null,
  ): void;
}

export const noopOverlaySurface: OverlaySurface = {
  syncDisplay() {},
  clearDisplay() {},
  clearAll() {},
};

/**
 * Convert a physical display geometry (from Win32 GetMonitorInfo / EnumDisplayMonitors)
 * into Electron logical DIP bounds so mixed-DPI monitors (e.g. 150% + 100%) and
 * monitors at negative X/Y offsets align within <= 1px.
 */
export function toLogicalDisplayBounds(display: DisplayGeometry): LogicalDisplayBounds {
  const scale = display.scale > 0 ? display.scale : 1;
  return {
    display_id: display.display_id,
    x: Math.round(display.x / scale),
    y: Math.round(display.y / scale),
    width: Math.max(1, Math.round(display.width / scale)),
    height: Math.max(1, Math.round(display.height / scale)),
    scale,
  };
}

/**
 * Map a 0–1000 normalized coordinate into display-local logical DIPs inside an
 * overlay window sized to `bounds.width × bounds.height`.
 */
export function mapNormalizedToLogicalLocal(
  bounds: LogicalDisplayBounds,
  xNorm: number,
  yNorm: number,
): { x: number; y: number } {
  const cx = Math.min(1000, Math.max(0, xNorm));
  const cy = Math.min(1000, Math.max(0, yNorm));
  return {
    x: Math.round((cx / 1000) * Math.max(1, bounds.width - 1)),
    y: Math.round((cy / 1000) * Math.max(1, bounds.height - 1)),
  };
}

interface ActiveOverlayEntry {
  item: ResolvedOverlayItem;
  bounds: LogicalDisplayBounds;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_ACTIVE_ITEMS_PER_DISPLAY = 16;

/**
 * Per-monitor declarative overlay scheduler.
 * - Maps 0–1000 normalized coordinates to display-local logical DIPs.
 * - Enforces bounded TTL auto-expiry per item so highlights never linger.
 * - Clears synchronously (< 1ms) on human takeover, hotkey kill, session end, or foreground switch.
 */
export class DesktopOverlayController {
  private readonly displays = new Map<string, Map<string, ActiveOverlayEntry>>();
  private readonly lastBounds = new Map<string, LogicalDisplayBounds>();
  private sessionIndicatorDisplays: LogicalDisplayBounds[] = [];
  private sessionIndicatorState: DesktopSessionIndicatorState | null = null;
  private lastForegroundKey: string | null = null;
  private seq = 0;

  constructor(private readonly surface: OverlaySurface = noopOverlaySurface) {}

  setSessionIndicator(
    displays: readonly DisplayGeometry[],
    state: DesktopSessionIndicatorState | null,
  ): void {
    if (!state || !state.active) {
      this.clearSessionIndicator();
      return;
    }
    const nextBounds =
      displays.length > 0
        ? displays.map((d) => {
            const b = toLogicalDisplayBounds(d);
            this.lastBounds.set(b.display_id, b);
            return b;
          })
        : this.sessionIndicatorDisplays;
    this.sessionIndicatorDisplays = nextBounds;
    this.sessionIndicatorState = state;
    this.surface.syncSessionIndicator?.(nextBounds, state);
  }

  updateSessionIndicatorStatus(statusText: string, pausedByHuman?: boolean): void {
    if (!this.sessionIndicatorState || !this.sessionIndicatorState.active) return;
    this.sessionIndicatorState = {
      ...this.sessionIndicatorState,
      statusText,
      ...(pausedByHuman !== undefined ? { pausedByHuman } : {}),
    };
    this.surface.syncSessionIndicator?.(this.sessionIndicatorDisplays, this.sessionIndicatorState);
  }

  clearSessionIndicator(): void {
    this.sessionIndicatorState = null;
    this.sessionIndicatorDisplays = [];
    this.surface.syncSessionIndicator?.([], null);
  }

  getSessionIndicator(): DesktopSessionIndicatorState | null {
    return this.sessionIndicatorState;
  }

  apply(
    primitives: readonly DesktopOverlayPrimitive[],
    displays: readonly DisplayGeometry[],
  ): { renderedCount: number; cleared: boolean } {
    const byId = new Map<string, DisplayGeometry>();
    for (const d of displays) byId.set(d.display_id, d);

    let renderedCount = 0;
    let cleared = false;
    const touchedDisplays = new Set<string>();

    for (const primitive of primitives) {
      if (primitive.kind === 'clear') {
        cleared = true;
        if (primitive.display_id) {
          this.clearDisplay(primitive.display_id);
          touchedDisplays.delete(primitive.display_id);
        } else {
          this.clearAll();
          touchedDisplays.clear();
        }
        continue;
      }

      const target = byId.get(primitive.display_id);
      if (!target) continue;

      const bounds = toLogicalDisplayBounds(target);
      this.lastBounds.set(target.display_id, bounds);
      const id = primitive.id ?? `ov-${++this.seq}`;
      const item = this.resolvePrimitive(id, primitive, bounds);
      const bucket = this.ensureBucket(target.display_id);

      const prev = bucket.get(id);
      if (prev) clearTimeout(prev.timer);

      // Evict oldest entry if display hits capacity.
      while (bucket.size >= MAX_ACTIVE_ITEMS_PER_DISPLAY && !bucket.has(id)) {
        const oldestKey = bucket.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = bucket.get(oldestKey);
        if (oldest) clearTimeout(oldest.timer);
        bucket.delete(oldestKey);
      }

      const timer = setTimeout(() => {
        this.expireItem(target.display_id, id);
      }, primitive.ttl_ms);
      if (typeof timer === 'object' && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }

      bucket.set(id, { item, bounds, timer });
      touchedDisplays.add(target.display_id);
      renderedCount += 1;
    }

    for (const displayId of touchedDisplays) {
      this.flushDisplay(displayId);
    }

    return { renderedCount, cleared };
  }

  /**
   * Clears stale highlights whenever the user switches to a different foreground window
   * so annotations tied to an earlier app never ghost over the new window.
   */
  onForegroundChanged(processName: string, windowTitle: string): boolean {
    const key = `${processName.trim().toLowerCase()}\u0000${windowTitle.trim()}`;
    if (this.lastForegroundKey !== null && this.lastForegroundKey !== key) {
      this.lastForegroundKey = key;
      if (this.activeCount() > 0) {
        this.clearAll();
        return true;
      }
      return false;
    }
    this.lastForegroundKey = key;
    return false;
  }

  clearDisplay(displayId: string): void {
    const bucket = this.displays.get(displayId);
    if (bucket) {
      for (const entry of bucket.values()) clearTimeout(entry.timer);
      bucket.clear();
      this.displays.delete(displayId);
    }
    this.surface.clearDisplay(displayId);
  }

  clearAll(): void {
    for (const bucket of this.displays.values()) {
      for (const entry of bucket.values()) clearTimeout(entry.timer);
      bucket.clear();
    }
    this.displays.clear();
    this.surface.clearAll();
  }

  activeCount(displayId?: string): number {
    if (displayId) return this.displays.get(displayId)?.size ?? 0;
    let total = 0;
    for (const bucket of this.displays.values()) total += bucket.size;
    return total;
  }

  private ensureBucket(displayId: string): Map<string, ActiveOverlayEntry> {
    let bucket = this.displays.get(displayId);
    if (!bucket) {
      bucket = new Map();
      this.displays.set(displayId, bucket);
    }
    return bucket;
  }

  private expireItem(displayId: string, id: string): void {
    const bucket = this.displays.get(displayId);
    if (!bucket || !bucket.delete(id)) return;
    if (bucket.size === 0) {
      this.displays.delete(displayId);
      this.surface.clearDisplay(displayId);
    } else {
      this.flushDisplay(displayId);
    }
  }

  private flushDisplay(displayId: string): void {
    const bucket = this.displays.get(displayId);
    const bounds = this.lastBounds.get(displayId);
    if (!bucket || bucket.size === 0 || !bounds) {
      this.surface.clearDisplay(displayId);
      return;
    }
    const items = Array.from(bucket.values(), (entry) => entry.item);
    this.surface.syncDisplay(bounds, items);
  }

  private resolvePrimitive(
    id: string,
    primitive: Exclude<DesktopOverlayPrimitive, { kind: 'clear' }>,
    bounds: LogicalDisplayBounds,
  ): ResolvedOverlayItem {
    if (primitive.kind === 'highlight_box') {
      const origin = mapNormalizedToLogicalLocal(bounds, primitive.x_norm, primitive.y_norm);
      const width = Math.max(
        4,
        Math.min(bounds.width - origin.x, Math.round((primitive.width_norm / 1000) * bounds.width)),
      );
      const height = Math.max(
        4,
        Math.min(
          bounds.height - origin.y,
          Math.round((primitive.height_norm / 1000) * bounds.height),
        ),
      );
      return {
        id,
        kind: 'highlight_box',
        display_id: primitive.display_id,
        x: origin.x,
        y: origin.y,
        width,
        height,
        ...(primitive.label ? { label: primitive.label } : {}),
        color: primitive.color,
      };
    }

    if (primitive.kind === 'pulse_ring') {
      const pt = mapNormalizedToLogicalLocal(bounds, primitive.x_norm, primitive.y_norm);
      const minDim = Math.min(bounds.width, bounds.height);
      const radius = Math.max(8, Math.round((primitive.radius_norm / 1000) * minDim));
      return {
        id,
        kind: 'pulse_ring',
        display_id: primitive.display_id,
        x: pt.x,
        y: pt.y,
        radius,
        ...(primitive.label ? { label: primitive.label } : {}),
        color: primitive.color,
      };
    }

    if (primitive.kind === 'arrow') {
      const from = mapNormalizedToLogicalLocal(
        bounds,
        primitive.from_x_norm,
        primitive.from_y_norm,
      );
      const to = mapNormalizedToLogicalLocal(bounds, primitive.to_x_norm, primitive.to_y_norm);
      return {
        id,
        kind: 'arrow',
        display_id: primitive.display_id,
        fromX: from.x,
        fromY: from.y,
        toX: to.x,
        toY: to.y,
        ...(primitive.label ? { label: primitive.label } : {}),
        color: primitive.color,
      };
    }

    const pt = mapNormalizedToLogicalLocal(bounds, primitive.x_norm, primitive.y_norm);
    return {
      id,
      kind: 'callout',
      display_id: primitive.display_id,
      x: pt.x,
      y: pt.y,
      text: primitive.text,
      color: primitive.color,
    };
  }
}
