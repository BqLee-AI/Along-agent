import { describe, expect, test } from 'bun:test';
import {
  LocalBrowserCommandResultSchema,
  type LocalBrowserCommandView,
  type LocalBrowserLeaseView,
  type LocalBrowserPendingAction,
} from '@along/contracts';
import { AlongExtensionClient } from '../src/api-client.js';
import type { CdpTransport } from '../src/local-browser-cdp.js';
import { LocalBrowserController } from '../src/local-browser-controller.js';
import { mountSidepanel } from '../src/sidepanel.js';

const VALID_TOKEN = `along_ext_${'a'.repeat(43)}`;
const LEASE_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const BOT_ID = '33333333-3333-4333-8333-333333333333';
const CONV_ID = '44444444-4444-4444-8444-444444444444';
const CMD_ID = '55555555-5555-4555-8555-555555555555';
const INVOCATION_ID = '66666666-6666-4666-8666-666666666666';
const APPROVAL_ID = '77777777-7777-4777-8777-777777777777';

function okJson(data: unknown) {
  return Response.json({ code: 0, data, msg: 'ok', error: null, request_id: 'req-1' });
}

function makeLease(overrides: Partial<LocalBrowserLeaseView> = {}): LocalBrowserLeaseView {
  return {
    id: LEASE_ID,
    run_id: null,
    initial_origin: 'https://shop.example.com',
    allowed_origins: ['https://shop.example.com'],
    current_url: 'https://shop.example.com/cart',
    tab_title: 'Shopping Cart',
    approval_mode: 'high_impact',
    status: 'open',
    heartbeat_at: '2026-12-24T10:00:00.000Z',
    expires_at: '2026-12-24T10:01:30.000Z',
    revoked_at: null,
    revoke_reason: null,
    created_at: '2026-12-24T10:00:00.000Z',
    updated_at: '2026-12-24T10:00:00.000Z',
    ...overrides,
  };
}

function createSimpleTransport(options?: { url?: string; screenshotB64?: string }) {
  let currentUrl = options?.url ?? 'https://shop.example.com/cart';
  let attached = false;
  let attachCount = 0;
  let detachCount = 0;
  const eventListeners = new Set<
    (tabId: number, method: string, params?: Record<string, unknown>) => void
  >();
  const detachListeners = new Set<(tabId: number, reason: string) => void>();

  const transport: CdpTransport = {
    async attach() {
      attached = true;
      attachCount++;
    },
    async detach() {
      attached = false;
      detachCount++;
    },
    async sendCommand<T>(_tabId: number, method: string, params?: Record<string, unknown>) {
      if (method === 'Page.enable' || method === 'Runtime.enable') return {} as T;
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', url: currentUrl }, childFrames: [] } } as T;
      }
      if (method === 'Page.captureScreenshot') {
        return { data: options?.screenshotB64 ?? `iVBORw0KGgo${'A'.repeat(25)}` } as T;
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('pageReadLocationAndTitle')) {
          return {
            result: {
              value: {
                url: currentUrl,
                origin: new URL(currentUrl).origin,
                title: 'Shopping Cart',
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
                url: currentUrl,
                title: 'Shopping Cart',
                text: '购物车正文',
                textTotal: 5,
                elements: [
                  {
                    id: 1,
                    tag: 'BUTTON',
                    role: 'button',
                    type: 'submit',
                    name: '提交订单',
                    inForm: true,
                    isSubmit: true,
                  },
                ],
                omittedElements: 0,
                privateView: false,
                screenshotBlocked: false,
                iframeCount: 0,
              },
            },
          } as T;
        }
        if (expr.includes('pageApplyScreenshotOverlay')) {
          return {
            result: {
              value: { ok: true, redactedCount: 1, somCount: 1, unreliableRect: false },
            },
          } as T;
        }
        if (expr.includes('pageFinishScreenshotOverlay')) {
          return { result: { value: true } } as T;
        }
      }
      return {} as T;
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
    transport,
    setUrl(url: string) {
      currentUrl = url;
    },
    get attached() {
      return attached;
    },
    get attachCount() {
      return attachCount;
    },
    get detachCount() {
      return detachCount;
    },
    get listenerCount() {
      return eventListeners.size + detachListeners.size;
    },
    triggerDetach(tabId: number, reason = 'canceled_by_user') {
      attached = false;
      for (const listener of [...detachListeners]) listener(tabId, reason);
    },
  };
}

class FakeEvent {
  defaultPrevented = false;
  constructor(readonly type: string) {}
  preventDefault() {
    this.defaultPrevented = true;
  }
}

class FakeNode {
  parentNode: FakeElement | null = null;
  constructor(public _text = '') {}
  get textContent() {
    return this._text;
  }
  set textContent(v: string) {
    this._text = v;
  }
}

class FakeElement extends FakeNode {
  readonly attrs = new Map<string, string>();
  readonly children: FakeNode[] = [];
  readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
  value = '';
  disabled = false;
  hidden = false;
  className = '';

  constructor(readonly tagName: string) {
    super('');
  }

  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
    if (name === 'value') this.value = value;
    if (name === 'disabled') this.disabled = true;
    if (name === 'hidden') this.hidden = true;
    if (name === 'class') this.className = value;
  }

  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }

  get id() {
    return this.attrs.get('id') ?? '';
  }

  append(...nodes: Array<FakeNode | string>) {
    for (const n of nodes) {
      const child = typeof n === 'string' ? new FakeNode(n) : n;
      child.parentNode = this;
      this.children.push(child);
    }
  }

  override get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }

  override set textContent(v: string) {
    this.children.length = 0;
    if (v) this.append(new FakeNode(v));
  }

  focus() {}

  addEventListener(type: string, fn: (event: FakeEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: FakeEvent) {
    for (const fn of this.listeners.get(event.type) ?? []) fn(event);
  }

  findById(id: string): FakeElement | null {
    if (this.id === id) return this;
    for (const child of this.children) {
      if (child instanceof FakeElement) {
        const hit = child.findById(id);
        if (hit) return hit;
      }
    }
    return null;
  }
}

class FakeDocument {
  createElement(tag: string) {
    return new FakeElement(tag);
  }
  createTextNode(text: string) {
    return new FakeNode(text);
  }
  getElementById() {
    return null;
  }
}

describe('LocalBrowserController lifecycle, heartbeat, long-poll, and 3-way kill-switch', () => {
  test('claims command via long-poll, executes with >128KiB screenshot payload, submits result, and detaches on heartbeat revoked', async () => {
    // 200 KiB valid PNG base64 (> 128 KiB regular limit, < 800 KiB screenshot limit, < 1.5 MiB body limit)
    const mediumPngB64 = `iVBORw0KGgo${'A'.repeat(280_001)}`;
    const mockCdp = createSimpleTransport({ screenshotB64: mediumPngB64 });
    const submittedResults: unknown[] = [];
    const tabRemovedListeners = new Set<(tabId: number) => void>();
    let pollCalls = 0;
    let heartbeatCalls = 0;

    const command: LocalBrowserCommandView = {
      id: CMD_ID,
      lease_id: LEASE_ID,
      run_id: RUN_ID,
      invocation_id: INVOCATION_ID,
      action: { type: 'observe', screenshot: true },
      allowed_origins: ['https://shop.example.com'],
      approval_mode: 'high_impact',
      created_at: '2026-12-24T10:00:00.000Z',
    };

    const resultSubmitted = Promise.withResolvers<void>();
    const client = new AlongExtensionClient(
      'http://127.0.0.1:3000',
      VALID_TOKEN,
      async (url, init) => {
        if (url.endsWith('/api/v1/local-browser/leases') && init?.method === 'POST') {
          return okJson(makeLease());
        }
        if (url.includes(`/api/v1/local-browser/leases/${LEASE_ID}/next-command`)) {
          pollCalls++;
          if (pollCalls === 1) {
            return okJson({ command, lease: makeLease({ status: 'bound', run_id: RUN_ID }) });
          }
          // Keep second poll pending until aborted.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError')),
            );
          });
        }
        if (url.endsWith(`/api/v1/local-browser/leases/${LEASE_ID}/commands/${CMD_ID}/result`)) {
          const parsed = LocalBrowserCommandResultSchema.parse(JSON.parse(String(init?.body)));
          submittedResults.push(parsed);
          resultSubmitted.resolve();
          return okJson({ command_id: CMD_ID, status: 'completed', pending_approval_id: null });
        }
        if (url.endsWith(`/api/v1/local-browser/leases/${LEASE_ID}/heartbeat`)) {
          heartbeatCalls++;
          return okJson(makeLease({ status: 'revoked', revoke_reason: 'web_stopped' }));
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    );

    const ctrl = new LocalBrowserController({
      queryActiveTab: async () => ({
        id: 77,
        url: 'https://shop.example.com/cart',
        title: 'Shopping Cart',
      }),
      requestDebuggerPermission: async () => true,
      onTabRemoved: (listener) => {
        tabRemovedListeners.add(listener);
        return () => tabRemovedListeners.delete(listener);
      },
      transport: mockCdp.transport,
      heartbeatIntervalMs: 60_000,
      pollWaitMs: 100,
    });

    expect(await ctrl.startTakeover(client)).toBe(true);
    expect(ctrl.state.phase).toBe('active');
    expect(tabRemovedListeners.size).toBe(1);

    await resultSubmitted.promise;
    expect(submittedResults).toHaveLength(1);
    const first = submittedResults[0] as {
      status: string;
      result: { screenshot_captured?: boolean };
    };
    expect(first.status).toBe('completed');
    expect(first.result.screenshot_captured).toBe(true);

    // Heartbeat returns `revoked` -> immediately detaches CDP and removes all listeners!
    await ctrl.sendHeartbeatOnce();
    expect(heartbeatCalls).toBe(1);
    expect(ctrl.state.phase).toBe('idle');
    expect(mockCdp.attached).toBe(false);
    expect(mockCdp.detachCount).toBe(1);
    expect(mockCdp.listenerCount).toBe(0);
    expect(tabRemovedListeners.size).toBe(0);
  });

  test('three-way kill switch: Chrome onDetach, tabs.onRemoved, and user Stop each detach, revoke, and remove all listeners', async () => {
    for (const trigger of ['debugger_detached', 'tab_closed', 'user_stopped'] as const) {
      const mockCdp = createSimpleTransport();
      const revokeReasons: string[] = [];
      const tabRemovedListeners = new Set<(tabId: number) => void>();

      const client = new AlongExtensionClient(
        'http://127.0.0.1:3000',
        VALID_TOKEN,
        async (url, init) => {
          if (url.endsWith('/api/v1/local-browser/leases') && init?.method === 'POST') {
            return okJson(makeLease());
          }
          if (url.includes('/next-command')) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('Aborted', 'AbortError')),
              );
            });
          }
          if (url.endsWith(`/api/v1/local-browser/leases/${LEASE_ID}/revoke`)) {
            const body = JSON.parse(String(init?.body)) as { reason?: string };
            revokeReasons.push(body.reason ?? '');
            return okJson(makeLease({ status: 'revoked', revoke_reason: body.reason ?? null }));
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      );

      const ctrl = new LocalBrowserController({
        queryActiveTab: async () => ({
          id: 88,
          url: 'https://shop.example.com/cart',
          title: 'Cart',
        }),
        requestDebuggerPermission: async () => true,
        onTabRemoved: (listener) => {
          tabRemovedListeners.add(listener);
          return () => tabRemovedListeners.delete(listener);
        },
        transport: mockCdp.transport,
        heartbeatIntervalMs: 60_000,
      });

      expect(await ctrl.startTakeover(client)).toBe(true);
      expect(tabRemovedListeners.size).toBe(1);
      expect(mockCdp.listenerCount).toBe(2);

      if (trigger === 'debugger_detached') {
        mockCdp.triggerDetach(88, 'canceled_by_user');
      } else if (trigger === 'tab_closed') {
        // Closing an unrelated tab must NOT stop takeover!
        for (const fn of [...tabRemovedListeners]) fn(999);
        expect(ctrl.state.phase).toBe('active');
        // Closing the controlled tab MUST immediately trigger kill-switch.
        for (const fn of [...tabRemovedListeners]) fn(88);
      } else {
        await ctrl.stopTakeover('user_stopped');
      }

      await new Promise((r) => setTimeout(r, 15));
      expect(ctrl.state.phase).toBe('idle');
      expect(revokeReasons).toEqual([trigger]);
      expect(mockCdp.attached).toBe(false);
      expect(mockCdp.listenerCount).toBe(0);
      expect(tabRemovedListeners.size).toBe(0);
    }
  });

  test('rejects incognito/privileged tabs before requesting debugger permission', async () => {
    let permissionAsked = false;
    const ctrl = new LocalBrowserController({
      queryActiveTab: async () => ({
        id: 10,
        url: 'chrome://settings',
        title: 'Settings',
      }),
      requestDebuggerPermission: async () => {
        permissionAsked = true;
        return true;
      },
    });
    const client = new AlongExtensionClient('http://127.0.0.1:3000', VALID_TOKEN, async () => {
      throw new Error('server must not be called');
    });

    expect(await ctrl.startTakeover(client)).toBe(false);
    expect(permissionAsked).toBe(false);
    expect(ctrl.state.phase).toBe('idle');
    expect(ctrl.state.error).toContain('chrome://');
  });
});

describe('Sidepanel UI integration for local browser takeover, origin grant, pending approval, and stop', () => {
  test('renders takeover bar, sends local_browser_lease_id while active, grants cross-origin, approves high-risk action, and stops cleanly', async () => {
    const doc = new FakeDocument();
    const prevDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: doc,
    });

    const mockCdp = createSimpleTransport();
    const grantedOrigins: string[] = [];
    const approvalDecisions: Array<{ approvalId: string; digest: string; decision: string }> = [];
    const resumeCalls: Array<{ checkpoint_id: string; idempotency_key: string }> = [];
    const callOrder: string[] = [];
    const sentMessages: unknown[] = [];
    const revokeReasons: string[] = [];
    const CHECKPOINT_ID = '77777777-7777-4777-8777-777777777777';
    const resumeFinished = Promise.withResolvers<void>();
    let pollStep = 0;

    const pendingCommandQueue: Array<LocalBrowserCommandView | null> = [
      // 1st command: observe -> populates v1:1 (submit button)
      {
        id: '55555555-5555-4555-8555-555555555501',
        lease_id: LEASE_ID,
        run_id: RUN_ID,
        invocation_id: '66666666-6666-4666-8666-666666666601',
        action: { type: 'observe' },
        allowed_origins: ['https://shop.example.com'],
        approval_mode: 'high_impact',
        created_at: '2026-12-24T10:00:00.000Z',
      },
      // 2nd command: navigate cross-origin -> triggers originPrompt in UI
      {
        id: '55555555-5555-4555-8555-555555555502',
        lease_id: LEASE_ID,
        run_id: RUN_ID,
        invocation_id: '66666666-6666-4666-8666-666666666602',
        action: { type: 'navigate', url: 'https://pay.example.org/checkout' },
        allowed_origins: ['https://shop.example.com'],
        approval_mode: 'high_impact',
        created_at: '2026-12-24T10:00:01.000Z',
      },
    ];

    const originPromptReady = Promise.withResolvers<void>();
    const approvalCardReady = Promise.withResolvers<void>();
    const waitForNextPollGate = Promise.withResolvers<LocalBrowserCommandView>();

    let reportedPending: LocalBrowserPendingAction | null = null;

    try {
      const root = doc.createElement('div');
      const controller = mountSidepanel(root as unknown as HTMLElement, {
        storage: {
          async load() {
            return { instanceOrigin: 'http://127.0.0.1:3100', token: VALID_TOKEN };
          },
          async save() {},
          async clearToken() {},
        },
        capturePage: async () => ({ ok: false, reason: 'unused' }),
        localBrowser: {
          queryActiveTab: async () => ({
            id: 55,
            url: 'https://shop.example.com/cart',
            title: 'Shopping Cart',
          }),
          requestDebuggerPermission: async () => true,
          onTabRemoved: () => () => undefined,
          transport: mockCdp.transport,
          heartbeatIntervalMs: 60_000,
          uuid: () => APPROVAL_ID,
        },
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/v1/me')) {
            return okJson({
              user: { id: '99999999-9999-4999-8999-999999999999', display_name: 'Tester' },
              csrf_token: null,
              confirmed_timezone: 'Asia/Shanghai',
            });
          }
          if (url.includes('/api/v1/bots?')) {
            return okJson({
              items: [{ id: BOT_ID, config: { name: '浏览器助手', role: 'browser' } }],
            });
          }
          if (url.endsWith(`/api/v1/bots/${BOT_ID}/conversations`)) {
            return okJson({ conversation_id: CONV_ID });
          }
          if (url.endsWith('/api/v1/conversations/messages')) {
            sentMessages.push(JSON.parse(String(init?.body)));
            return new Response('', {
              status: 200,
              headers: { 'content-type': 'text/event-stream', 'x-run-id': RUN_ID },
            });
          }
          if (url.includes(`/api/v1/conversations/${CONV_ID}/messages`)) {
            return okJson({ items: [], next_cursor: null });
          }
          if (url.endsWith('/api/v1/local-browser/leases') && init?.method === 'POST') {
            return okJson(makeLease());
          }
          if (url.includes('/next-command')) {
            const idx = pollStep++;
            if (idx < pendingCommandQueue.length) {
              return okJson({
                command: pendingCommandQueue[idx],
                lease: makeLease({ status: 'bound', run_id: RUN_ID }),
              });
            }
            if (idx === pendingCommandQueue.length) {
              const cmd = await waitForNextPollGate.promise;
              return okJson({
                command: cmd,
                lease: makeLease({ status: 'bound', run_id: RUN_ID }),
              });
            }
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('Aborted', 'AbortError')),
              );
            });
          }
          if (url.includes('/commands/') && url.endsWith('/result')) {
            const body = JSON.parse(String(init?.body)) as {
              result?: { kind?: string };
              pending_action?: LocalBrowserPendingAction;
            };
            if (body.result?.kind === 'origin_changed') originPromptReady.resolve();
            if (body.pending_action) {
              reportedPending = body.pending_action;
              approvalCardReady.resolve();
            }
            return okJson({
              command_id: CMD_ID,
              status: 'completed',
              pending_approval_id: body.pending_action?.approval_id ?? null,
            });
          }
          if (url.endsWith(`/api/v1/local-browser/leases/${LEASE_ID}/grant-origin`)) {
            const body = JSON.parse(String(init?.body)) as { origin: string };
            grantedOrigins.push(body.origin);
            return okJson(
              makeLease({
                allowed_origins: ['https://shop.example.com', body.origin],
              }),
            );
          }
          if (
            url.includes(`/api/v1/local-browser/leases/${LEASE_ID}/approvals/`) &&
            url.endsWith('/decide')
          ) {
            const approvalId = url.split('/approvals/')[1]!.split('/decide')[0]!;
            const body = JSON.parse(String(init?.body)) as { digest: string; decision: string };
            callOrder.push('decide');
            approvalDecisions.push({ approvalId, digest: body.digest, decision: body.decision });
            return okJson({
              approval_id: approvalId,
              command_id: CMD_ID,
              status: body.decision === 'approve' ? 'approved' : 'rejected',
              decided_at: '2026-12-24T10:00:05.000Z',
            });
          }
          if (url.endsWith(`/api/v1/conversations/${CONV_ID}/runs/${RUN_ID}`)) {
            callOrder.push('getRunView');
            return okJson({
              conversation_id: CONV_ID,
              run_id: RUN_ID,
              attempt_id: '88888888-8888-4888-8888-888888888888',
              attempt_no: 1,
              execution: 'harness',
              model_selection: { state: 'not_applicable' },
              execution_lifecycle: 'server-owned',
              status: 'suspended_approval',
              can_resume: true,
              local_browser_lease_id: LEASE_ID,
              waiting: {
                checkpoint_id: CHECKPOINT_ID,
                invocation_id: '66666666-6666-4666-8666-666666666603',
                approval_id: reportedPending?.approval_id ?? APPROVAL_ID,
                approval_kind: 'browser',
              },
            });
          }
          if (url.endsWith(`/api/v1/conversations/${CONV_ID}/runs/${RUN_ID}/actions/resume`)) {
            callOrder.push('resume');
            const body = JSON.parse(String(init?.body)) as {
              checkpoint_id: string;
              idempotency_key: string;
            };
            resumeCalls.push(body);
            resumeFinished.resolve();
            return new Response('', {
              status: 200,
              headers: { 'content-type': 'text/event-stream', 'x-run-id': RUN_ID },
            });
          }
          if (url.endsWith(`/api/v1/local-browser/leases/${LEASE_ID}/revoke`)) {
            const body = JSON.parse(String(init?.body)) as { reason?: string };
            revokeReasons.push(body.reason ?? '');
            return okJson(makeLease({ status: 'revoked' }));
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      });

      await new Promise((r) => setTimeout(r, 20));
      expect(controller.state.status).toBe('ready');

      const takeoverBtn = root.findById('along-local-takeover-btn')!;
      const activeRow = root.findById('along-local-active-row')!;
      const originCard = root.findById('along-local-origin-card')!;
      const grantBtn = root.findById('along-local-grant-origin-btn')!;
      const approvalCard = root.findById('along-local-approval-card')!;
      const approveBtn = root.findById('along-local-approve-btn')!;
      const stopBtn = root.findById('along-local-stop-btn')!;

      expect(activeRow.hidden).toBe(true);
      expect(originCard.hidden).toBe(true);
      expect(approvalCard.hidden).toBe(true);

      // Click 「接管当前标签页」
      takeoverBtn.dispatchEvent(new FakeEvent('click'));
      await originPromptReady.promise;
      await new Promise((r) => setTimeout(r, 15));

      expect(activeRow.hidden).toBe(false);
      expect(root.findById('along-local-origin')!.textContent).toBe('https://shop.example.com');
      expect(originCard.hidden).toBe(false);
      expect(root.findById('along-local-origin-prompt-text')!.textContent).toContain(
        'https://pay.example.org',
      );

      // Sending a message while takeover is active attaches `local_browser_lease_id`.
      controller.setDraftText('帮我核对购物车并准备下单');
      expect(await controller.sendMessage()).toBe(true);
      expect(sentMessages).toHaveLength(1);
      expect((sentMessages[0] as { local_browser_lease_id?: string }).local_browser_lease_id).toBe(
        LEASE_ID,
      );

      // Click 「允许继续控制此站点」
      grantBtn.dispatchEvent(new FakeEvent('click'));
      await new Promise((r) => setTimeout(r, 15));
      expect(grantedOrigins).toEqual(['https://pay.example.org']);
      expect(originCard.hidden).toBe(true);

      // Deliver a high-risk click command -> renders approval card with readable summary & buttons.
      waitForNextPollGate.resolve({
        id: '55555555-5555-4555-8555-555555555503',
        lease_id: LEASE_ID,
        run_id: RUN_ID,
        invocation_id: '66666666-6666-4666-8666-666666666603',
        action: { type: 'click', ref: 'v1:1' },
        allowed_origins: ['https://shop.example.com', 'https://pay.example.org'],
        approval_mode: 'high_impact',
        created_at: '2026-12-24T10:00:02.000Z',
      });
      await approvalCardReady.promise;
      await new Promise((r) => setTimeout(r, 15));

      expect(approvalCard.hidden).toBe(false);
      expect(root.findById('along-local-approval-summary')!.textContent).toContain('提交订单');
      expect(reportedPending).toBeTruthy();

      // Click 「批准并继续」 -> decides approval first, then fetches RunView and resumes checkpoint.
      expect(approveBtn.textContent).toBe('批准并继续');
      expect(callOrder).toEqual([]);
      approveBtn.dispatchEvent(new FakeEvent('click'));
      await resumeFinished.promise;
      await new Promise((r) => setTimeout(r, 15));
      expect(approvalDecisions).toEqual([
        {
          approvalId: reportedPending!.approval_id,
          digest: reportedPending!.digest,
          decision: 'approve',
        },
      ]);
      expect(callOrder).toEqual(['decide', 'getRunView', 'resume']);
      expect(resumeCalls).toHaveLength(1);
      expect(resumeCalls[0]?.checkpoint_id).toBe(CHECKPOINT_ID);
      expect(approvalCard.hidden).toBe(true);

      // Click 「停止控制」
      stopBtn.dispatchEvent(new FakeEvent('click'));
      await new Promise((r) => setTimeout(r, 15));
      expect(revokeReasons).toEqual(['user_stopped']);
      expect(activeRow.hidden).toBe(true);
      expect(mockCdp.attached).toBe(false);

      // Switching mode to `every_action` and restarting takeover sends `approval_mode: 'every_action'`,
      // and HTTP 401 (`handleUnauthorized`) immediately detaches CDP without lingering listeners.
      const modeSelect = root.findById('along-local-mode-select')!;
      modeSelect.value = 'every_action';
      modeSelect.dispatchEvent(new FakeEvent('change'));
      expect(controller.state.localBrowser.approvalMode).toBe('every_action');

      await controller.handleUnauthorized();
      expect(controller.state.status).toBe('unpaired');
      expect(mockCdp.attached).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        writable: true,
        value: prevDoc,
      });
    }
  });

  test('enforces 128 KiB limit on ordinary API calls while allowing up to 1.5 MiB on submitLocalBrowserCommandResult', async () => {
    const client = new AlongExtensionClient('http://127.0.0.1:3000', VALID_TOKEN, async () =>
      okJson({ command_id: CMD_ID, status: 'completed', pending_approval_id: null }),
    );
    await expect(
      client.createLocalBrowserLease({
        url: 'https://shop.example.com/',
        tab_title: 'x'.repeat(140_000),
      }),
    ).rejects.toThrow(/128 KiB/u);

    const bigPng = `iVBORw0KGgo${'A'.repeat(400_001)}`; // ~300 KiB decoded, ~400 KiB JSON (> 128 KiB, < 1.5 MiB)
    const ack = await client.submitLocalBrowserCommandResult(LEASE_ID, CMD_ID, {
      status: 'completed',
      result: {
        kind: 'snapshot',
        url: 'https://shop.example.com/',
        title: 'Big Snapshot',
        elements: [],
        text: 'ok',
        screenshot_captured: true,
        screenshot: bigPng,
        screenshot_media_type: 'image/png',
      },
    });
    expect(ack.command_id).toBe(CMD_ID);
  });
});
