import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { DisplayGeometry, WindowPrivilege } from './safety.js';

export interface ForegroundWindowInfo {
  process: string;
  title: string;
  privilege: WindowPrivilege;
}

export interface CapturedUiElement {
  id: number;
  role: string;
  name: string;
  x_norm: number;
  y_norm: number;
  width_norm: number;
  height_norm: number;
}

export interface CapturedFrame {
  width: number;
  height: number;
  screenshotBase64: string;
  elements?: CapturedUiElement[];
}

export interface CaptureDisplayOptions {
  maxEdgePx?: number;
  annotate?: boolean;
  crop?: { x_norm: number; y_norm: number; width_norm: number; height_norm: number };
}

export interface VisibleWindowInfo {
  process: string;
  title: string;
  foreground: boolean;
  minimized: boolean;
}

export type DriverEvent =
  | { type: 'human_takeover'; reason: string; controlGeneration: number }
  | { type: 'hotkey_kill'; controlGeneration: number }
  | { type: 'ptt_state'; pressed: boolean };

export interface DesktopDriver {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: DriverEvent) => void): void;
  arm(controlGeneration?: number, thresholdPx?: number): Promise<void>;
  disarm(): Promise<void>;
  setPushToTalkWatch?(enabled: boolean): Promise<void>;
  getDisplays(): Promise<DisplayGeometry[]>;
  getForegroundWindow(): Promise<ForegroundWindowInfo>;
  captureDisplay(
    displayId: string,
    maxEdgeOrOptions?: number | CaptureDisplayOptions,
  ): Promise<CapturedFrame>;
  listWindows?(): Promise<VisibleWindowInfo[]>;
  focusWindow?(query: {
    process?: string;
    title?: string;
  }): Promise<{ process: string; title: string }>;
  openUrl?(url: string): Promise<void>;
  launchApp?(app: string): Promise<void>;
  move(x: number, y: number): Promise<void>;
  click(x: number, y: number, kind: 'click' | 'double_click' | 'right_click'): Promise<void>;
  drag(x1: number, y1: number, x2: number, y2: number): Promise<void>;
  scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKey(key: string, modifiers: readonly string[]): Promise<void>;
}

interface PendingReply {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Thin NDJSON client wrapping the compiled `win32-helper.exe` native bridge.
 * All low-level hooks (`WH_MOUSE_LL`, `RegisterHotKey`) run on a dedicated Win32
 * message loop inside the helper so Node/Electron event loop stalls never drop hooks.
 */
export class Win32HelperDriver implements DesktopDriver {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private listener: ((event: DriverEvent) => void) | null = null;
  private nextReqId = 1;
  private readonly pending = new Map<number, PendingReply>();

  constructor(private readonly helperPath: string) {}

  onEvent(listener: (event: DriverEvent) => void): void {
    this.listener = listener;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    const proc = spawn(this.helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    const rl = createInterface({ input: proc.stdout });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('win32-helper startup timeout')), 5000);
      const onFirst = (line: string) => {
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (msg.event === 'hook_ready') {
            clearTimeout(timer);
            rl.off('line', onFirst);
            rl.on('line', (nextLine) => this.handleLine(nextLine));
            resolve();
          }
        } catch {
          // Ignore non-JSON lines during startup.
        }
      };
      rl.on('line', onFirst);
    });
    proc.once('exit', () => {
      this.proc = null;
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error('win32-helper exited'));
      }
      this.pending.clear();
    });
    await ready;
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    try {
      proc.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`);
    } catch {
      // Ignore write failures during shutdown.
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill();
        resolve();
      }, 1000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.event === 'human_takeover') {
      this.listener?.({
        type: 'human_takeover',
        reason: String(msg.reason ?? 'physical_mouse_move'),
        controlGeneration: Number(msg.control_generation ?? 1),
      });
      return;
    }
    if (msg.event === 'hotkey_kill') {
      this.listener?.({
        type: 'hotkey_kill',
        controlGeneration: Number(msg.control_generation ?? 1),
      });
      return;
    }
    if (msg.event === 'ptt_state') {
      this.listener?.({
        type: 'ptt_state',
        pressed: Boolean(msg.pressed),
      });
      return;
    }
    const reqId = typeof msg.req_id === 'number' ? msg.req_id : undefined;
    let waiter: PendingReply | undefined;
    if (reqId !== undefined) {
      waiter = this.pending.get(reqId);
      if (waiter) this.pending.delete(reqId);
    } else {
      const firstKey = this.pending.keys().next().value;
      if (firstKey !== undefined) {
        waiter = this.pending.get(firstKey);
        this.pending.delete(firstKey);
      }
    }
    if (!waiter) return;
    clearTimeout(waiter.timer);
    if (msg.reply === 'error') {
      waiter.reject(new Error(String(msg.msg ?? 'win32-helper error')));
    } else {
      waiter.resolve(msg);
    }
  }

  private call(
    payload: Record<string, unknown>,
    timeoutMs = 8000,
  ): Promise<Record<string, unknown>> {
    if (!this.proc) return Promise.reject(new Error('win32-helper not started'));
    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`win32-helper timeout: ${String(payload.cmd)}`));
      }, timeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      this.proc!.stdin.write(`${JSON.stringify({ ...payload, req_id: reqId })}\n`);
    });
  }

  async arm(controlGeneration = 1, thresholdPx = 120): Promise<void> {
    await this.call({
      cmd: 'arm',
      control_generation: controlGeneration,
      threshold_px: thresholdPx,
    });
  }

  async disarm(): Promise<void> {
    await this.call({ cmd: 'disarm' });
  }

  async setPushToTalkWatch(enabled: boolean): Promise<void> {
    await this.call({ cmd: 'set_ptt', enabled });
  }

  async getDisplays(): Promise<DisplayGeometry[]> {
    const res = await this.call({ cmd: 'displays' });
    const data = res.data as { displays: Array<Record<string, unknown>> };
    return data.displays.map((d) => ({
      display_id: String(d.device).replace(/^\\\\\.\\/, ''),
      primary: Boolean(d.primary),
      x: Number(d.x),
      y: Number(d.y),
      width: Number(d.width),
      height: Number(d.height),
      scale: Number(d.scale),
    }));
  }

  async getForegroundWindow(): Promise<ForegroundWindowInfo> {
    const res = await this.call({ cmd: 'foreground' });
    const data = res.data as Record<string, unknown>;
    return {
      process: String(data.process ?? ''),
      title: String(data.title ?? ''),
      privilege: String(data.privilege ?? 'unknown'),
    };
  }

  async captureDisplay(
    displayId: string,
    maxEdgeOrOptions: number | CaptureDisplayOptions = 1280,
  ): Promise<CapturedFrame> {
    const opts: CaptureDisplayOptions =
      typeof maxEdgeOrOptions === 'number' ? { maxEdgePx: maxEdgeOrOptions } : maxEdgeOrOptions;
    const payload: Record<string, unknown> = {
      cmd: 'capture',
      display_id: displayId,
      max_edge: opts.maxEdgePx ?? 1280,
      ...(opts.annotate ? { annotate: true } : {}),
      ...(opts.crop
        ? {
            crop_x_norm: opts.crop.x_norm,
            crop_y_norm: opts.crop.y_norm,
            crop_w_norm: opts.crop.width_norm,
            crop_h_norm: opts.crop.height_norm,
          }
        : {}),
    };
    const res = await this.call(payload, 12_000);
    const data = res.data as Record<string, unknown>;
    const rawElements = Array.isArray(data.elements)
      ? (data.elements as Array<Record<string, unknown>>).map((el) => ({
          id: Number(el.id),
          role: String(el.role ?? ''),
          name: String(el.name ?? ''),
          x_norm: Number(el.x_norm),
          y_norm: Number(el.y_norm),
          width_norm: Number(el.width_norm),
          height_norm: Number(el.height_norm),
        }))
      : undefined;
    return {
      width: Number(data.width),
      height: Number(data.height),
      screenshotBase64: String(data.jpeg_base64 ?? ''),
      ...(rawElements && rawElements.length > 0 ? { elements: rawElements } : {}),
    };
  }

  async listWindows(): Promise<VisibleWindowInfo[]> {
    const res = await this.call({ cmd: 'list_windows' });
    const data = res.data as { windows?: Array<Record<string, unknown>> };
    return (data.windows ?? []).map((w) => ({
      process: String(w.process ?? ''),
      title: String(w.title ?? ''),
      foreground: Boolean(w.foreground),
      minimized: Boolean(w.minimized),
    }));
  }

  async focusWindow(query: {
    process?: string;
    title?: string;
  }): Promise<{ process: string; title: string }> {
    const res = await this.call({
      cmd: 'focus_window',
      ...(query.process ? { process: query.process } : {}),
      ...(query.title ? { title: query.title } : {}),
    });
    const data = res.data as Record<string, unknown>;
    return {
      process: String(data.process ?? ''),
      title: String(data.title ?? ''),
    };
  }

  async openUrl(url: string): Promise<void> {
    await this.call({ cmd: 'open_url', url });
  }

  async launchApp(app: string): Promise<void> {
    await this.call({ cmd: 'launch_app', app });
  }

  async move(x: number, y: number): Promise<void> {
    await this.call({ cmd: 'move', x, y });
  }

  async click(x: number, y: number, kind: 'click' | 'double_click' | 'right_click'): Promise<void> {
    await this.call({ cmd: kind, x, y });
  }

  async drag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    await this.call({ cmd: 'drag', x1, y1, x2, y2 });
  }

  async scroll(x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
    await this.call({ cmd: 'scroll', x, y, dx: deltaX, dy: deltaY });
  }

  async typeText(text: string): Promise<void> {
    await this.call({ cmd: 'type_text', text });
  }

  async pressKey(key: string, modifiers: readonly string[]): Promise<void> {
    await this.call({ cmd: 'press_key', key, modifiers: [...modifiers] });
  }
}
