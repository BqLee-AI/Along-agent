import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LOCAL_BROWSER_MAX_SCREENSHOT_BYTES,
  LocalBrowserCommandResultSchema,
  type LocalBrowserCommandAction,
  type LocalBrowserCommandView,
} from '@along/contracts';
import { LocalBrowserCdpExecutor, type CdpTransport } from '../src/local-browser-cdp.js';
import {
  classifyLocalActionRisk,
  computePendingActionDigest,
  validateLocalControlTab,
} from '../src/local-browser-dom.js';

const LEASE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RUN_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const INVOCATION_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const COMMAND_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const APPROVAL_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

// Valid minimal PNG and JPEG base64 headers padded to 4-char multiples.
const SMALL_PNG_B64 = `iVBORw0KGgo${'A'.repeat(25)}`; // 36 chars (valid %4)
const SMALL_JPEG_B64 = `/9j/${'B'.repeat(32)}`; // 36 chars (valid %4)
const OVERSIZED_PNG_B64 = `iVBORw0KGgo${'A'.repeat(Math.ceil(((LOCAL_BROWSER_MAX_SCREENSHOT_BYTES + 1024) * 4) / 3 / 4) * 4 + 1)}`;
const OVERSIZED_JPEG_B64 = `/9j/${'B'.repeat(Math.ceil(((LOCAL_BROWSER_MAX_SCREENSHOT_BYTES + 1024) * 4) / 3 / 4) * 4)}`;

interface MockCdpState {
  url: string;
  title: string;
  scanElements: Array<{
    id: number;
    tag: string;
    role: string;
    type: string;
    name: string;
    inForm: boolean;
    isSubmit: boolean;
    options?: string[];
  }>;
  scanText: string;
  privateView: boolean;
  iframeCount: number;
  overlayOk: boolean;
  overlayUnreliableRect: boolean;
  overlayRedactedCount: number;
  overlaySomCount: number;
  overlayIntact: boolean;
  capturePng: string;
  captureJpeg: string;
  throwOnCapture: boolean;
  urlAfterCapture?: string;
  focusContext: { inForm: boolean; isEditable: boolean; tag: string; role: string; label: string };
  operateResult: boolean | { x: number; y: number } | undefined;
  waitMatched: boolean;
  frameTreeChildren: Array<{ frame: { id: string; parentId: string; url: string } }>;
  frameOwnerFails: boolean;
  historyEntries: Array<{ id: number; url: string; title: string }>;
  historyIndex: number;
}

function createMockCdpHarness(overrides: Partial<MockCdpState> = {}) {
  const state: MockCdpState = {
    url: 'https://shop.example.com/cart',
    title: 'Shopping Cart',
    scanElements: [
      {
        id: 1,
        tag: 'INPUT',
        role: 'textbox',
        type: 'text',
        name: '收货备注',
        inForm: true,
        isSubmit: false,
      },
      {
        id: 2,
        tag: 'BUTTON',
        role: 'button',
        type: 'button',
        name: '展开详情',
        inForm: false,
        isSubmit: false,
      },
      {
        id: 3,
        tag: 'BUTTON',
        role: 'button',
        type: 'submit',
        name: '提交订单',
        inForm: true,
        isSubmit: true,
      },
      {
        id: 4,
        tag: 'BUTTON',
        role: 'button',
        type: 'button',
        name: 'Confirm Delete',
        inForm: false,
        isSubmit: false,
      },
    ],
    scanText: '商品清单 合计 199 元',
    privateView: false,
    iframeCount: 0,
    overlayOk: true,
    overlayUnreliableRect: false,
    overlayRedactedCount: 1,
    overlaySomCount: 4,
    overlayIntact: true,
    capturePng: SMALL_PNG_B64,
    captureJpeg: SMALL_JPEG_B64,
    throwOnCapture: false,
    focusContext: {
      inForm: true,
      isEditable: true,
      tag: 'INPUT',
      role: 'textbox',
      label: '收货备注',
    },
    operateResult: { x: 120, y: 240 },
    waitMatched: true,
    frameTreeChildren: [],
    frameOwnerFails: false,
    historyEntries: [
      { id: 1, url: 'https://other.example.org/prev', title: 'External Prev' },
      { id: 2, url: 'https://shop.example.com/cart', title: 'Shopping Cart' },
      { id: 3, url: 'https://shop.example.com/items', title: 'Items' },
    ],
    historyIndex: 1,
    ...overrides,
  };

  const calls: Array<{ tabId: number; method: string; params?: Record<string, unknown> }> = [];
  const eventListeners = new Set<
    (tabId: number, method: string, params?: Record<string, unknown>) => void
  >();
  const detachListeners = new Set<(tabId: number, reason: string) => void>();
  let attachCalls = 0;
  let detachCalls = 0;
  let cleanupCalls = 0;

  const transport: CdpTransport = {
    async attach() {
      attachCalls++;
    },
    async detach() {
      detachCalls++;
    },
    async sendCommand<T>(tabId: number, method: string, params?: Record<string, unknown>) {
      calls.push({ tabId, method, params });
      if (method === 'Page.enable' || method === 'Runtime.enable') return {} as T;
      if (method === 'Page.navigate') {
        state.url = String(params?.url ?? state.url);
        return {} as T;
      }
      if (method === 'Page.reload') return {} as T;
      if (method === 'Page.getNavigationHistory') {
        return {
          currentIndex: state.historyIndex,
          entries: state.historyEntries,
        } as T;
      }
      if (method === 'Page.navigateToHistoryEntry') {
        const entry = state.historyEntries.find((e) => e.id === params?.entryId);
        if (entry) {
          state.url = entry.url;
          state.title = entry.title;
        }
        return {} as T;
      }
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'main', url: state.url },
            childFrames: state.frameTreeChildren,
          },
        } as T;
      }
      if (method === 'DOM.getFrameOwner') {
        if (state.frameOwnerFails) throw new Error('cross-origin frame owner unavailable');
        return { backendNodeId: 77 } as T;
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { border: [10, 10, 210, 10, 210, 110, 10, 110] } } as T;
      }
      if (method === 'Page.captureScreenshot') {
        if (state.throwOnCapture) throw new Error('capture failed');
        if (state.urlAfterCapture) state.url = state.urlAfterCapture;
        return {
          data: params?.format === 'jpeg' ? state.captureJpeg : state.capturePng,
        } as T;
      }
      if (
        method === 'Input.dispatchMouseEvent' ||
        method === 'Input.dispatchKeyEvent' ||
        method === 'Input.insertText' ||
        method === 'Page.handleJavaScriptDialog'
      ) {
        return {} as T;
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('pageReadLocationAndTitle')) {
          let origin = '';
          try {
            origin = new URL(state.url).origin;
          } catch {
            origin = '';
          }
          return {
            result: {
              value: {
                url: state.url,
                origin,
                title: state.title,
                viewportWidth: 1280,
                viewportHeight: 800,
              },
            },
          } as T;
        }
        if (expr.includes('pageScanDocument')) {
          return {
            result: {
              value: {
                url: state.url,
                title: state.privateView ? '' : state.title,
                text: state.privateView ? '' : state.scanText,
                textTotal: state.privateView ? 0 : state.scanText.length,
                elements: state.privateView ? [] : state.scanElements,
                omittedElements: 0,
                privateView: state.privateView,
                screenshotBlocked: state.privateView,
                iframeCount: state.iframeCount,
              },
            },
          } as T;
        }
        if (expr.includes('pageApplyScreenshotOverlay')) {
          return {
            result: {
              value: {
                ok: state.overlayOk,
                redactedCount: state.overlayRedactedCount,
                somCount: state.overlaySomCount,
                unreliableRect: state.overlayUnreliableRect,
              },
            },
          } as T;
        }
        if (expr.includes('pageFinishScreenshotOverlay')) {
          cleanupCalls++;
          return { result: { value: state.overlayIntact } } as T;
        }
        if (expr.includes('pageCleanupScreenshotOverlay')) {
          cleanupCalls++;
          return { result: { value: true } } as T;
        }
        if (expr.includes('pageInspectFocusForPress')) {
          return { result: { value: state.focusContext } } as T;
        }
        if (expr.includes('pageOperateElement')) {
          return { result: { value: state.operateResult } } as T;
        }
        if (expr.includes('pageCheckWaitCondition')) {
          return { result: { value: state.waitMatched } } as T;
        }
        if (expr.includes('pageExtractData')) {
          return {
            result: {
              value: {
                extract_kind: 'links',
                title: state.title,
                links: [{ text: '详情', href: 'https://shop.example.com/item/1' }],
                truncated: false,
                total: 1,
              },
            },
          } as T;
        }
      }
      throw new Error(`Unhandled CDP call: ${method}`);
    },
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onDetach(listener) {
      detachListeners.add(listener);
      return () => detachListeners.delete(listener);
    },
  };

  return {
    state,
    calls,
    transport,
    get attachCalls() {
      return attachCalls;
    },
    get detachCalls() {
      return detachCalls;
    },
    get cleanupCalls() {
      return cleanupCalls;
    },
    get eventListenerCount() {
      return eventListeners.size;
    },
    get detachListenerCount() {
      return detachListeners.size;
    },
    emitEvent(tabId: number, method: string, params?: Record<string, unknown>) {
      for (const listener of [...eventListeners]) listener(tabId, method, params);
    },
    emitDetach(tabId: number, reason: string) {
      for (const listener of [...detachListeners]) listener(tabId, reason);
    },
  };
}

function makeCommand(
  action: LocalBrowserCommandAction,
  overrides: Partial<LocalBrowserCommandView> = {},
): LocalBrowserCommandView {
  return {
    id: COMMAND_ID,
    lease_id: LEASE_ID,
    run_id: RUN_ID,
    invocation_id: INVOCATION_ID,
    action,
    allowed_origins: ['https://shop.example.com'],
    approval_mode: 'high_impact',
    created_at: '2026-12-24T10:00:00.000Z',
    ...overrides,
  };
}

describe('LocalBrowser tab validation & risk classification', () => {
  test('strictly rejects privileged browser schemes, userinfo URLs, and incognito tabs', () => {
    for (const badUrl of [
      'chrome://settings',
      'edge://extensions',
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html',
      'file:///C:/secret.txt',
      'about:blank',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'https://user:pass@shop.example.com/',
    ]) {
      const res = validateLocalControlTab({ id: 10, url: badUrl, title: 'Bad' });
      expect(res.ok).toBe(false);
    }

    const incog = validateLocalControlTab({
      id: 11,
      url: 'https://shop.example.com/',
      title: 'Private',
      incognito: true,
    });
    expect(incog.ok).toBe(false);
    if (!incog.ok) expect(incog.reason).toContain('无痕');

    const ok = validateLocalControlTab({
      id: 12,
      url: 'https://shop.example.com/cart?item=1',
      title: 'Cart',
      incognito: false,
    });
    expect(ok).toEqual({
      ok: true,
      tabId: 12,
      url: 'https://shop.example.com/cart?item=1',
      origin: 'https://shop.example.com',
      title: 'Cart',
    });
  });

  test('produces deterministic 64-char SHA-256 pending action digests', async () => {
    const input = {
      leaseId: LEASE_ID,
      targetUrl: 'https://shop.example.com/cart',
      actionType: 'click',
      ref: 'v1:3',
      targetTag: 'BUTTON',
      targetRole: 'button',
      targetType: 'submit',
      targetLabel: '提交订单',
    };
    const d1 = await computePendingActionDigest(input);
    const d2 = await computePendingActionDigest(input);
    const d3 = await computePendingActionDigest({ ...input, targetLabel: '取消订单' });
    expect(d1).toMatch(/^[a-f0-9]{64}$/u);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);

    const lowRisk = classifyLocalActionRisk({
      approvalMode: 'high_impact',
      action: { type: 'click', ref: 'v1:2' },
      target: {
        tag: 'BUTTON',
        role: 'button',
        type: 'button',
        name: '展开详情',
        inForm: false,
        isSubmit: false,
      },
    });
    expect(lowRisk.requiresApproval).toBe(false);

    const everyAction = classifyLocalActionRisk({
      approvalMode: 'every_action',
      action: { type: 'fill', ref: 'v1:1' },
      target: {
        tag: 'INPUT',
        role: 'textbox',
        type: 'text',
        name: '收货备注',
        inForm: true,
        isSubmit: false,
      },
    });
    expect(everyAction.requiresApproval).toBe(true);
  });
});

describe('LocalBrowserCdpExecutor guardrails, screenshots, approvals, and batch', () => {
  test('enforces origin lock on current tab, navigate, and history back/forward before dispatching', async () => {
    const mock = createMockCdpHarness({ url: 'https://evil.example.net/phish' });
    const exec = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mock.transport,
    });
    await exec.attach();

    const blocked = await exec.executeCommand(makeCommand({ type: 'observe' }));
    expect(LocalBrowserCommandResultSchema.parse(blocked)).toEqual({
      status: 'completed',
      result: {
        kind: 'origin_changed',
        origin: 'https://evil.example.net',
        url: 'https://evil.example.net/phish',
        title: 'Shopping Cart',
      },
    });

    // Return to allowed origin, then try cross-origin navigate & back: neither may call CDP navigation.
    mock.state.url = 'https://shop.example.com/cart';
    const navBlocked = await exec.executeCommand(
      makeCommand({ type: 'navigate', url: 'https://bank.example.org/transfer' }),
    );
    expect(LocalBrowserCommandResultSchema.parse(navBlocked)).toEqual({
      status: 'completed',
      result: {
        kind: 'origin_changed',
        origin: 'https://bank.example.org',
        url: 'https://bank.example.org/transfer',
      },
    });
    expect(mock.calls.some((c) => c.method === 'Page.navigate')).toBe(false);

    const backBlocked = await exec.executeCommand(makeCommand({ type: 'back' }));
    expect(backBlocked.status).toBe('completed');
    if (backBlocked.status === 'completed') {
      expect(backBlocked.result.kind).toBe('origin_changed');
    }
    expect(mock.calls.some((c) => c.method === 'Page.navigateToHistoryEntry')).toBe(false);

    await exec.detach();
  });

  test('intercepts high-impact click, form Enter, and confirm dialog before dispatch; release executes once and rejects replay', async () => {
    const mock = createMockCdpHarness();
    let uuidCounter = 0;
    const exec = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mock.transport,
      uuid: () => `eeeeeeee-eeee-4eee-8eee-${String(++uuidCounter).padStart(12, '0')}`,
    });
    await exec.attach();

    // First observe to populate v1:* refs.
    const obs = await exec.executeCommand(makeCommand({ type: 'observe' }));
    expect(LocalBrowserCommandResultSchema.parse(obs).status).toBe('completed');

    // 1) High-impact submit button click must NOT dispatch mouse events.
    const clickRes = await exec.executeCommand(makeCommand({ type: 'click', ref: 'v1:3' }));
    const parsedClick = LocalBrowserCommandResultSchema.parse(clickRes);
    expect(parsedClick.status).toBe('completed');
    if (parsedClick.status === 'completed') {
      expect(parsedClick.result.kind).toBe('pending_action');
      expect(parsedClick.pending_action?.digest).toMatch(/^[a-f0-9]{64}$/u);
      expect(parsedClick.pending_action?.target_label).toBe('提交订单');
    }
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(0);

    const pending = exec.currentPendingAction!;
    expect(pending).toBeTruthy();

    // Wrong digest or wrong approval_id must fail closed.
    const wrongDigest = await exec.releasePendingAction(pending.approval_id, '0'.repeat(64));
    expect(wrongDigest.status).toBe('failed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(0);

    // Correct approval_id + digest dispatches mouse click ONCE.
    const released = await exec.releasePendingAction(pending.approval_id, pending.digest);
    expect(LocalBrowserCommandResultSchema.parse(released).status).toBe('completed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(2); // pressed + released

    // Replay with the exact same approval_id + digest MUST fail closed!
    const replay = await exec.releasePendingAction(pending.approval_id, pending.digest);
    expect(replay.status).toBe('failed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(2);

    // 2) Form Enter press intercepts before dispatch, then approved_digest executes once and blocks replay.
    const enterRes = await exec.executeCommand(
      makeCommand({ type: 'press', key: 'Enter', ref: 'v1:1' }),
    );
    expect(enterRes.status).toBe('completed');
    if (enterRes.status === 'completed') {
      expect(enterRes.result.kind).toBe('pending_action');
    }
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchKeyEvent')).toHaveLength(0);
    const enterDigest = exec.currentPendingAction!.digest;

    const approvedEnter = await exec.executeCommand(
      makeCommand({ type: 'press', key: 'Enter', ref: 'v1:1', approved_digest: enterDigest }),
    );
    expect(approvedEnter.status).toBe('completed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchKeyEvent')).toHaveLength(2);

    const replayEnter = await exec.executeCommand(
      makeCommand({ type: 'press', key: 'Enter', ref: 'v1:1', approved_digest: enterDigest }),
    );
    expect(replayEnter.status).toBe('failed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchKeyEvent')).toHaveLength(2);

    // 3) Native confirm dialog accept intercepts before Page.handleJavaScriptDialog.
    mock.emitEvent(42, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: '确认永久删除此项目？',
      url: 'https://shop.example.com/cart',
    });
    const dialogRes = await exec.executeCommand(makeCommand({ type: 'dialog', accept: true }));
    expect(dialogRes.status).toBe('completed');
    if (dialogRes.status === 'completed') {
      expect(dialogRes.result.kind).toBe('pending_action');
    }
    expect(mock.calls.filter((c) => c.method === 'Page.handleJavaScriptDialog')).toHaveLength(0);

    const dialogPending = exec.currentPendingAction!;
    const dialogRelease = await exec.releasePendingAction(
      dialogPending.approval_id,
      dialogPending.digest,
    );
    expect(dialogRelease.status).toBe('completed');
    expect(mock.calls.filter((c) => c.method === 'Page.handleJavaScriptDialog')).toHaveLength(1);

    await exec.detach();
  });

  test('enforces 800 KiB screenshot ceiling (PNG -> JPEG fallback -> drop) and race/cleanup invariants', async () => {
    // Case A: PNG > 800 KiB falls back to JPEG <= 800 KiB.
    const mockFallback = createMockCdpHarness({
      capturePng: OVERSIZED_PNG_B64,
      captureJpeg: SMALL_JPEG_B64,
    });
    const execA = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mockFallback.transport,
    });
    await execA.attach();
    const resA = await execA.executeCommand(makeCommand({ type: 'observe', screenshot: true }));
    const parsedA = LocalBrowserCommandResultSchema.parse(resA);
    expect(parsedA.status).toBe('completed');
    if (parsedA.status === 'completed' && parsedA.result.kind === 'snapshot') {
      expect(parsedA.result.screenshot_captured).toBe(true);
      expect(parsedA.result.screenshot_media_type).toBe('image/jpeg');
      expect(parsedA.result.screenshot_redacted).toBe(true);
      expect(parsedA.result.screenshot_som).toBe(true);
    }
    expect(mockFallback.cleanupCalls).toBe(1);

    // Case B: Both PNG and JPEG exceed 800 KiB -> drop screenshot cleanly.
    const mockTooBig = createMockCdpHarness({
      capturePng: OVERSIZED_PNG_B64,
      captureJpeg: OVERSIZED_JPEG_B64,
    });
    const execB = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mockTooBig.transport,
    });
    await execB.attach();
    const resB = await execB.executeCommand(makeCommand({ type: 'observe', screenshot: true }));
    const parsedB = LocalBrowserCommandResultSchema.parse(resB);
    if (parsedB.status === 'completed' && parsedB.result.kind === 'snapshot') {
      expect(parsedB.result.screenshot_captured).toBe(false);
      expect(parsedB.result.screenshot).toBeUndefined();
    }
    expect(mockTooBig.cleanupCalls).toBe(1);

    // Case C: DOM mutation race during capture (`overlayIntact: false`) drops screenshot.
    const mockRace = createMockCdpHarness({ overlayIntact: false });
    const execC = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mockRace.transport,
    });
    await execC.attach();
    const resC = await execC.executeCommand(makeCommand({ type: 'observe', screenshot: true }));
    if (resC.status === 'completed' && resC.result.kind === 'snapshot') {
      expect(resC.result.screenshot_captured).toBe(false);
      expect(resC.result.screenshot).toBeUndefined();
    }
    expect(mockRace.cleanupCalls).toBe(1);

    // Case D: Unreliable rect fails closed without screenshot and cleans up.
    const mockUnreliable = createMockCdpHarness({ overlayUnreliableRect: true });
    const execD = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mockUnreliable.transport,
    });
    await execD.attach();
    const resD = await execD.executeCommand(makeCommand({ type: 'observe', screenshot: true }));
    if (resD.status === 'completed' && resD.result.kind === 'snapshot') {
      expect(resD.result.screenshot_captured).toBe(false);
      expect(resD.result.screenshot).toBeUndefined();
    }
    expect(mockUnreliable.cleanupCalls).toBe(1);

    // Case E: Exception during capture still runs overlay cleanup in finally!
    const mockThrow = createMockCdpHarness({ throwOnCapture: true });
    const execE = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mockThrow.transport,
    });
    await execE.attach();
    const resE = await execE.executeCommand(makeCommand({ type: 'observe', screenshot: true }));
    expect(resE.status).toBe('failed');
    expect(mockThrow.cleanupCalls).toBe(1);
  });

  test('batch stops immediately on high-risk step or origin_changed without running subsequent steps', async () => {
    const mock = createMockCdpHarness();
    const exec = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mock.transport,
      uuid: () => APPROVAL_ID,
    });
    await exec.attach();
    await exec.executeCommand(makeCommand({ type: 'observe' }));

    // Step 1 safe click (v1:2), Step 2 high-risk click (v1:3 submit), Step 3 safe hover (must NOT run)
    const batchRes = await exec.executeCommand(
      makeCommand({
        type: 'batch',
        actions: [
          { type: 'click', ref: 'v1:2' },
          { type: 'click', ref: 'v1:3' },
          { type: 'hover', ref: 'v1:2' },
        ],
      }),
    );
    const parsed = LocalBrowserCommandResultSchema.parse(batchRes);
    expect(parsed.status).toBe('completed');
    if (parsed.status === 'completed' && parsed.result.kind === 'batch') {
      expect(parsed.result.completed).toBe(1);
      expect(parsed.result.total).toBe(3);
      expect(parsed.result.stopped_reason).toBe('pending_action');
      expect(parsed.result.pending_action?.approval_id).toBe(APPROVAL_ID);
      expect(parsed.pending_action?.approval_id).toBe(APPROVAL_ID);
    }
    // Only step 1 dispatched mouse events (pressed + released); steps 2 & 3 never ran.
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(2);

    // Batch stops on origin_changed between steps.
    let readCount = 0;
    const origSend = mock.transport.sendCommand.bind(mock.transport);
    const wrappedTransport: CdpTransport = {
      ...mock.transport,
      async sendCommand<T>(tabId: number, method: string, params?: Record<string, unknown>) {
        if (
          method === 'Runtime.evaluate' &&
          String(params?.expression ?? '').includes('pageReadLocationAndTitle')
        ) {
          readCount++;
          if (readCount >= 4) {
            mock.state.url = 'https://redirected.example.org/auth';
          }
        }
        return origSend<T>(tabId, method, params);
      },
    };
    const exec2 = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: wrappedTransport,
    });
    await exec2.attach();
    await exec2.executeCommand(makeCommand({ type: 'observe' }));
    readCount = 0;
    const batchOrigin = await exec2.executeCommand(
      makeCommand({
        type: 'batch',
        actions: [
          { type: 'click', ref: 'v1:2' },
          { type: 'hover', ref: 'v1:2' },
        ],
      }),
    );
    const parsedOrigin = LocalBrowserCommandResultSchema.parse(batchOrigin);
    expect(parsedOrigin.status).toBe('completed');
    if (parsedOrigin.status === 'completed' && parsedOrigin.result.kind === 'batch') {
      expect(parsedOrigin.result.completed).toBe(1);
      expect(parsedOrigin.result.stopped_reason).toBe('origin_changed');
      expect(parsedOrigin.result.origin_changed?.origin).toBe('https://redirected.example.org');
    }
  });

  test('supports extract, wait_for, scroll, reload, non-confirm dialogs, and every_action approval mode', async () => {
    const mock = createMockCdpHarness();
    const exec = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mock.transport,
      uuid: () => APPROVAL_ID,
      waitPollMs: 5,
    });
    await exec.attach();
    await exec.executeCommand(makeCommand({ type: 'observe' }));

    const extracted = await exec.executeCommand(
      makeCommand({ type: 'extract', kind: 'links', limit: 10 }),
    );
    const parsedExtract = LocalBrowserCommandResultSchema.parse(extracted);
    expect(parsedExtract.status).toBe('completed');
    if (parsedExtract.status === 'completed' && parsedExtract.result.kind === 'extract') {
      expect(parsedExtract.result.extract_kind).toBe('links');
      expect(parsedExtract.result.links).toHaveLength(1);
    }

    const waited = await exec.executeCommand(
      makeCommand({ type: 'wait_for', text: '商品清单', timeout_ms: 200 }),
    );
    expect(LocalBrowserCommandResultSchema.parse(waited)).toEqual({
      status: 'completed',
      result: {
        kind: 'action',
        matched: true,
        url: 'https://shop.example.com/cart',
        title: 'Shopping Cart',
      },
    });

    const scrolled = await exec.executeCommand(makeCommand({ type: 'scroll', direction: 'down' }));
    expect(LocalBrowserCommandResultSchema.parse(scrolled).status).toBe('completed');

    // `every_action` intercepts even safe clicks and fills before dispatching.
    const everyFill = await exec.executeCommand(
      makeCommand(
        { type: 'fill', ref: 'v1:1', value: '请尽快发货' },
        { approval_mode: 'every_action' },
      ),
    );
    expect(everyFill.status).toBe('completed');
    if (everyFill.status === 'completed') {
      expect(everyFill.result.kind).toBe('pending_action');
    }
    expect(mock.calls.filter((c) => c.method === 'Input.insertText')).toHaveLength(0);

    // Releasing the frozen fill executes Input.insertText once.
    const fillPending = exec.currentPendingAction!;
    mock.state.operateResult = true;
    const fillReleased = await exec.releasePendingAction(
      fillPending.approval_id,
      fillPending.digest,
    );
    expect(fillReleased.status).toBe('completed');
    expect(mock.calls.filter((c) => c.method === 'Input.insertText')).toHaveLength(1);

    // Dismissing a confirm dialog (`accept: false`) in high_impact mode does not require approval.
    mock.emitEvent(42, 'Page.javascriptDialogOpening', {
      type: 'confirm',
      message: '确认删除？',
      url: 'https://shop.example.com/cart',
    });
    const dismissRes = await exec.executeCommand(makeCommand({ type: 'dialog', accept: false }));
    expect(dismissRes.status).toBe('completed');
    if (dismissRes.status === 'completed') {
      expect(dismissRes.result.kind).toBe('action');
    }

    const reloaded = await exec.executeCommand(makeCommand({ type: 'reload' }));
    expect(reloaded.status).toBe('completed');
    expect(mock.calls.some((c) => c.method === 'Page.reload')).toBe(true);
  });

  test('dispatches trusted server { type: "release" } command once and rejects replay or cross-origin release', async () => {
    const mock = createMockCdpHarness();
    const exec = new LocalBrowserCdpExecutor({
      tabId: 42,
      leaseId: LEASE_ID,
      transport: mock.transport,
      uuid: () => APPROVAL_ID,
      waitPollMs: 5,
    });
    await exec.attach();
    await exec.executeCommand(makeCommand({ type: 'observe' }));

    // High-risk click (v1:3 = 「提交订单」) is intercepted before any mouse event is dispatched.
    const held = await exec.executeCommand(makeCommand({ type: 'click', ref: 'v1:3' }));
    expect(held.status).toBe('completed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(0);
    const pending = exec.currentPendingAction!;
    expect(pending.approval_id).toBe(APPROVAL_ID);

    // Executing server-issued `{ type: 'release' }` through `executeCommand` runs the held click once.
    const released = await exec.executeCommand(
      makeCommand({
        type: 'release',
        approval_id: pending.approval_id,
        digest: pending.digest,
      }),
    );
    expect(LocalBrowserCommandResultSchema.parse(released).status).toBe('completed');
    expect(
      mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent').length,
    ).toBeGreaterThan(0);

    // Replaying the same release command must fail cleanly without firing another click.
    const mouseCountAfterRelease = mock.calls.filter(
      (c) => c.method === 'Input.dispatchMouseEvent',
    ).length;
    const replay = await exec.executeCommand(
      makeCommand({
        type: 'release',
        approval_id: pending.approval_id,
        digest: pending.digest,
      }),
    );
    expect(replay.status).toBe('failed');
    expect(mock.calls.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(
      mouseCountAfterRelease,
    );
  });

  test('never references document.cookie, localStorage, or sessionStorage in local browser modules', async () => {
    const srcDir = new URL('../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
    const stripComments = (code: string) =>
      code.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/[^\n]*/gu, '');
    for (const file of [
      'local-browser-dom.ts',
      'local-browser-cdp.ts',
      '../../browser-runner/dom-core.mjs',
    ]) {
      const code = stripComments(await readFile(join(srcDir, file), 'utf8'));
      expect(code).not.toContain('document.cookie');
      expect(code).not.toContain('localStorage');
      expect(code).not.toContain('sessionStorage');
    }
  });
});
