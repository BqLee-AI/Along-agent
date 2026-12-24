import './chrome-types.js';
import {
  isAllowedLocalBrowserUrl,
  LOCAL_BROWSER_MAX_TAB_TITLE_LENGTH,
  type LocalBrowserApprovalDecided,
  type LocalBrowserApprovalMode,
  type LocalBrowserCommandAction,
  type LocalBrowserCommandResultInput,
  type LocalBrowserLeaseView,
  type LocalBrowserPendingAction,
} from '@along/contracts';
import {
  ExtensionApiError,
  ExtensionUnauthorizedError,
  type AlongExtensionClient,
} from './api-client.js';
import type { ChromeTab } from './chrome-types.js';
import {
  createChromeCdpTransport,
  LocalBrowserCdpExecutor,
  type CdpTransport,
} from './local-browser-cdp.js';
import { sanitizeSafeText, validateLocalControlTab } from './local-browser-dom.js';

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_POLL_WAIT_MS = 20_000;
const DEFAULT_POLL_ERROR_BACKOFF_MS = 1_000;

export type LocalBrowserPhase = 'idle' | 'requesting' | 'active' | 'stopping';

export interface LocalBrowserOriginPrompt {
  origin: string;
  url: string;
  title?: string;
}

export interface LocalBrowserState {
  phase: LocalBrowserPhase;
  approvalMode: LocalBrowserApprovalMode;
  lease: LocalBrowserLeaseView | null;
  tabId: number | null;
  activityLabel: string | null;
  originPrompt: LocalBrowserOriginPrompt | null;
  pendingAction: LocalBrowserPendingAction | null;
  grantingOrigin: boolean;
  decidingApproval: boolean;
  error: string | null;
  notice: string | null;
}

export interface LocalBrowserApprovalDecidedHookPayload {
  leaseId: string;
  runId: string | null;
  approvalId: string;
  digest: string;
  decision: 'approve' | 'deny';
  result: LocalBrowserApprovalDecided;
}

export interface LocalBrowserControllerDeps {
  queryActiveTab?: () => Promise<ChromeTab | undefined>;
  requestDebuggerPermission?: () => Promise<boolean>;
  onTabRemoved?: (listener: (tabId: number) => void) => () => void;
  transport?: CdpTransport;
  heartbeatIntervalMs?: number;
  pollWaitMs?: number;
  pollErrorBackoffMs?: number;
  uuid?: () => string;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onUnauthorized?: () => Promise<void> | void;
  /** Optional hook for future P2-3 Run resume integration after explicit user approval. */
  onApprovalDecided?: (payload: LocalBrowserApprovalDecidedHookPayload) => Promise<void> | void;
}

function defaultQueryActiveTab(): Promise<ChromeTab | undefined> {
  if (!chrome?.tabs?.query) return Promise.resolve(undefined);
  return chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => tabs[0]);
}

async function defaultRequestDebuggerPermission(): Promise<boolean> {
  if (!chrome?.permissions?.request) return false;
  try {
    if (chrome.permissions.contains) {
      const already = await chrome.permissions.contains({ permissions: ['debugger'] });
      if (already) return true;
    }
    return await chrome.permissions.request({ permissions: ['debugger'] });
  } catch {
    return false;
  }
}

function defaultOnTabRemoved(listener: (tabId: number) => void): () => void {
  const api = chrome?.tabs?.onRemoved;
  if (!api) return () => undefined;
  const wrapped = (tabId: number) => listener(tabId);
  api.addListener(wrapped);
  return () => api.removeListener(wrapped);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function describeActionActivity(action: LocalBrowserCommandAction): string {
  switch (action.type) {
    case 'observe':
      return action.screenshot ? '正在观察页面并采集脱敏视图…' : '正在观察页面结构…';
    case 'navigate':
      return '正在跳转到目标页面…';
    case 'back':
      return '正在返回上一页…';
    case 'forward':
      return '正在前进到下一页…';
    case 'reload':
      return '正在刷新当前页面…';
    case 'click':
      return '正在执行点击操作…';
    case 'hover':
      return '正在悬停检查控件…';
    case 'fill':
      return '正在填写表单内容…';
    case 'select':
      return '正在选择下拉选项…';
    case 'press':
      return `正在按下 ${action.key}…`;
    case 'scroll':
      return '正在滚动页面…';
    case 'wait_for':
      return '正在等待页面状态变化…';
    case 'dialog':
      return '正在处理页面弹窗…';
    case 'extract':
      return '正在提取页面结构化信息…';
    case 'batch':
      return '正在执行连续页面操作…';
    case 'release':
      return '正在执行已批准的高风险动作…';
  }
}

function initialLocalBrowserState(): LocalBrowserState {
  return {
    phase: 'idle',
    approvalMode: 'high_impact',
    lease: null,
    tabId: null,
    activityLabel: null,
    originPrompt: null,
    pendingAction: null,
    grantingOrigin: false,
    decidingApproval: false,
    error: null,
    notice: null,
  };
}

/**
 * Manages the lifecycle of a single explicitly-authorized local Chrome/Edge tab lease:
 * - On-demand `debugger` permission request inside the user's click gesture;
 * - Dynamic registration & teardown of `debugger.onDetach` and `tabs.onRemoved`;
 * - Three-way instant kill-switch (Chrome native banner cancel / tab close / sidepanel Stop);
 * - 30s heartbeat renewal (with automatic local detach when server reports `revoked`/`expired`);
 * - Long-poll `next-command` claim -> single-tab CDP execute -> one-shot result submission.
 */
export class LocalBrowserController {
  state: LocalBrowserState = initialLocalBrowserState();

  private listeners = new Set<(state: LocalBrowserState) => void>();
  private executor: LocalBrowserCdpExecutor | null = null;
  private activeClient: AlongExtensionClient | null = null;
  private tabRemovedCleanup: (() => void) | null = null;
  private loopAbort: AbortController | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  private sessionSeq = 0;

  constructor(private readonly deps: LocalBrowserControllerDeps = {}) {}

  subscribe(listener: (state: LocalBrowserState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private emit(patch: Partial<LocalBrowserState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  setApprovalMode(mode: LocalBrowserApprovalMode): void {
    if (this.state.phase !== 'idle' || this.state.approvalMode === mode) return;
    this.emit({ approvalMode: mode });
  }

  get activeLeaseId(): string | null {
    if (this.state.phase !== 'active' || !this.state.lease) return null;
    if (this.state.lease.status !== 'open' && this.state.lease.status !== 'bound') return null;
    return this.state.lease.id;
  }

  /**
   * Starts single-tab takeover. MUST be invoked directly from the user's explicit click on
   * 「接管当前标签页」 so Chrome/Edge accepts `chrome.permissions.request({ permissions: ['debugger'] })`.
   */
  async startTakeover(client: AlongExtensionClient): Promise<boolean> {
    if (this.state.phase !== 'idle') return false;

    const queryActiveTab = this.deps.queryActiveTab ?? defaultQueryActiveTab;
    const requestDebugger = this.deps.requestDebuggerPermission ?? defaultRequestDebuggerPermission;
    const onTabRemoved = this.deps.onTabRemoved ?? defaultOnTabRemoved;
    const transport = this.deps.transport ?? createChromeCdpTransport();

    const initialTab = await queryActiveTab();
    const initialCheck = validateLocalControlTab(initialTab);
    if (!initialCheck.ok) {
      this.emit({ error: initialCheck.reason, notice: null });
      return false;
    }

    const mySeq = ++this.sessionSeq;
    this.emit({
      phase: 'requesting',
      error: null,
      notice: null,
      activityLabel: '正在请求浏览器调试授权…',
    });

    const granted = await requestDebugger();
    if (mySeq !== this.sessionSeq) return false;
    if (!granted) {
      this.emit({
        phase: 'idle',
        activityLabel: null,
        error: '你未授予浏览器调试（debugger）权限，已取消接管当前标签页。',
      });
      return false;
    }

    // Re-check active tab after permission prompt so switching tabs mid-dialog never attaches the wrong page.
    const refreshedTab = await queryActiveTab();
    if (mySeq !== this.sessionSeq) return false;
    const refreshedCheck = validateLocalControlTab(refreshedTab);
    if (!refreshedCheck.ok) {
      this.emit({
        phase: 'idle',
        activityLabel: null,
        error: refreshedCheck.reason,
      });
      return false;
    }
    if (refreshedCheck.tabId !== initialCheck.tabId) {
      this.emit({
        phase: 'idle',
        activityLabel: null,
        error:
          '授权期间活动标签页已切换，未接管新标签页；请切回目标网页后重新点击「接管当前标签页」。',
      });
      return false;
    }

    const executor = new LocalBrowserCdpExecutor({
      tabId: refreshedCheck.tabId,
      initialUrl: refreshedCheck.url,
      initialTitle: refreshedCheck.title,
      transport,
      uuid: this.deps.uuid,
      now: this.deps.now,
      sleep: this.deps.sleep,
      onUnexpectedDetach: () => {
        if (mySeq !== this.sessionSeq) return;
        void this.handleKillSwitch('debugger_detached', {
          alreadyDetached: true,
          notice: '浏览器已取消调试授权，本机标签页接管已立即停止。',
        });
      },
    });

    try {
      await executor.attach();
    } catch (error) {
      await executor.detach().catch(() => undefined);
      if (mySeq !== this.sessionSeq) return false;
      this.emit({
        phase: 'idle',
        activityLabel: null,
        error:
          error instanceof Error
            ? `附着当前标签页调试会话失败：${error.message}`
            : '附着当前标签页调试会话失败，请确认当前页允许调试后重试。',
      });
      return false;
    }

    if (mySeq !== this.sessionSeq) {
      await executor.detach().catch(() => undefined);
      return false;
    }

    this.executor = executor;
    this.activeClient = client;

    // Register `tabs.onRemoved` ONLY while a lease/attach session is live.
    this.tabRemovedCleanup = onTabRemoved((closedTabId) => {
      if (mySeq !== this.sessionSeq || closedTabId !== refreshedCheck.tabId) return;
      void this.handleKillSwitch('tab_closed', {
        alreadyDetached: true,
        notice: '被接管的标签页已关闭，接管租约已立即终止。',
      });
    });

    const loopAbort = new AbortController();
    this.loopAbort = loopAbort;

    let lease: LocalBrowserLeaseView;
    try {
      lease = await client.createLocalBrowserLease(
        {
          url: refreshedCheck.url,
          tab_title: refreshedCheck.title,
          approval_mode: this.state.approvalMode,
        },
        loopAbort.signal,
      );
    } catch (error) {
      await this.teardownRuntime();
      if (mySeq !== this.sessionSeq) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        this.emit({
          ...initialLocalBrowserState(),
          approvalMode: this.state.approvalMode,
        });
        await this.deps.onUnauthorized?.();
        return false;
      }
      this.emit({
        ...initialLocalBrowserState(),
        approvalMode: this.state.approvalMode,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `创建本机接管租约失败：${error.message}`
            : '创建本机接管租约失败，请稍后重试。',
      });
      return false;
    }

    if (mySeq !== this.sessionSeq) {
      await this.teardownRuntime();
      await client
        .revokeLocalBrowserLease(lease.id, { reason: 'user_stopped' })
        .catch(() => undefined);
      return false;
    }

    executor.setLeaseId(lease.id);
    this.emit({
      phase: 'active',
      lease,
      tabId: refreshedCheck.tabId,
      activityLabel: '已接管当前标签页，等待任务指令',
      originPrompt: null,
      pendingAction: null,
      grantingOrigin: false,
      decidingApproval: false,
      error: null,
      notice: `已开启单页接管（当前站点：${lease.initial_origin}），随时可点击「停止控制」立即中止。`,
    });

    this.startHeartbeatLoop(mySeq, client, lease.id, loopAbort.signal);
    void this.runCommandPollLoop(mySeq, client, lease.id, loopAbort.signal);
    return true;
  }

  /** User-initiated kill switch (or called on disconnect / 401 / panel unload). */
  async stopTakeover(
    reason = 'user_stopped',
    options?: { skipRevoke?: boolean; notice?: string | null },
  ): Promise<void> {
    if (this.state.phase === 'idle' && !this.executor) return;
    await this.handleKillSwitch(reason, {
      alreadyDetached: false,
      skipRevoke: options?.skipRevoke,
      notice:
        options?.notice !== undefined
          ? options.notice
          : reason === 'user_stopped'
            ? '已停止控制当前标签页并释放调试会话。'
            : null,
    });
  }

  private async handleKillSwitch(
    reason: string,
    options: {
      alreadyDetached: boolean;
      skipRevoke?: boolean;
      notice: string | null;
      error?: string | null;
    },
  ): Promise<void> {
    const leaseId = this.state.lease?.id ?? null;
    const client = this.activeClient;
    const approvalMode = this.state.approvalMode;

    // Bump session sequence and tear down timers/listeners/debugger synchronously first.
    this.sessionSeq += 1;
    this.emit({ phase: 'stopping', activityLabel: '正在停止接管…' });
    await this.teardownRuntime();

    if (leaseId && client && !options.skipRevoke) {
      await client.revokeLocalBrowserLease(leaseId, { reason }).catch(() => undefined);
    }

    this.emit({
      ...initialLocalBrowserState(),
      approvalMode,
      notice: options.notice,
      error: options.error ?? null,
    });
  }

  private async teardownRuntime(): Promise<void> {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatInFlight = false;
    this.loopAbort?.abort();
    this.loopAbort = null;
    this.tabRemovedCleanup?.();
    this.tabRemovedCleanup = null;

    const executor = this.executor;
    this.executor = null;
    this.activeClient = null;
    if (executor) {
      // Always tear down CDP listeners and attempt detach so no stale session can linger.
      await executor.detach().catch(() => undefined);
    }
  }

  private startHeartbeatLoop(
    seq: number,
    client: AlongExtensionClient,
    leaseId: string,
    signal: AbortSignal,
  ): void {
    const intervalMs = this.deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => {
      void this.sendHeartbeatOnce(seq, client, leaseId, signal);
    }, intervalMs);
  }

  async sendHeartbeatOnce(
    seq = this.sessionSeq,
    client = this.activeClient,
    leaseId = this.state.lease?.id,
    signal = this.loopAbort?.signal,
  ): Promise<void> {
    if (
      !client ||
      !leaseId ||
      !this.executor ||
      seq !== this.sessionSeq ||
      this.heartbeatInFlight ||
      signal?.aborted
    ) {
      return;
    }
    this.heartbeatInFlight = true;
    try {
      const currentLease = this.state.lease;
      let url = currentLease?.current_url ?? '';
      let tabTitle = currentLease?.tab_title ?? '';
      const loc = await this.executor.readCurrentLocation().catch(() => null);
      if (loc && isAllowedLocalBrowserUrl(loc.url)) {
        url = loc.url;
        tabTitle = sanitizeSafeText(loc.title, LOCAL_BROWSER_MAX_TAB_TITLE_LENGTH);
      }
      if (!isAllowedLocalBrowserUrl(url)) return;

      const updated = await client.heartbeatLocalBrowserLease(
        leaseId,
        { url, tab_title: tabTitle },
        signal,
      );
      if (seq !== this.sessionSeq) return;
      if (updated.status === 'revoked' || updated.status === 'expired') {
        await this.handleKillSwitch('server_ended', {
          alreadyDetached: false,
          skipRevoke: true,
          notice:
            updated.status === 'expired'
              ? '本机标签页租约已过期，已自动停止控制。'
              : '服务端已结束本机标签页租约，已自动停止控制。',
        });
        return;
      }
      this.emit({ lease: updated });
    } catch (error) {
      if (seq !== this.sessionSeq || signal?.aborted) return;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleKillSwitch('unauthorized', {
          alreadyDetached: false,
          skipRevoke: true,
          notice: null,
        });
        await this.deps.onUnauthorized?.();
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private applyResultToUiState(result: LocalBrowserCommandResultInput): void {
    if (result.status !== 'completed') {
      this.emit({
        activityLabel: '动作执行受阻，等待下一步指令',
        error: result.message ?? `本机执行失败（${result.error_code}）`,
      });
      return;
    }

    const payload = result.result;
    if (payload.kind === 'origin_changed') {
      this.emit({
        activityLabel: '检测到跨站跳转，等待你放行新站点',
        originPrompt: {
          origin: payload.origin,
          url: payload.url,
          title: payload.title,
        },
        pendingAction: null,
        error: null,
      });
      return;
    }

    if (payload.kind === 'pending_action') {
      this.emit({
        activityLabel: '命中高风险动作，等待你确认',
        pendingAction: payload.pending_action,
        originPrompt: null,
        error: null,
      });
      return;
    }

    if (payload.kind === 'batch') {
      if (payload.origin_changed) {
        this.emit({
          activityLabel: '连续操作中检测到跨站跳转，已暂停等待放行',
          originPrompt: {
            origin: payload.origin_changed.origin,
            url: payload.origin_changed.url,
          },
          pendingAction: null,
          error: null,
        });
        return;
      }
      if (payload.pending_action) {
        this.emit({
          activityLabel: '连续操作命中高风险动作，已暂停等待确认',
          pendingAction: payload.pending_action,
          originPrompt: null,
          error: null,
        });
        return;
      }
    }

    this.emit({
      activityLabel: '已就绪，等待下一步指令',
      originPrompt: null,
      pendingAction: null,
      error: null,
    });
  }

  private async runCommandPollLoop(
    seq: number,
    client: AlongExtensionClient,
    leaseId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const waitMs = this.deps.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
    const backoffMs = this.deps.pollErrorBackoffMs ?? DEFAULT_POLL_ERROR_BACKOFF_MS;
    const sleep = this.deps.sleep ?? defaultSleep;

    while (seq === this.sessionSeq && !signal.aborted) {
      try {
        const next = await client.pollNextLocalBrowserCommand(leaseId, waitMs, signal);
        if (seq !== this.sessionSeq || signal.aborted) return;

        if (next.lease.status === 'revoked' || next.lease.status === 'expired') {
          await this.handleKillSwitch('server_ended', {
            alreadyDetached: false,
            skipRevoke: true,
            notice:
              next.lease.status === 'expired'
                ? '本机标签页租约已过期，已自动停止控制。'
                : '服务端已结束本机标签页租约，已自动停止控制。',
          });
          return;
        }

        this.emit({ lease: next.lease });

        if (!next.command || !this.executor) {
          continue;
        }

        const command = next.command;
        this.emit({
          activityLabel: describeActionActivity(command.action),
          error: null,
        });

        const result = await this.executor.executeCommand(command, signal);
        if (seq !== this.sessionSeq || signal.aborted) return;

        this.applyResultToUiState(result);

        await client.submitLocalBrowserCommandResult(leaseId, command.id, result, signal);
        if (seq !== this.sessionSeq || signal.aborted) return;
      } catch (error) {
        if (seq !== this.sessionSeq || signal.aborted) return;
        if (error instanceof ExtensionUnauthorizedError) {
          await this.handleKillSwitch('unauthorized', {
            alreadyDetached: false,
            skipRevoke: true,
            notice: null,
          });
          await this.deps.onUnauthorized?.();
          return;
        }
        if (error instanceof ExtensionApiError && (error.status === 404 || error.status === 409)) {
          await this.handleKillSwitch('server_ended', {
            alreadyDetached: false,
            skipRevoke: true,
            notice: '本机标签页租约已失效，已自动停止控制。',
          });
          return;
        }
        await sleep(backoffMs, signal);
      }
    }
  }

  /** Explicitly authorizes a newly navigated origin on the active lease. */
  async grantOrigin(explicitOrigin?: string): Promise<boolean> {
    const client = this.activeClient;
    const lease = this.state.lease;
    const origin = explicitOrigin ?? this.state.originPrompt?.origin;
    if (
      !client ||
      !lease ||
      !origin ||
      this.state.phase !== 'active' ||
      this.state.grantingOrigin
    ) {
      return false;
    }
    const seq = this.sessionSeq;
    this.emit({ grantingOrigin: true, error: null });
    try {
      const updated = await client.grantLocalBrowserOrigin(
        lease.id,
        { origin },
        this.loopAbort?.signal,
      );
      if (seq !== this.sessionSeq) return false;
      this.emit({
        lease: updated,
        grantingOrigin: false,
        originPrompt: null,
        activityLabel: `已允许继续控制 ${origin}`,
        notice: `已将 ${origin} 加入本次接管的允许站点列表。`,
        error: null,
      });
      return true;
    } catch (error) {
      if (seq !== this.sessionSeq) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleKillSwitch('unauthorized', {
          alreadyDetached: false,
          skipRevoke: true,
          notice: null,
        });
        await this.deps.onUnauthorized?.();
        return false;
      }
      this.emit({
        grantingOrigin: false,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `放行站点失败：${error.message}`
            : '放行站点失败，请稍后重试。',
      });
      return false;
    }
  }

  /** Submits the user's explicit approve/deny decision with exact `approval_id` and `digest`. */
  async decidePendingAction(decision: 'approve' | 'deny'): Promise<boolean> {
    const client = this.activeClient;
    const lease = this.state.lease;
    const pending = this.state.pendingAction;
    if (
      !client ||
      !lease ||
      !pending ||
      this.state.phase !== 'active' ||
      this.state.decidingApproval
    ) {
      return false;
    }
    const seq = this.sessionSeq;
    this.emit({ decidingApproval: true, error: null });
    try {
      const result = await client.decideLocalBrowserApproval(
        lease.id,
        pending.approval_id,
        { digest: pending.digest, decision },
        this.loopAbort?.signal,
      );
      if (seq !== this.sessionSeq) return false;
      if (decision === 'deny') {
        this.executor?.clearPendingAction();
      }
      this.emit({
        decidingApproval: false,
        pendingAction: null,
        activityLabel:
          decision === 'approve' ? '已提交批准，等待可信执行恢复…' : '已拒绝该高风险动作',
        notice:
          decision === 'approve'
            ? '已批准该高风险动作，等待服务端确认并继续执行。'
            : '已拒绝该高风险动作，页面未触发点击或提交。',
        error: null,
      });
      await this.deps.onApprovalDecided?.({
        leaseId: lease.id,
        runId: lease.run_id,
        approvalId: pending.approval_id,
        digest: pending.digest,
        decision,
        result,
      });
      return true;
    } catch (error) {
      if (seq !== this.sessionSeq) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleKillSwitch('unauthorized', {
          alreadyDetached: false,
          skipRevoke: true,
          notice: null,
        });
        await this.deps.onUnauthorized?.();
        return false;
      }
      this.emit({
        decidingApproval: false,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `提交审批决议失败：${error.message}`
            : '提交审批决议失败，请稍后重试。',
      });
      return false;
    }
  }
}
