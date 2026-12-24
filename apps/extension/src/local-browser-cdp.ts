import './chrome-types.js';
import {
  estimateBase64DecodedBytes,
  extractLocalBrowserOrigin,
  isAllowedLocalBrowserUrl,
  LOCAL_BROWSER_MAX_SCREENSHOT_BYTES,
  type BrowserBatchStep,
  type LocalBrowserApprovalMode,
  type LocalBrowserCommandAction,
  type LocalBrowserCommandResultInput,
  type LocalBrowserCommandView,
  type LocalBrowserPendingAction,
} from '@along/contracts';
import type { ChromeDebuggee } from './chrome-types.js';
import {
  buildEvaluateExpression,
  pageApplyScreenshotOverlay,
  pageCheckWaitCondition,
  pageCleanupScreenshotOverlay,
  pageExtractData,
  pageFinishScreenshotOverlay,
  pageOperateElement,
  pageScanDocument,
  resolveCdpKeyDescriptor,
  type PageExtractResult,
  type PageOverlayMountResult,
  type PageRect,
  type PageScanResult,
} from '../../browser-runner/dom-core.mjs';
import {
  classifyLocalActionRisk,
  computePendingActionDigest,
  pageInspectFocusForPress,
  pageReadLocationAndTitle,
  sanitizeSafeText,
  sha256Hex,
  type LocalBrowserDialog,
  type ObservedElementRiskMeta,
  type PageLocationSnapshot,
  type PressFocusContext,
} from './local-browser-dom.js';

const CDP_PROTOCOL_VERSION = '1.3';
const LOCAL_STORE_KEY = '__alongLocalElements';
const PNG_BASE64_RE = /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u;
const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;
const SCROLL_STEP_PX = 500;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_WAIT_POLL_MS = 150;

export interface CdpTransport {
  attach(tabId: number): Promise<void>;
  detach(tabId: number): Promise<void>;
  sendCommand<Result = Record<string, unknown>>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Result>;
  onEvent(
    listener: (tabId: number, method: string, params?: Record<string, unknown>) => void,
  ): () => void;
  onDetach(listener: (tabId: number, reason: string) => void): () => void;
}

/**
 * Production MV3 CDP transport backed strictly by `chrome.debugger` for a single tab.
 * Listeners are registered ONLY while an explicit lease is active and immediately removed on detach.
 */
export function createChromeCdpTransport(): CdpTransport {
  return {
    async attach(tabId: number) {
      if (!chrome?.debugger?.attach) {
        throw new Error('当前浏览器环境不支持 chrome.debugger 接口。');
      }
      await chrome.debugger.attach({ tabId }, CDP_PROTOCOL_VERSION);
    },
    async detach(tabId: number) {
      if (!chrome?.debugger?.detach) return;
      await chrome.debugger.detach({ tabId });
    },
    async sendCommand<Result = Record<string, unknown>>(
      tabId: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<Result> {
      if (!chrome?.debugger?.sendCommand) {
        throw new Error('chrome.debugger.sendCommand 不可用。');
      }
      return chrome.debugger.sendCommand<Result>({ tabId }, method, params);
    },
    onEvent(listener) {
      const api = chrome?.debugger?.onEvent;
      if (!api) return () => undefined;
      const wrapped = (
        source: ChromeDebuggee,
        method: string,
        params?: Record<string, unknown>,
      ) => {
        if (typeof source.tabId === 'number') {
          listener(source.tabId, method, params);
        }
      };
      api.addListener(wrapped);
      return () => api.removeListener(wrapped);
    },
    onDetach(listener) {
      const api = chrome?.debugger?.onDetach;
      if (!api) return () => undefined;
      const wrapped = (source: ChromeDebuggee, reason: string) => {
        if (typeof source.tabId === 'number') {
          listener(source.tabId, reason);
        }
      };
      api.addListener(wrapped);
      return () => api.removeListener(wrapped);
    },
  };
}

interface StoredRefEntry extends ObservedElementRiskMeta {
  version: string;
  id: number;
  url: string;
}

type FrozenPendingAction =
  | { type: 'click'; ref: string }
  | { type: 'fill'; ref: string; value: string }
  | { type: 'select'; ref: string; value: string }
  | { type: 'press'; key: string; ref?: string }
  | { type: 'dialog'; accept: boolean; prompt_text?: string };

interface PendingApprovalSlot {
  approvalId: string;
  digest: string;
  pendingAction: LocalBrowserPendingAction;
  targetUrl: string;
  action: FrozenPendingAction;
  allowedOrigins: string[];
}

interface RuntimeEvaluateResponse<T> {
  result?: { value?: T };
  exceptionDetails?: { text?: string };
}

interface CdpFrameTreeNode {
  frame: { id: string; parentId?: string; url?: string };
  childFrames?: CdpFrameTreeNode[];
}

export interface LocalBrowserCdpExecutorOptions {
  tabId: number;
  leaseId?: string;
  initialUrl?: string;
  initialTitle?: string;
  transport: CdpTransport;
  uuid?: () => string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  waitPollMs?: number;
  onUnexpectedDetach?: (reason: string) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isValidScreenshot(
  data: string | undefined,
  mediaType: 'image/png' | 'image/jpeg',
): boolean {
  if (!data || data.length < 16 || data.length % 4 !== 0) return false;
  const headerOk = mediaType === 'image/png' ? PNG_BASE64_RE.test(data) : JPEG_BASE64_RE.test(data);
  if (!headerOk) return false;
  return estimateBase64DecodedBytes(data) <= LOCAL_BROWSER_MAX_SCREENSHOT_BYTES;
}

function isDetachedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /detached|not attached|target closed|no tab with given id/iu.test(msg);
}

/**
 * Single-tab Chrome DevTools Protocol (CDP) executor with strict origin lock,
 * local black-box redaction + Set-of-Mark screenshots, high-impact pre-execution
 * approval interception, and single-use digest-verified release.
 */
export class LocalBrowserCdpExecutor {
  private attached = false;
  private detachCleanup: (() => void) | null = null;
  private eventCleanup: (() => void) | null = null;
  private generation = 0;
  private refs = new Map<string, StoredRefEntry>();
  private activeDialog: LocalBrowserDialog | null = null;
  private pendingSlot: PendingApprovalSlot | null = null;
  private lastKnownUrl: string;
  private lastKnownTitle: string;
  private leaseId: string;

  constructor(private readonly options: LocalBrowserCdpExecutorOptions) {
    this.lastKnownUrl = options.initialUrl ?? '';
    this.lastKnownTitle = options.initialTitle ?? '';
    this.leaseId = options.leaseId ?? '00000000-0000-4000-8000-000000000000';
  }

  get tabId(): number {
    return this.options.tabId;
  }

  get isAttached(): boolean {
    return this.attached;
  }

  get currentDialog(): LocalBrowserDialog | null {
    return this.activeDialog;
  }

  get currentPendingAction(): LocalBrowserPendingAction | null {
    return this.pendingSlot?.pendingAction ?? null;
  }

  setLeaseId(leaseId: string): void {
    this.leaseId = leaseId;
  }

  clearPendingAction(): void {
    this.pendingSlot = null;
  }

  private newId(): string {
    return this.options.uuid ? this.options.uuid() : crypto.randomUUID();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return (this.options.sleep ?? defaultSleep)(ms, signal);
  }

  async attach(): Promise<void> {
    if (this.attached) return;
    await this.options.transport.attach(this.options.tabId);
    this.attached = true;

    this.eventCleanup = this.options.transport.onEvent((tabId, method, params) => {
      if (tabId !== this.options.tabId) return;
      this.handleCdpEvent(method, params);
    });
    this.detachCleanup = this.options.transport.onDetach((tabId, reason) => {
      if (tabId !== this.options.tabId) return;
      this.teardownListeners();
      this.attached = false;
      this.refs.clear();
      this.activeDialog = null;
      this.pendingSlot = null;
      this.options.onUnexpectedDetach?.(reason);
    });

    // Enable Page/Runtime events so native JS dialogs and navigations are tracked accurately.
    await this.send('Page.enable').catch(() => undefined);
    await this.send('Runtime.enable').catch(() => undefined);
  }

  async detach(): Promise<void> {
    const wasAttached = this.attached;
    this.teardownListeners();
    this.attached = false;
    this.refs.clear();
    this.activeDialog = null;
    this.pendingSlot = null;
    if (!wasAttached) return;
    await this.options.transport.detach(this.options.tabId).catch(() => undefined);
  }

  private teardownListeners(): void {
    this.eventCleanup?.();
    this.eventCleanup = null;
    this.detachCleanup?.();
    this.detachCleanup = null;
  }

  private handleCdpEvent(method: string, params?: Record<string, unknown>): void {
    if (method === 'Page.javascriptDialogOpening') {
      const rawType = String(params?.type ?? 'alert');
      const dialogType: LocalBrowserDialog['type'] =
        rawType === 'confirm' || rawType === 'prompt' || rawType === 'beforeunload'
          ? rawType
          : 'alert';
      this.activeDialog = {
        type: dialogType,
        message: sanitizeSafeText(String(params?.message ?? ''), 512),
      };
      if (typeof params?.url === 'string' && isAllowedLocalBrowserUrl(params.url)) {
        this.lastKnownUrl = params.url;
      }
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      this.activeDialog = null;
      return;
    }
    if (method === 'Page.frameNavigated') {
      const frame = params?.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.url === 'string') {
        this.lastKnownUrl = frame.url;
        this.refs.clear();
        this.pendingSlot = null;
      }
    }
  }

  private async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    if (!this.attached) {
      throw new Error('debugger detached');
    }
    return this.options.transport.sendCommand<T>(this.options.tabId, method, params);
  }

  private async evaluate<T>(fn: (...args: never[]) => T, args: unknown[] = []): Promise<T> {
    const response = await this.send<RuntimeEvaluateResponse<T>>('Runtime.evaluate', {
      expression: buildEvaluateExpression(fn, args),
      returnByValue: true,
      userGesture: true,
    });
    if (response?.exceptionDetails) {
      throw new Error(response.exceptionDetails.text ?? 'Runtime.evaluate exception');
    }
    return response?.result?.value as T;
  }

  /** Reads the live page URL/origin/title via CDP, falling back to tracked state if a JS dialog blocks evaluation. */
  async readCurrentLocation(): Promise<PageLocationSnapshot> {
    if (this.activeDialog && this.lastKnownUrl) {
      const origin = extractLocalBrowserOrigin(this.lastKnownUrl) ?? '';
      return {
        url: this.lastKnownUrl,
        origin,
        title: this.lastKnownTitle,
        viewportWidth: 1280,
        viewportHeight: 800,
      };
    }
    const loc = await this.evaluate(pageReadLocationAndTitle);
    if (loc && typeof loc.url === 'string') {
      this.lastKnownUrl = loc.url;
      this.lastKnownTitle = sanitizeSafeText(loc.title ?? '', 1024);
      return {
        url: loc.url,
        origin: loc.origin || extractLocalBrowserOrigin(loc.url) || '',
        title: this.lastKnownTitle,
        viewportWidth: loc.viewportWidth || 1280,
        viewportHeight: loc.viewportHeight || 800,
      };
    }
    return {
      url: this.lastKnownUrl,
      origin: extractLocalBrowserOrigin(this.lastKnownUrl) ?? '',
      title: this.lastKnownTitle,
      viewportWidth: 1280,
      viewportHeight: 800,
    };
  }

  private checkOriginGuard(
    url: string,
    allowedOrigins: readonly string[],
    title?: string,
  ): LocalBrowserCommandResultInput | null {
    if (!isAllowedLocalBrowserUrl(url)) {
      return {
        status: 'failed',
        error_code: 'RESTRICTED_PAGE',
        message: '当前标签页地址不在受控 http(s) 网页范围内，已停止执行。',
      };
    }
    const origin = extractLocalBrowserOrigin(url);
    if (!origin) {
      return {
        status: 'failed',
        error_code: 'RESTRICTED_PAGE',
        message: '无法解析当前标签页的有效 origin，已停止执行。',
      };
    }
    if (!allowedOrigins.includes(origin)) {
      return {
        status: 'completed',
        result: {
          kind: 'origin_changed',
          origin,
          url,
          ...(title ? { title: sanitizeSafeText(title, 1024) } : {}),
        },
      };
    }
    return null;
  }

  private async dispatchClickCoords(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  private async dispatchHoverCoords(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    });
  }

  private async dispatchScrollCoords(
    direction: 'up' | 'down' | 'left' | 'right',
    point: { x: number; y: number },
  ): Promise<void> {
    const deltaY = direction === 'down' ? SCROLL_STEP_PX : direction === 'up' ? -SCROLL_STEP_PX : 0;
    const deltaX =
      direction === 'right' ? SCROLL_STEP_PX : direction === 'left' ? -SCROLL_STEP_PX : 0;
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
    });
  }

  private async dispatchPressKey(key: string): Promise<void> {
    const desc = resolveCdpKeyDescriptor(key);
    if (!desc) throw new Error(`unsupported key: ${key}`);
    const base = {
      key: desc.key,
      code: desc.code,
      windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
      modifiers: desc.modifiers,
    };
    await this.send('Input.dispatchKeyEvent', {
      ...base,
      type: desc.text ? 'keyDown' : 'rawKeyDown',
      ...(desc.text ? { text: desc.text, unmodifiedText: desc.text } : {}),
    });
    await this.send('Input.dispatchKeyEvent', {
      ...base,
      type: 'keyUp',
    });
  }

  private async collectChildFrameRects(
    mainIframeCount: number,
  ): Promise<{ rects: PageRect[]; canSafelyCapture: boolean }> {
    try {
      const treeRes = await this.send<{ frameTree?: CdpFrameTreeNode }>('Page.getFrameTree');
      const rootTree = treeRes?.frameTree;
      if (!rootTree) return { rects: [], canSafelyCapture: true };
      const subFrameIds: string[] = [];
      const walk = (node: CdpFrameTreeNode) => {
        for (const child of node.childFrames ?? []) {
          if (subFrameIds.length >= 16) break;
          subFrameIds.push(child.frame.id);
          walk(child);
        }
      };
      walk(rootTree);
      if (subFrameIds.length === 0) return { rects: [], canSafelyCapture: true };

      const rects: PageRect[] = [];
      let resolvedAll = true;
      for (const frameId of subFrameIds) {
        try {
          const owner = await this.send<{ backendNodeId?: number }>('DOM.getFrameOwner', {
            frameId,
          });
          if (!owner?.backendNodeId) {
            resolvedAll = false;
            continue;
          }
          const box = await this.send<{
            model?: { border?: number[]; content?: number[] };
          }>('DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
          const quad = box?.model?.border ?? box?.model?.content;
          if (!Array.isArray(quad) || quad.length < 8) {
            resolvedAll = false;
            continue;
          }
          const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
          const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
          const left = Math.min(...xs);
          const top = Math.min(...ys);
          const width = Math.max(...xs) - left;
          const height = Math.max(...ys) - top;
          if (width > 0 && height > 0) rects.push({ left, top, width, height });
        } catch {
          resolvedAll = false;
        }
      }
      // Fail closed if cross-origin/uninspectable child frames cannot be reliably localized
      // and were not already covered by main-DOM iframe detection.
      const canSafelyCapture = resolvedAll || mainIframeCount >= subFrameIds.length;
      return { rects, canSafelyCapture };
    } catch {
      return { rects: [], canSafelyCapture: true };
    }
  }

  private async captureBoundedScreenshot(): Promise<
    { data: string; mediaType: 'image/png' | 'image/jpeg' } | undefined
  > {
    const png = await this.send<{ data?: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    if (isValidScreenshot(png?.data, 'image/png')) {
      return { data: png.data!, mediaType: 'image/png' };
    }
    const jpeg = await this.send<{ data?: string }>('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 80,
      captureBeyondViewport: false,
    });
    if (isValidScreenshot(jpeg?.data, 'image/jpeg')) {
      return { data: jpeg.data!, mediaType: 'image/jpeg' };
    }
    return undefined;
  }

  private async executeObserve(
    action: Extract<LocalBrowserCommandAction, { type: 'observe' }>,
    location: PageLocationSnapshot,
    allowedOrigins: readonly string[],
  ): Promise<LocalBrowserCommandResultInput> {
    if (this.activeDialog) {
      return {
        status: 'completed',
        result: {
          kind: 'snapshot',
          url: location.url,
          title: sanitizeSafeText(location.title, 1024),
          elements: [],
          text: '',
          ...(action.screenshot ? { screenshot_captured: false } : {}),
          dialog: this.activeDialog,
        },
      };
    }

    const gen = ++this.generation;
    const version = `v${gen}`;
    const mode = action.mode ?? 'full';
    const maxElements = Math.min(Math.max(1, action.max_elements ?? 120), 140);
    const textOffset = Math.max(0, action.text_offset ?? 0);
    const textLimit = 12_000;

    const scan = await this.evaluate<PageScanResult>(pageScanDocument, [
      version,
      {
        mode,
        maxElements,
        maxElementsCap: 140,
        textOffset,
        textLimit,
        storeKey: LOCAL_STORE_KEY,
        includeRiskMeta: true,
      },
    ]);
    if (!scan) {
      return {
        status: 'failed',
        error_code: 'INTERNAL_ERROR',
        message: '页面观察脚本未返回有效结果。',
      };
    }

    const scanUrl = scan.url || location.url;
    const postScanOrigin = this.checkOriginGuard(scanUrl, allowedOrigins, scan.title);
    if (postScanOrigin) return postScanOrigin;

    this.lastKnownUrl = scanUrl;
    this.lastKnownTitle = sanitizeSafeText(scan.title, 1024);

    // Replace ref table cleanly for this generation.
    this.refs.clear();
    const elements: Array<{
      ref: string;
      role: string;
      name: string;
      options?: string[];
      mark?: number;
    }> = [];
    const markItems: Array<{ id: number; mark: number }> = [];

    for (const item of scan.elements) {
      const ref = `${version}:${item.id}`;
      const mark = elements.length + 1;
      const safeName = sanitizeSafeText(item.name, 512);
      const safeRole = sanitizeSafeText(item.role, 100) || 'generic_clickable';
      this.refs.set(ref, {
        version,
        id: item.id,
        url: scanUrl,
        tag: item.tag ?? '',
        role: safeRole,
        type: item.type ?? '',
        name: safeName,
        inForm: Boolean(item.inForm),
        isSubmit: Boolean(item.isSubmit),
      });
      markItems.push({ id: item.id, mark });
      elements.push({
        ref,
        role: safeRole,
        name: safeName,
        mark,
        ...(item.options
          ? { options: item.options.slice(0, 24).map((o) => sanitizeSafeText(o, 120)) }
          : {}),
      });
    }

    const text = mode === 'interactive' ? '' : sanitizeSafeText(scan.text, 16_000);
    const textTotal = mode === 'interactive' ? 0 : Math.min(100_000, scan.textTotal ?? text.length);
    const omittedElements = Math.min(100_000, scan.omittedElements ?? 0);
    const textTruncated = mode !== 'interactive' && textOffset + text.length < textTotal;
    const truncated = omittedElements > 0 || textTruncated;

    let screenshot: string | undefined;
    let screenshotMediaType: 'image/png' | 'image/jpeg' | undefined;
    let screenshotCaptured: boolean | undefined;
    let screenshotRedacted: boolean | undefined;
    let screenshotSom: boolean | undefined;

    if (action.screenshot === true) {
      screenshotCaptured = false;
      if (!scan.privateView && !scan.screenshotBlocked && !this.activeDialog) {
        const { rects: extraRects, canSafelyCapture } = await this.collectChildFrameRects(
          scan.iframeCount ?? 0,
        );
        if (canSafelyCapture) {
          let overlay: PageOverlayMountResult | null = null;
          try {
            overlay = await this.evaluate<PageOverlayMountResult>(pageApplyScreenshotOverlay, [
              version,
              extraRects,
              markItems,
              LOCAL_STORE_KEY,
            ]);
          } catch {
            overlay = null;
          }

          if (overlay?.ok && !overlay.unreliableRect) {
            let captured: { data: string; mediaType: 'image/png' | 'image/jpeg' } | undefined;
            let intact = false;
            try {
              captured = await this.captureBoundedScreenshot();
            } finally {
              // Unconditionally remove overlays & observers even if screenshot capture throws.
              try {
                intact = Boolean(
                  await this.evaluate<boolean>(pageFinishScreenshotOverlay, [
                    version,
                    LOCAL_STORE_KEY,
                  ]),
                );
              } catch {
                intact = false;
                await this.evaluate<boolean>(pageCleanupScreenshotOverlay, [LOCAL_STORE_KEY]).catch(
                  () => undefined,
                );
              }
            }
            const afterLoc = await this.readCurrentLocation().catch(() => null);
            const urlUnchanged = afterLoc?.url === scanUrl;
            if (captured && intact && urlUnchanged && !this.activeDialog) {
              screenshot = captured.data;
              screenshotMediaType = captured.mediaType;
              screenshotCaptured = true;
              if (overlay.redactedCount > 0) screenshotRedacted = true;
              if (overlay.somCount > 0) screenshotSom = true;
            }
          } else {
            // Ensure no partial overlay ever lingers if mount failed halfway.
            await this.evaluate<boolean>(pageCleanupScreenshotOverlay, [LOCAL_STORE_KEY]).catch(
              () => undefined,
            );
          }
        }
      }
    }

    return {
      status: 'completed',
      result: {
        kind: 'snapshot',
        url: scanUrl,
        title: sanitizeSafeText(scan.title, 1024),
        elements,
        text,
        ...(truncated || omittedElements > 0 || textOffset > 0 ? { truncated } : {}),
        ...(omittedElements > 0 ? { omitted_elements: omittedElements } : {}),
        ...(mode !== 'interactive' && (truncated || textOffset > 0)
          ? { text_offset: textOffset, text_total: textTotal }
          : {}),
        ...(screenshotCaptured !== undefined ? { screenshot_captured: screenshotCaptured } : {}),
        ...(screenshotRedacted ? { screenshot_redacted: true } : {}),
        ...(screenshotSom ? { screenshot_som: true } : {}),
        ...(screenshot && screenshotMediaType
          ? { screenshot, screenshot_media_type: screenshotMediaType }
          : {}),
      },
    };
  }

  private async freezePendingAction(input: {
    action: FrozenPendingAction;
    targetUrl: string;
    allowedOrigins: readonly string[];
    target?: ObservedElementRiskMeta;
    riskReason: string;
    targetLabel: string;
    summary: string;
  }): Promise<LocalBrowserPendingAction> {
    const valueHash =
      input.action.type === 'fill' || input.action.type === 'select'
        ? await sha256Hex(input.action.value)
        : undefined;
    const promptTextHash =
      input.action.type === 'dialog' && input.action.prompt_text !== undefined
        ? await sha256Hex(input.action.prompt_text)
        : undefined;
    const digest = await computePendingActionDigest({
      leaseId: this.leaseId,
      targetUrl: input.targetUrl,
      actionType: input.action.type,
      ref: 'ref' in input.action ? input.action.ref : undefined,
      key: input.action.type === 'press' ? input.action.key : undefined,
      accept: input.action.type === 'dialog' ? input.action.accept : undefined,
      valueHash,
      promptTextHash,
      targetTag: input.target?.tag,
      targetRole: input.target?.role,
      targetType: input.target?.type,
      targetLabel: input.targetLabel,
    });
    const approvalId = this.newId();
    const pendingAction: LocalBrowserPendingAction = {
      approval_id: approvalId,
      digest,
      action_type: input.action.type,
      summary: sanitizeSafeText(input.summary, 512) || `执行 ${input.action.type}`,
      target_label: sanitizeSafeText(input.targetLabel, 256),
      target_url: input.targetUrl,
      risk_reason: sanitizeSafeText(input.riskReason, 256) || '该操作需要本人确认',
    };
    this.pendingSlot = {
      approvalId,
      digest,
      pendingAction,
      targetUrl: input.targetUrl,
      action: input.action,
      allowedOrigins: [...input.allowedOrigins],
    };
    return pendingAction;
  }

  private async checkAndFreezeRiskIfNeeded(input: {
    approvalMode: LocalBrowserApprovalMode;
    action: FrozenPendingAction;
    targetUrl: string;
    allowedOrigins: readonly string[];
    target?: ObservedElementRiskMeta;
    approvedDigest?: string;
  }): Promise<
    | { outcome: 'proceed' }
    | { outcome: 'pending'; pendingAction: LocalBrowserPendingAction }
    | { outcome: 'rejected'; errorResult: LocalBrowserCommandResultInput }
  > {
    if (input.approvedDigest !== undefined) {
      const slot = this.pendingSlot;
      const sameAction =
        slot !== null &&
        slot.digest === input.approvedDigest &&
        slot.targetUrl === input.targetUrl &&
        slot.action.type === input.action.type &&
        ('ref' in slot.action ? slot.action.ref : undefined) ===
          ('ref' in input.action ? input.action.ref : undefined) &&
        (slot.action.type !== 'press' ||
          (input.action.type === 'press' && slot.action.key === input.action.key)) &&
        (slot.action.type !== 'dialog' ||
          (input.action.type === 'dialog' && slot.action.accept === input.action.accept));
      if (!sameAction) {
        return {
          outcome: 'rejected',
          errorResult: {
            status: 'failed',
            error_code: 'ACTION_FAILED',
            message: '已批准动作摘要不匹配、已消费或页面已变更，拒绝执行。',
          },
        };
      }
      // Single-use consumption BEFORE dispatching so replay is impossible.
      this.pendingSlot = null;
      return { outcome: 'proceed' };
    }

    let focusContext: PressFocusContext | null = null;
    if (input.action.type === 'press') {
      focusContext = await this.evaluate<PressFocusContext>(pageInspectFocusForPress).catch(
        () => null,
      );
    }

    const decision = classifyLocalActionRisk({
      approvalMode: input.approvalMode,
      action:
        input.action.type === 'dialog'
          ? {
              type: 'dialog',
              accept: input.action.accept,
              dialogType: this.activeDialog?.type,
              dialogMessage: this.activeDialog?.message,
            }
          : input.action.type === 'press'
            ? { type: 'press', key: input.action.key, ref: input.action.ref }
            : input.action.type === 'click'
              ? { type: 'click', ref: input.action.ref }
              : input.action.type === 'fill'
                ? { type: 'fill', ref: input.action.ref }
                : { type: 'select', ref: input.action.ref },
      target: input.target,
      focusContext,
    });

    if (!decision.requiresApproval) {
      return { outcome: 'proceed' };
    }

    const pendingAction = await this.freezePendingAction({
      action: input.action,
      targetUrl: input.targetUrl,
      allowedOrigins: input.allowedOrigins,
      target: input.target,
      riskReason: decision.riskReason,
      targetLabel: decision.targetLabel,
      summary: decision.summary,
    });
    return { outcome: 'pending', pendingAction };
  }

  private async executeInteractiveStep(
    action:
      | { type: 'click'; ref: string; approved_digest?: string }
      | { type: 'hover'; ref: string }
      | { type: 'fill'; ref: string; value: string }
      | { type: 'select'; ref: string; value: string }
      | { type: 'press'; key: string; ref?: string; approved_digest?: string }
      | { type: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; ref?: string },
    location: PageLocationSnapshot,
    approvalMode: LocalBrowserApprovalMode,
    allowedOrigins: readonly string[],
    skipRiskCheck = false,
  ): Promise<
    | { ok: true }
    | { ok: false; stale: true }
    | { ok: false; stale: false; pendingAction: LocalBrowserPendingAction }
    | { ok: false; stale: false; errorResult: LocalBrowserCommandResultInput }
  > {
    let refEntry: StoredRefEntry | undefined;
    if ('ref' in action && action.ref !== undefined) {
      refEntry = this.refs.get(action.ref);
      if (!refEntry) {
        return { ok: false, stale: true };
      }
    }

    if (
      !skipRiskCheck &&
      (action.type === 'click' ||
        action.type === 'fill' ||
        action.type === 'select' ||
        action.type === 'press')
    ) {
      const risk = await this.checkAndFreezeRiskIfNeeded({
        approvalMode,
        action:
          action.type === 'click'
            ? { type: 'click', ref: action.ref }
            : action.type === 'fill'
              ? { type: 'fill', ref: action.ref, value: action.value }
              : action.type === 'select'
                ? { type: 'select', ref: action.ref, value: action.value }
                : { type: 'press', key: action.key, ref: action.ref },
        targetUrl: location.url,
        allowedOrigins,
        target: refEntry,
        approvedDigest:
          action.type === 'click' || action.type === 'press' ? action.approved_digest : undefined,
      });
      if (risk.outcome === 'pending') {
        return { ok: false, stale: false, pendingAction: risk.pendingAction };
      }
      if (risk.outcome === 'rejected') {
        return { ok: false, stale: false, errorResult: risk.errorResult };
      }
    }

    if (action.type === 'scroll' && !refEntry) {
      await this.dispatchScrollCoords(action.direction, {
        x: Math.round(location.viewportWidth / 2),
        y: Math.round(location.viewportHeight / 2),
      });
      return { ok: true };
    }

    if (refEntry) {
      const operated = await this.evaluate<boolean | { x: number; y: number } | undefined>(
        pageOperateElement,
        [
          refEntry.version,
          refEntry.id,
          action.type,
          action.type === 'select' ? action.value : null,
          LOCAL_STORE_KEY,
        ],
      );
      if (!operated) {
        return { ok: false, stale: true };
      }
      if (action.type === 'click' || action.type === 'hover' || action.type === 'scroll') {
        if (typeof operated !== 'object' || operated === null) {
          return { ok: false, stale: true };
        }
        if (action.type === 'click') await this.dispatchClickCoords(operated.x, operated.y);
        else if (action.type === 'hover') await this.dispatchHoverCoords(operated.x, operated.y);
        else await this.dispatchScrollCoords(action.direction, operated);
        return { ok: true };
      }
      if (action.type === 'select') {
        return { ok: true };
      }
      if (action.type === 'fill') {
        if (action.value.length > 0) {
          await this.send('Input.insertText', { text: action.value });
        } else {
          await this.dispatchPressKey('Backspace');
        }
        return { ok: true };
      }
      if (action.type === 'press') {
        await this.dispatchPressKey(action.key);
        return { ok: true };
      }
    }

    if (action.type === 'press') {
      await this.dispatchPressKey(action.key);
      return { ok: true };
    }

    return { ok: false, stale: true };
  }

  private async executeDialogAction(
    action: { type: 'dialog'; accept: boolean; prompt_text?: string; approved_digest?: string },
    location: PageLocationSnapshot,
    approvalMode: LocalBrowserApprovalMode,
    allowedOrigins: readonly string[],
    skipRiskCheck = false,
  ): Promise<LocalBrowserCommandResultInput> {
    if (!this.activeDialog) {
      return {
        status: 'completed',
        result: {
          kind: 'action',
          matched: false,
          url: location.url,
          title: sanitizeSafeText(location.title, 1024),
        },
      };
    }

    if (!skipRiskCheck) {
      const risk = await this.checkAndFreezeRiskIfNeeded({
        approvalMode,
        action: {
          type: 'dialog',
          accept: action.accept,
          prompt_text: action.prompt_text,
        },
        targetUrl: location.url,
        allowedOrigins,
        approvedDigest: action.approved_digest,
      });
      if (risk.outcome === 'pending') {
        return {
          status: 'completed',
          result: { kind: 'pending_action', pending_action: risk.pendingAction },
          pending_action: risk.pendingAction,
        };
      }
      if (risk.outcome === 'rejected') {
        return risk.errorResult;
      }
    }

    await this.send('Page.handleJavaScriptDialog', {
      accept: action.accept,
      ...(action.prompt_text !== undefined ? { promptText: action.prompt_text } : {}),
    });
    this.activeDialog = null;
    return {
      status: 'completed',
      result: {
        kind: 'action',
        matched: true,
        url: location.url,
        title: sanitizeSafeText(location.title, 1024),
      },
    };
  }

  private async executeHistoryNavigation(
    direction: 'back' | 'forward',
    location: PageLocationSnapshot,
    allowedOrigins: readonly string[],
  ): Promise<LocalBrowserCommandResultInput> {
    const history = await this.send<{
      currentIndex?: number;
      entries?: Array<{ id: number; url?: string; title?: string }>;
    }>('Page.getNavigationHistory');
    const entries = history?.entries ?? [];
    const currentIndex = history?.currentIndex ?? -1;
    const targetIndex = direction === 'back' ? currentIndex - 1 : currentIndex + 1;
    const targetEntry =
      targetIndex >= 0 && targetIndex < entries.length ? entries[targetIndex] : undefined;
    if (!targetEntry) {
      return {
        status: 'completed',
        result: {
          kind: 'action',
          matched: false,
          url: location.url,
          title: sanitizeSafeText(location.title, 1024),
        },
      };
    }
    const targetUrl = targetEntry.url ?? '';
    const originCheck = this.checkOriginGuard(targetUrl, allowedOrigins, targetEntry.title);
    if (originCheck) return originCheck;

    await this.send('Page.navigateToHistoryEntry', { entryId: targetEntry.id });
    this.refs.clear();
    this.pendingSlot = null;
    return {
      status: 'completed',
      result: {
        kind: 'action',
        matched: true,
        url: targetUrl,
        ...(targetEntry.title ? { title: sanitizeSafeText(targetEntry.title, 1024) } : {}),
      },
    };
  }

  private async executeWaitFor(
    action: Extract<LocalBrowserCommandAction, { type: 'wait_for' }>,
    location: PageLocationSnapshot,
    allowedOrigins: readonly string[],
    signal?: AbortSignal,
  ): Promise<LocalBrowserCommandResultInput> {
    const timeoutMs = Math.min(Math.max(100, action.timeout_ms ?? DEFAULT_WAIT_TIMEOUT_MS), 10_000);
    const deadline = this.now() + timeoutMs;
    const pollMs = this.options.waitPollMs ?? DEFAULT_WAIT_POLL_MS;
    const targetRef = action.ref_gone ? this.refs.get(action.ref_gone) : undefined;

    for (;;) {
      if (signal?.aborted) {
        return { status: 'failed', error_code: 'LEASE_REVOKED', message: '等待已中止。' };
      }
      if (this.activeDialog) {
        return {
          status: 'completed',
          result: {
            kind: 'action',
            matched: false,
            url: location.url,
            title: sanitizeSafeText(location.title, 1024),
            dialog: this.activeDialog,
          },
        };
      }
      const curLoc = await this.readCurrentLocation();
      const originGuard = this.checkOriginGuard(curLoc.url, allowedOrigins, curLoc.title);
      if (originGuard) return originGuard;

      const matched = await this.evaluate<boolean>(pageCheckWaitCondition, [
        targetRef?.version ?? null,
        action.text ?? null,
        targetRef?.id ?? null,
        LOCAL_STORE_KEY,
      ]).catch(() => false);

      if (matched) {
        return {
          status: 'completed',
          result: {
            kind: 'action',
            matched: true,
            url: curLoc.url,
            title: sanitizeSafeText(curLoc.title, 1024),
          },
        };
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        return {
          status: 'completed',
          result: {
            kind: 'action',
            matched: false,
            url: curLoc.url,
            title: sanitizeSafeText(curLoc.title, 1024),
          },
        };
      }
      await this.sleep(Math.min(pollMs, remaining), signal);
    }
  }

  private async executeBatch(
    steps: readonly BrowserBatchStep[],
    startLocation: PageLocationSnapshot,
    approvalMode: LocalBrowserApprovalMode,
    allowedOrigins: readonly string[],
    signal?: AbortSignal,
  ): Promise<LocalBrowserCommandResultInput> {
    let completed = 0;
    let stoppedReason:
      | 'navigation'
      | 'dialog'
      | 'stale_element'
      | 'origin_changed'
      | 'pending_action'
      | 'error'
      | undefined;
    let pendingAction: LocalBrowserPendingAction | undefined;
    let originChanged: { origin: string; url: string } | undefined;

    for (const step of steps) {
      if (signal?.aborted) {
        return { status: 'failed', error_code: 'LEASE_REVOKED', message: '批处理已中止。' };
      }
      if (this.activeDialog) {
        stoppedReason = 'dialog';
        break;
      }
      const curLoc = await this.readCurrentLocation();
      const originGuard = this.checkOriginGuard(curLoc.url, allowedOrigins, curLoc.title);
      if (originGuard) {
        if (originGuard.status === 'completed' && originGuard.result.kind === 'origin_changed') {
          stoppedReason = 'origin_changed';
          originChanged = { origin: originGuard.result.origin, url: originGuard.result.url };
          break;
        }
        return originGuard;
      }
      if (curLoc.url !== startLocation.url) {
        stoppedReason = 'navigation';
        break;
      }

      const stepOutcome = await this.executeInteractiveStep(
        step,
        curLoc,
        approvalMode,
        allowedOrigins,
      );
      if (!stepOutcome.ok) {
        if (stepOutcome.stale) {
          stoppedReason = 'stale_element';
        } else if ('pendingAction' in stepOutcome) {
          stoppedReason = 'pending_action';
          pendingAction = stepOutcome.pendingAction;
        } else {
          stoppedReason = 'error';
        }
        break;
      }

      completed++;
      if (this.activeDialog) {
        stoppedReason = 'dialog';
        break;
      }
      if (completed < steps.length) {
        const afterLoc = await this.readCurrentLocation();
        const afterOrigin = this.checkOriginGuard(afterLoc.url, allowedOrigins, afterLoc.title);
        if (afterOrigin) {
          if (afterOrigin.status === 'completed' && afterOrigin.result.kind === 'origin_changed') {
            stoppedReason = 'origin_changed';
            originChanged = { origin: afterOrigin.result.origin, url: afterOrigin.result.url };
            break;
          }
          return afterOrigin;
        }
        if (afterLoc.url !== startLocation.url) {
          stoppedReason = 'navigation';
          break;
        }
      }
    }

    return {
      status: 'completed',
      result: {
        kind: 'batch',
        completed,
        total: steps.length,
        ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
        ...(this.activeDialog ? { dialog: this.activeDialog } : {}),
        ...(pendingAction ? { pending_action: pendingAction } : {}),
        ...(originChanged ? { origin_changed: originChanged } : {}),
      },
      ...(pendingAction ? { pending_action: pendingAction } : {}),
    };
  }

  /**
   * Executes an approved frozen high-risk action once, validating exact `approval_id`,
   * 64-char SHA-256 `digest`, origin lock, unchanged URL, and live same-document element identity.
   * Consumes the pending slot immediately so replays always fail closed.
   */
  async releasePendingAction(
    approvalId: string,
    digest: string,
    allowedOrigins?: readonly string[],
  ): Promise<LocalBrowserCommandResultInput> {
    if (!this.attached) {
      return {
        status: 'failed',
        error_code: 'DEBUGGER_DETACHED',
        message: '调试会话已断开，无法执行已批准动作。',
      };
    }
    const slot = this.pendingSlot;
    if (!slot || slot.approvalId !== approvalId || slot.digest !== digest) {
      return {
        status: 'failed',
        error_code: 'ACTION_FAILED',
        message: '待批准动作不存在、已被消费或摘要不匹配，拒绝重放。',
      };
    }

    try {
      const location = await this.readCurrentLocation();
      const effectiveOrigins = allowedOrigins ?? slot.allowedOrigins;
      const originGuard = this.checkOriginGuard(location.url, effectiveOrigins, location.title);
      if (originGuard) {
        this.pendingSlot = null;
        return originGuard;
      }
      if (location.url !== slot.targetUrl) {
        this.pendingSlot = null;
        return { status: 'completed', result: { kind: 'stale' } };
      }

      // Consume slot BEFORE real CDP dispatch so a second call with the same approvalId/digest fails.
      this.pendingSlot = null;

      if (slot.action.type === 'dialog') {
        return this.executeDialogAction(
          slot.action,
          location,
          'high_impact',
          effectiveOrigins,
          true,
        );
      }

      const outcome = await this.executeInteractiveStep(
        slot.action,
        location,
        'high_impact',
        effectiveOrigins,
        true,
      );
      if (!outcome.ok) {
        if (outcome.stale) return { status: 'completed', result: { kind: 'stale' } };
        if ('errorResult' in outcome) return outcome.errorResult;
        return { status: 'failed', error_code: 'ACTION_FAILED', message: '动作释放失败。' };
      }
      const after = await this.readCurrentLocation().catch(() => location);
      return {
        status: 'completed',
        result: {
          kind: 'action',
          matched: true,
          ...(isAllowedLocalBrowserUrl(after.url) ? { url: after.url } : {}),
          title: sanitizeSafeText(after.title, 1024),
          ...(this.activeDialog ? { dialog: this.activeDialog } : {}),
        },
      };
    } catch (error) {
      if (isDetachedError(error)) {
        return {
          status: 'failed',
          error_code: 'DEBUGGER_DETACHED',
          message: '调试会话已断开。',
        };
      }
      return {
        status: 'failed',
        error_code: 'ACTION_FAILED',
        message: sanitizeSafeText(error instanceof Error ? error.message : '释放动作失败。', 512),
      };
    }
  }

  /**
   * Executes one server-dispatched single-tab browser command under strict origin lock
   * and pre-execution risk interception.
   */
  async executeCommand(
    command: LocalBrowserCommandView,
    signal?: AbortSignal,
  ): Promise<LocalBrowserCommandResultInput> {
    if (!this.attached) {
      return {
        status: 'failed',
        error_code: 'DEBUGGER_DETACHED',
        message: '调试会话未连接或已断开。',
      };
    }
    this.leaseId = command.lease_id;

    try {
      const location = await this.readCurrentLocation();
      const originGuard = this.checkOriginGuard(
        location.url,
        command.allowed_origins,
        location.title,
      );
      if (originGuard) return originGuard;

      const { action } = command;
      switch (action.type) {
        case 'observe':
          return await this.executeObserve(action, location, command.allowed_origins);

        case 'navigate': {
          const targetGuard = this.checkOriginGuard(action.url, command.allowed_origins);
          if (targetGuard) return targetGuard;
          const navRes = await this.send<{ errorText?: string }>('Page.navigate', {
            url: action.url,
          });
          if (navRes?.errorText) {
            return {
              status: 'failed',
              error_code: 'NAVIGATION_FAILED',
              message: sanitizeSafeText(`导航失败：${navRes.errorText}`, 512),
            };
          }
          this.refs.clear();
          this.pendingSlot = null;
          this.lastKnownUrl = action.url;
          return {
            status: 'completed',
            result: {
              kind: 'action',
              matched: true,
              url: action.url,
            },
          };
        }

        case 'back':
          return await this.executeHistoryNavigation('back', location, command.allowed_origins);

        case 'forward':
          return await this.executeHistoryNavigation('forward', location, command.allowed_origins);

        case 'reload': {
          await this.send('Page.reload', {});
          this.refs.clear();
          this.pendingSlot = null;
          return {
            status: 'completed',
            result: {
              kind: 'action',
              matched: true,
              url: location.url,
              title: sanitizeSafeText(location.title, 1024),
            },
          };
        }

        case 'click':
        case 'hover':
        case 'fill':
        case 'select':
        case 'press':
        case 'scroll': {
          const outcome = await this.executeInteractiveStep(
            action,
            location,
            command.approval_mode,
            command.allowed_origins,
          );
          if (!outcome.ok) {
            if (outcome.stale) {
              return { status: 'completed', result: { kind: 'stale' } };
            }
            if ('pendingAction' in outcome) {
              return {
                status: 'completed',
                result: { kind: 'pending_action', pending_action: outcome.pendingAction },
                pending_action: outcome.pendingAction,
              };
            }
            return outcome.errorResult;
          }
          const after = await this.readCurrentLocation().catch(() => location);
          return {
            status: 'completed',
            result: {
              kind: 'action',
              matched: true,
              ...(isAllowedLocalBrowserUrl(after.url) ? { url: after.url } : {}),
              title: sanitizeSafeText(after.title, 1024),
              ...(this.activeDialog ? { dialog: this.activeDialog } : {}),
            },
          };
        }

        case 'wait_for':
          return await this.executeWaitFor(action, location, command.allowed_origins, signal);

        case 'dialog':
          return await this.executeDialogAction(
            action,
            location,
            command.approval_mode,
            command.allowed_origins,
          );

        case 'extract': {
          const extracted = await this.evaluate<PageExtractResult>(pageExtractData, [
            action.kind,
            action.limit ?? null,
          ]);
          if (!extracted) {
            return {
              status: 'failed',
              error_code: 'ACTION_FAILED',
              message: '页面结构化提取未返回结果。',
            };
          }
          return {
            status: 'completed',
            result: {
              kind: 'extract',
              extract_kind: extracted.extract_kind,
              url: location.url,
              title: sanitizeSafeText(extracted.title || location.title, 1024),
              ...(extracted.tables ? { tables: extracted.tables } : {}),
              ...(extracted.links ? { links: extracted.links } : {}),
              ...(extracted.lists ? { lists: extracted.lists } : {}),
              truncated: Boolean(extracted.truncated),
              total: Math.min(100_000, Math.max(0, extracted.total ?? 0)),
            },
          };
        }

        case 'batch':
          return await this.executeBatch(
            action.actions,
            location,
            command.approval_mode,
            command.allowed_origins,
            signal,
          );

        case 'release':
          return await this.releasePendingAction(
            action.approval_id,
            action.digest,
            command.allowed_origins,
          );
      }
    } catch (error) {
      if (isDetachedError(error)) {
        return {
          status: 'failed',
          error_code: 'DEBUGGER_DETACHED',
          message: '调试会话已断开。',
        };
      }
      return {
        status: 'failed',
        error_code: 'ACTION_FAILED',
        message: sanitizeSafeText(
          error instanceof Error ? error.message : '执行浏览器动作失败。',
          512,
        ),
      };
    }
  }
}
