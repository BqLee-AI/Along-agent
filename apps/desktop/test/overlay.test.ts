import { describe, expect, test } from 'bun:test';
import { DesktopOverlayPrimitiveSchema } from '@along/contracts';
import {
  DesktopOverlayController,
  mapNormalizedToLogicalLocal,
  toLogicalDisplayBounds,
  type LogicalDisplayBounds,
  type OverlaySurface,
  type ResolvedOverlayItem,
} from '../src/overlay.js';
import {
  ElectronOverlaySurface,
  type ElectronOverlayWindow,
  type ElectronOverlayWindowOptions,
} from '../src/electron/overlay-window.js';
import type { DisplayGeometry } from '../src/safety.js';

const DISPLAYS: DisplayGeometry[] = [
  { display_id: 'DISPLAY1', primary: true, x: 0, y: 0, width: 3840, height: 2160, scale: 1.5 },
  { display_id: 'DISPLAY2', primary: false, x: -1920, y: 0, width: 1920, height: 1080, scale: 1 },
];

class RecordingSurface implements OverlaySurface {
  readonly snapshots = new Map<
    string,
    { bounds: LogicalDisplayBounds; items: ResolvedOverlayItem[] }
  >();
  clearAllCalls = 0;

  syncDisplay(bounds: LogicalDisplayBounds, items: readonly ResolvedOverlayItem[]): void {
    this.snapshots.set(bounds.display_id, { bounds, items: [...items] });
  }

  clearDisplay(displayId: string): void {
    this.snapshots.delete(displayId);
  }

  clearAll(): void {
    this.clearAllCalls += 1;
    this.snapshots.clear();
  }
}

describe('Phase 2A multi-monitor transparent click-through overlay engine', () => {
  test('maps 0-1000 normalized coords cleanly across mixed-DPI monitors including negative offsets', () => {
    const primary = toLogicalDisplayBounds(DISPLAYS[0]!);
    expect(primary).toEqual({
      display_id: 'DISPLAY1',
      x: 0,
      y: 0,
      width: 2560,
      height: 1440,
      scale: 1.5,
    });
    expect(mapNormalizedToLogicalLocal(primary, 500, 500)).toEqual({ x: 1280, y: 720 });

    const leftSecondary = toLogicalDisplayBounds(DISPLAYS[1]!);
    expect(leftSecondary).toEqual({
      display_id: 'DISPLAY2',
      x: -1920,
      y: 0,
      width: 1920,
      height: 1080,
      scale: 1,
    });
    expect(mapNormalizedToLogicalLocal(leftSecondary, 1000, 1000)).toEqual({ x: 1919, y: 1079 });
  });

  test('renders all 5 primitives, auto-expires after TTL, and clears on foreground switch or clearAll', async () => {
    const surface = new RecordingSurface();
    const controller = new DesktopOverlayController(surface);

    const parsed = [
      DesktopOverlayPrimitiveSchema.parse({
        kind: 'highlight_box',
        id: 'box-1',
        display_id: 'DISPLAY1',
        x_norm: 100,
        y_norm: 200,
        width_norm: 300,
        height_norm: 100,
        label: '发送按钮',
        ttl_ms: 220,
      }),
      DesktopOverlayPrimitiveSchema.parse({
        kind: 'pulse_ring',
        id: 'ring-1',
        display_id: 'DISPLAY1',
        x_norm: 500,
        y_norm: 500,
        ttl_ms: 5000,
      }),
      DesktopOverlayPrimitiveSchema.parse({
        kind: 'arrow',
        id: 'arr-1',
        display_id: 'DISPLAY2',
        from_x_norm: 100,
        from_y_norm: 100,
        to_x_norm: 400,
        to_y_norm: 400,
        label: '拖到这里',
        ttl_ms: 5000,
      }),
      DesktopOverlayPrimitiveSchema.parse({
        kind: 'callout',
        id: 'call-1',
        display_id: 'DISPLAY2',
        x_norm: 600,
        y_norm: 300,
        text: '点击此处展开设置',
        color: 'warning',
        ttl_ms: 5000,
      }),
    ];

    const res = controller.apply(parsed, DISPLAYS);
    expect(res).toEqual({ renderedCount: 4, cleared: false });
    expect(controller.activeCount('DISPLAY1')).toBe(2);
    expect(controller.activeCount('DISPLAY2')).toBe(2);
    expect(surface.snapshots.get('DISPLAY1')?.items.map((i) => i.kind)).toEqual([
      'highlight_box',
      'pulse_ring',
    ]);
    expect(surface.snapshots.get('DISPLAY2')?.items.map((i) => i.kind)).toEqual([
      'arrow',
      'callout',
    ]);

    // box-1 expires after 220ms while ring-1 remains.
    await new Promise((r) => setTimeout(r, 280));
    expect(controller.activeCount('DISPLAY1')).toBe(1);

    // Clear primitive targeting DISPLAY2 leaves DISPLAY1 intact.
    const clearOne = controller.apply([{ kind: 'clear', display_id: 'DISPLAY2' }], DISPLAYS);
    expect(clearOne).toEqual({ renderedCount: 0, cleared: true });
    expect(controller.activeCount('DISPLAY2')).toBe(0);
    expect(controller.activeCount('DISPLAY1')).toBe(1);

    // Foreground window switch clears remaining stale annotations immediately.
    expect(controller.onForegroundChanged('notepad.exe', 'Doc A')).toBe(false);
    expect(controller.onForegroundChanged('weixin.exe', 'WeChat')).toBe(true);
    expect(controller.activeCount()).toBe(0);
    expect(surface.snapshots.size).toBe(0);
  });

  test('ElectronOverlaySurface enforces non-focusable, transparent, click-through window flags', () => {
    const created: Array<{
      options: ElectronOverlayWindowOptions;
      ignoreCalls: Array<{ ignore: boolean; forward?: boolean }>;
      shownInactive: number;
      hidden: number;
      scripts: string[];
    }> = [];

    class FakeWindow implements ElectronOverlayWindow {
      private destroyed = false;
      readonly record: (typeof created)[number];
      readonly webContents = {
        executeJavaScript: (code: string) => {
          this.record.scripts.push(code);
        },
      };

      constructor(options: ElectronOverlayWindowOptions) {
        this.record = { options, ignoreCalls: [], shownInactive: 0, hidden: 0, scripts: [] };
        created.push(this.record);
      }

      setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }) {
        this.record.ignoreCalls.push({ ignore, forward: options?.forward });
      }
      setAlwaysOnTop() {}
      setBounds() {}
      showInactive() {
        this.record.shownInactive += 1;
      }
      hide() {
        this.record.hidden += 1;
      }
      close() {
        this.destroyed = true;
      }
      isDestroyed() {
        return this.destroyed;
      }
      loadURL() {}
    }

    const surface = new ElectronOverlaySurface(FakeWindow);
    const bounds = toLogicalDisplayBounds(DISPLAYS[0]!);
    surface.syncDisplay(bounds, [
      {
        id: 'p1',
        kind: 'pulse_ring',
        display_id: 'DISPLAY1',
        x: 640,
        y: 360,
        radius: 24,
        color: 'accent',
      },
    ]);

    expect(created.length).toBe(1);
    const win = created[0]!;
    expect(win.options.transparent).toBe(true);
    expect(win.options.frame).toBe(false);
    expect(win.options.focusable).toBe(false);
    expect(win.options.skipTaskbar).toBe(true);
    expect(win.options.alwaysOnTop).toBe(true);
    expect(win.options.webPreferences.contextIsolation).toBe(true);
    expect(win.options.webPreferences.nodeIntegration).toBe(false);
    expect(win.ignoreCalls.every((c) => c.ignore === true && c.forward === true)).toBe(true);
    expect(win.shownInactive).toBe(1);
    expect(win.scripts.at(-1)).toContain('__alongRenderOverlay');

    surface.clearAll();
    expect(win.hidden).toBe(1);
    expect(win.scripts.at(-1)).toContain('[]');
    surface.dispose();
  });

  test('ElectronOverlaySurface renders ChatGPT-style session indicator with content protection and survives transient clearAll', () => {
    const protectedFlags: boolean[] = [];
    const scripts: string[] = [];
    let hiddenCount = 0;

    class IndicatorFakeWindow implements ElectronOverlayWindow {
      private destroyed = false;
      readonly webContents = {
        executeJavaScript: (code: string) => {
          scripts.push(code);
        },
      };
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setContentProtection(protect: boolean) {
        protectedFlags.push(protect);
      }
      setBounds() {}
      showInactive() {}
      hide() {
        hiddenCount += 1;
      }
      close() {
        this.destroyed = true;
      }
      isDestroyed() {
        return this.destroyed;
      }
      loadURL() {}
    }

    const surface = new ElectronOverlaySurface(IndicatorFakeWindow);
    const controller = new DesktopOverlayController(surface);
    controller.setSessionIndicator(DISPLAYS, {
      active: true,
      mode: 'turn_based',
      pausedByHuman: false,
      statusText: '正在打开网页…',
      showPill: true,
    });

    expect(protectedFlags).toEqual([true, true]);
    expect(scripts.some((s) => s.includes('__alongRenderSessionIndicator'))).toBe(true);

    // Clearing transient highlights must NOT hide the active session border.
    controller.clearAll();
    expect(hiddenCount).toBe(0);

    // Switching to paused-by-human updates indicator state cleanly.
    controller.updateSessionIndicatorStatus('已由你接管 · AI 已停手', true);
    expect(controller.getSessionIndicator()?.pausedByHuman).toBe(true);

    // Ending the session hides all indicator windows.
    controller.clearSessionIndicator();
    expect(controller.getSessionIndicator()).toBeNull();
    expect(hiddenCount).toBe(2);
    surface.dispose();
  });
});
