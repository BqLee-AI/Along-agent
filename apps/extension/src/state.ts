import type {
  LocalBrowserApprovalMode,
  MessageHistoryItem,
  PageContext,
  PageContextMode,
} from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import {
  AlongExtensionClient,
  buildStandingPrefillUrl,
  ExtensionApiError,
  ExtensionUnauthorizedError,
  type FetchLike,
  type MemorySourceInput,
  type PairedUser,
  type PersonalBotOption,
  type SavedMemoryReceipt,
} from './api-client.js';
import {
  DEFAULT_INSTANCE_ORIGIN,
  normalizeInstanceOrigin,
  normalizeOptionalApiOrigin,
  validatePairingToken,
  type ConfigStorage,
} from './config.js';
import {
  LocalBrowserController,
  type LocalBrowserApprovalDecidedHookPayload,
  type LocalBrowserControllerDeps,
  type LocalBrowserState,
} from './local-browser-controller.js';
import { truncateCodePointsSafe, type PageCaptureResult } from './page-context.js';

export interface SidepanelState {
  status: 'unpaired' | 'connecting' | 'ready';
  /** Validated Along Web origin used for `/devices`, `/conversations`, and `/tasks` links. */
  instanceOrigin: string;
  /** Optional direct API origin (e.g. `http://127.0.0.1:3000`); null means use `instanceOrigin`. */
  apiOrigin: string | null;
  user: PairedUser | null;
  bots: PersonalBotOption[];
  selectedBotId: string | null;
  conversationId: string | null;
  messages: MessageHistoryItem[];
  draftText: string;
  attachedPage: PageContext | null;
  streaming: {
    runId: string | null;
    text: string;
    goalStatus?: string;
    stopping?: boolean;
  } | null;
  /** Non-null when a Run was admitted by the server, but subsequent message history refresh failed. */
  pendingHistoryRefresh: { conversationId: string } | null;
  notice: string | null;
  error: string | null;
  memoryReceipts: Record<string, SavedMemoryReceipt>;
  /** Monotonic counter incremented whenever any token input field must be wiped immediately. */
  tokenClearNonce: number;
  creatingBot: boolean;
  capturingPage: boolean;
  localBrowser: LocalBrowserState;
}

export interface SidepanelControllerDeps {
  storage: ConfigStorage;
  capturePage: (mode: PageContextMode) => Promise<PageCaptureResult>;
  fetchImpl?: FetchLike;
  openTab?: (url: string) => Promise<void>;
  uuid?: () => string;
  localBrowser?: LocalBrowserControllerDeps;
}

interface PendingSendIntent {
  conversationId: string | null;
  botId: string;
  rawText: string;
  pageSignature: string | null;
  idempotencyKey: string;
}

/** Deterministic 64-bit FNV-1a signature over the full snapshot so dedup keys never collide on prefixes. */
export function snapshotDigest(parts: readonly string[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const payload = parts.join('\0');
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${payload.length}`;
}

export function pageSnapshotKey(page: PageContext): string {
  return `page:${snapshotDigest([
    page.mode,
    page.title,
    page.url,
    page.content,
    String(page.truncated),
  ])}`;
}

function pageScopeLabel(page: PageContext): string {
  try {
    const parsed = new URL(page.url);
    return truncateCodePointsSafe(`网页 · ${parsed.host}`, 160).text;
  } catch {
    return truncateCodePointsSafe(`网页 · ${page.title}`, 160).text;
  }
}

function mergeMessages(
  existing: readonly MessageHistoryItem[],
  incoming: readonly MessageHistoryItem[],
): MessageHistoryItem[] {
  if (incoming.length === 0) return [...existing];
  const byId = new Map<string, MessageHistoryItem>();
  for (const item of existing) {
    // Drop synthetic local fallback rows once durable server rows arrive.
    if (!item.message_id.startsWith('local-')) {
      byId.set(item.message_id, item);
    }
  }
  for (const item of incoming) {
    byId.set(item.message_id, item);
  }
  return [...byId.values()].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    return a.message_id < b.message_id ? -1 : a.message_id > b.message_id ? 1 : 0;
  });
}

export class SidepanelController {
  private client: AlongExtensionClient | null = null;
  private authGen = 0;
  private sessionGen = 0;
  private captureSeq = 0;
  private authControllers = new Set<AbortController>();
  private sessionControllers = new Set<AbortController>();
  private activeStreamAbort: AbortController | null = null;
  private creatingConversation = false;
  private pendingCancel = false;
  private cancelSentForRunId: string | null = null;
  private lastLocalBrowserRunId: string | null = null;
  private pendingSendIntent: PendingSendIntent | null = null;
  private pendingCreateBotIntent: { name: string; role: string; idempotencyKey: string } | null =
    null;
  private memoryKeys = new Map<string, string>();
  private listeners = new Set<(state: SidepanelState) => void>();
  private readonly localBrowserController: LocalBrowserController;

  state: SidepanelState;

  constructor(private readonly deps: SidepanelControllerDeps) {
    this.localBrowserController = new LocalBrowserController({
      ...deps.localBrowser,
      uuid: deps.localBrowser?.uuid ?? deps.uuid,
      onUnauthorized: async () => {
        await this.handleUnauthorized();
      },
      onApprovalDecided: async (payload) => {
        await deps.localBrowser?.onApprovalDecided?.(payload);
        // Only resume in direct response to the user clicking「批准并继续」;
        // never auto-resume on panel refresh or reconnect.
        if (payload.decision === 'approve') {
          await this.resumeApprovedLocalBrowserRun(payload);
        }
      },
    });
    this.state = {
      status: 'unpaired',
      instanceOrigin: DEFAULT_INSTANCE_ORIGIN,
      apiOrigin: null,
      user: null,
      bots: [],
      selectedBotId: null,
      conversationId: null,
      messages: [],
      draftText: '',
      attachedPage: null,
      streaming: null,
      pendingHistoryRefresh: null,
      notice: null,
      error: null,
      memoryReceipts: {},
      tokenClearNonce: 0,
      creatingBot: false,
      capturingPage: false,
      localBrowser: this.localBrowserController.state,
    };
    this.localBrowserController.subscribe((localBrowser) => {
      if (this.state.localBrowser !== localBrowser) {
        this.emit({ localBrowser });
      }
    });
  }

  subscribe(listener: (state: SidepanelState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  private emit(patch: Partial<SidepanelState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private newId(): string {
    return this.deps.uuid ? this.deps.uuid() : crypto.randomUUID();
  }

  private abortSet(set: Set<AbortController>): void {
    for (const controller of set) {
      controller.abort();
    }
    set.clear();
  }

  private bumpSession(): number {
    this.sessionGen += 1;
    this.captureSeq += 1;
    this.activeStreamAbort?.abort();
    this.activeStreamAbort = null;
    this.creatingConversation = false;
    this.pendingCancel = false;
    this.cancelSentForRunId = null;
    this.lastLocalBrowserRunId = null;
    this.pendingSendIntent = null;
    this.abortSet(this.sessionControllers);
    return this.sessionGen;
  }

  private bumpAuth(): number {
    this.authGen += 1;
    this.pendingCreateBotIntent = null;
    this.bumpSession();
    this.abortSet(this.authControllers);
    return this.authGen;
  }

  private trackController(scope: 'auth' | 'session'): {
    controller: AbortController;
    release: () => void;
  } {
    const controller = new AbortController();
    const bucket = scope === 'auth' ? this.authControllers : this.sessionControllers;
    bucket.add(controller);
    return {
      controller,
      release: () => {
        bucket.delete(controller);
      },
    };
  }

  private isAuthCurrent(gen: number): boolean {
    return gen === this.authGen;
  }

  private isSessionCurrent(authGen: number, sessionGen: number): boolean {
    return authGen === this.authGen && sessionGen === this.sessionGen;
  }

  /**
   * Immediately wipes token input, in-memory session state, pending draft, attached webpage
   * preview, and cancels all in-flight work on HTTP 401 BEFORE clearing storage. Never replays writes.
   */
  async handleUnauthorized(
    message = '配对令牌已失效或被吊销，已清理本地待发内容与缓存，请重新配对。',
    expectedAuthGen?: number,
  ): Promise<void> {
    if (expectedAuthGen !== undefined && !this.isAuthCurrent(expectedAuthGen)) return;
    const wipedGen = this.bumpAuth();
    this.client = null;
    this.memoryKeys.clear();
    void this.localBrowserController.stopTakeover('unauthorized', {
      skipRevoke: true,
      notice: null,
    });
    // Wipe in-memory state and trigger immediate DOM token-input clearing before awaiting storage I/O.
    this.emit({
      status: 'unpaired',
      user: null,
      bots: [],
      selectedBotId: null,
      conversationId: null,
      messages: [],
      draftText: '',
      attachedPage: null,
      streaming: null,
      pendingHistoryRefresh: null,
      notice: null,
      error: message,
      memoryReceipts: {},
      tokenClearNonce: this.state.tokenClearNonce + 1,
      creatingBot: false,
      capturingPage: false,
    });
    try {
      await this.deps.storage.clearToken();
    } catch {
      if (this.isAuthCurrent(wipedGen)) {
        this.emit({
          error:
            '配对令牌已失效，本地会话视图与草稿已清空，但清理浏览器本地存储失败，请手动断开或重新配对。',
        });
      }
    }
  }

  /** Restores saved pairing config ONLY; never captures or sends any webpage context. */
  async initialize(): Promise<void> {
    const saved = await this.deps.storage.load();
    if (!saved) {
      this.emit({ status: 'unpaired' });
      return;
    }
    await this.pair(saved.instanceOrigin, saved.token, false, saved.apiOrigin ?? null);
  }

  async pair(
    rawWebOrigin: string,
    rawToken: string,
    persist = true,
    rawApiOrigin?: string | null,
  ): Promise<boolean> {
    let instanceOrigin: string;
    let apiOrigin: string | null;
    let token: string;
    try {
      instanceOrigin = normalizeInstanceOrigin(rawWebOrigin, 'Along Web 地址');
      apiOrigin = normalizeOptionalApiOrigin(rawApiOrigin);
      token = validatePairingToken(rawToken);
    } catch (error) {
      this.emit({
        status: 'unpaired',
        error: error instanceof Error ? error.message : '配置格式无效。',
      });
      return false;
    }

    const myAuthGen = this.bumpAuth();
    this.client = null;
    this.memoryKeys.clear();
    this.emit({
      status: 'connecting',
      instanceOrigin,
      apiOrigin,
      user: null,
      bots: [],
      selectedBotId: null,
      conversationId: null,
      messages: [],
      draftText: '',
      attachedPage: null,
      streaming: null,
      pendingHistoryRefresh: null,
      error: null,
      notice: null,
      memoryReceipts: {},
    });

    const effectiveApiOrigin = apiOrigin ?? instanceOrigin;
    const client = new AlongExtensionClient(effectiveApiOrigin, token, this.deps.fetchImpl);
    const { controller, release } = this.trackController('auth');
    try {
      const user = await client.verifyConnection(controller.signal);
      if (!this.isAuthCurrent(myAuthGen)) return false;
      const bots = await client.listBots(controller.signal);
      if (!this.isAuthCurrent(myAuthGen)) return false;
      if (persist) {
        await this.deps.storage.save({ instanceOrigin, apiOrigin, token });
        if (!this.isAuthCurrent(myAuthGen)) return false;
      }
      this.client = client;
      this.emit({
        status: 'ready',
        instanceOrigin,
        apiOrigin,
        user,
        bots,
        selectedBotId: bots[0]?.id ?? null,
        conversationId: null,
        messages: [],
        error: null,
        notice: null,
        tokenClearNonce: this.state.tokenClearNonce + 1,
        creatingBot: false,
        capturingPage: false,
      });
      return true;
    } catch (error) {
      if (!this.isAuthCurrent(myAuthGen)) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(
          '配对令牌无效或已被吊销，已清空输入的令牌，请在 Along「连接应用」页面重新签发。',
          myAuthGen,
        );
        return false;
      }
      if (controller.signal.aborted) return false;
      this.emit({
        status: 'unpaired',
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? error.message
            : '配对校验失败，请检查地址与网络后重试。',
      });
      return false;
    } finally {
      release();
    }
  }

  async disconnect(): Promise<void> {
    const gen = this.bumpAuth();
    await this.localBrowserController.stopTakeover('user_disconnected', { notice: null });
    this.client = null;
    this.memoryKeys.clear();
    this.emit({
      status: 'unpaired',
      user: null,
      bots: [],
      selectedBotId: null,
      conversationId: null,
      messages: [],
      draftText: '',
      attachedPage: null,
      streaming: null,
      pendingHistoryRefresh: null,
      error: null,
      notice: '已断开配对，可随时输入新令牌重新连接。',
      memoryReceipts: {},
      tokenClearNonce: this.state.tokenClearNonce + 1,
      creatingBot: false,
      capturingPage: false,
    });
    try {
      await this.deps.storage.clearToken();
    } catch {
      if (this.isAuthCurrent(gen)) {
        this.emit({
          notice: null,
          error: '已断开当前会话，但清理浏览器本地存储中的旧令牌失败，请重新尝试断开。',
        });
      }
    }
  }

  selectBot(botId: string): void {
    if (this.state.selectedBotId === botId) return;
    this.bumpSession();
    this.emit({
      selectedBotId: botId,
      conversationId: null,
      messages: [],
      streaming: null,
      capturingPage: false,
      pendingHistoryRefresh: null,
      error: null,
      notice: null,
    });
  }

  async createPersonalBot(input: { name: string; role?: string }): Promise<boolean> {
    if (
      !this.client ||
      this.state.status !== 'ready' ||
      this.state.creatingBot ||
      this.state.streaming
    ) {
      return false;
    }
    const trimmedName = input.name.trim();
    const trimmedRole = (input.role ?? '').trim();
    if (!trimmedName) {
      this.emit({ error: '请输入助手名称。', notice: null });
      return false;
    }
    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;
    const sameIntent =
      this.pendingCreateBotIntent &&
      this.pendingCreateBotIntent.name === trimmedName &&
      this.pendingCreateBotIntent.role === trimmedRole;
    const idempotencyKey = sameIntent ? this.pendingCreateBotIntent!.idempotencyKey : this.newId();
    this.pendingCreateBotIntent = { name: trimmedName, role: trimmedRole, idempotencyKey };

    const { controller, release } = this.trackController('auth');
    this.emit({ creatingBot: true, error: null, notice: null });
    try {
      const created = await this.client.createBot(
        { name: trimmedName, role: trimmedRole },
        idempotencyKey,
        controller.signal,
      );
      if (!this.isAuthCurrent(myAuthGen)) return false;
      this.pendingCreateBotIntent = null;
      const nextBots = [
        created.bot,
        ...this.state.bots.filter((item) => item.id !== created.bot.id),
      ];
      // Only switch active session if the user has not already started another session or stream.
      const canSwitch = this.isSessionCurrent(myAuthGen, mySessionGen) && !this.state.streaming;
      if (!canSwitch) {
        this.emit({ creatingBot: false, bots: nextBots });
        return true;
      }
      const nextSessionGen = this.bumpSession();
      this.emit({
        creatingBot: false,
        capturingPage: false,
        bots: nextBots,
        selectedBotId: created.bot.id,
        conversationId: created.openingConversationId,
        messages: [],
        streaming: null,
        pendingHistoryRefresh: null,
        error: null,
        notice: null,
      });
      if (created.openingConversationId && this.client) {
        const openingId = created.openingConversationId;
        const { controller: msgCtrl, release: releaseMsg } = this.trackController('session');
        void this.client
          .listMessages(openingId, msgCtrl.signal)
          .then((msgs) => {
            if (!this.isSessionCurrent(myAuthGen, nextSessionGen)) return;
            if (msgs.length > 0) {
              this.emit({ messages: mergeMessages(this.state.messages, msgs) });
            }
          })
          .catch(() => {})
          .finally(() => releaseMsg());
      }
      return true;
    } catch (error) {
      if (!this.isAuthCurrent(myAuthGen)) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return false;
      }
      if (controller.signal.aborted) return false;
      if (error instanceof ExtensionApiError && error.status >= 400 && error.status < 500) {
        this.pendingCreateBotIntent = null;
      }
      this.emit({
        creatingBot: false,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? error.message
            : '创建个人 Bot 失败，请稍后重试。',
      });
      return false;
    } finally {
      release();
      if (this.isAuthCurrent(myAuthGen) && this.state.creatingBot) {
        this.emit({ creatingBot: false });
      }
    }
  }

  startNewConversation(): void {
    this.bumpSession();
    this.emit({
      conversationId: null,
      messages: [],
      streaming: null,
      capturingPage: false,
      pendingHistoryRefresh: null,
      error: null,
      notice: null,
    });
  }

  setDraftText(draftText: string): void {
    if (this.state.draftText === draftText) return;
    this.emit({ draftText });
  }

  /** Explicit user click ONLY: reads active tab page or selection and freezes preview snapshot. */
  async attachContext(mode: PageContextMode): Promise<boolean> {
    if (this.state.streaming || this.state.creatingBot) return false;
    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;
    const myCaptureSeq = ++this.captureSeq;
    // Clear any previously attached page immediately so a slow or failing capture can never mix pages.
    this.emit({ capturingPage: true, attachedPage: null, error: null, notice: null });
    const result = await this.deps.capturePage(mode);
    if (!this.isSessionCurrent(myAuthGen, mySessionGen) || myCaptureSeq !== this.captureSeq) {
      return false;
    }
    if (!result.ok) {
      this.emit({ capturingPage: false, error: result.reason });
      return false;
    }
    this.emit({
      capturingPage: false,
      attachedPage: result.pageContext,
      notice: result.pageContext.truncated
        ? '已附带当前内容（因超过长度或字节上限，已安全截断）。发送前可预览或移除。'
        : '已附带当前内容，发送前可预览或一键移除。',
    });
    return true;
  }

  removeAttachedPage(): void {
    this.captureSeq += 1;
    this.emit({ capturingPage: false, attachedPage: null, notice: null });
  }

  setLocalBrowserApprovalMode(mode: LocalBrowserApprovalMode): void {
    this.localBrowserController.setApprovalMode(mode);
  }

  async startLocalBrowserTakeover(): Promise<boolean> {
    const client = this.client;
    if (!client || this.state.status !== 'ready') {
      this.emit({ error: '请先完成 Along 扩展配对后再开启本机标签页接管。' });
      return false;
    }
    const ok = await this.localBrowserController.startTakeover(client);
    if (ok && this.state.attachedPage) {
      // Local browser lease and static page_context are mutually exclusive on message admission.
      this.emit({ attachedPage: null });
    }
    return ok;
  }

  async stopLocalBrowserTakeover(reason = 'user_stopped'): Promise<void> {
    await this.localBrowserController.stopTakeover(reason);
  }

  async grantLocalBrowserOrigin(origin?: string): Promise<boolean> {
    return this.localBrowserController.grantOrigin(origin);
  }

  async decideLocalBrowserPendingAction(decision: 'approve' | 'deny'): Promise<boolean> {
    return this.localBrowserController.decidePendingAction(decision);
  }

  /**
   * Resumes the bound local browser Run from its approval checkpoint immediately after
   * the user explicitly approved the held action in the sidepanel.
   */
  private async resumeApprovedLocalBrowserRun(
    payload: LocalBrowserApprovalDecidedHookPayload,
  ): Promise<void> {
    const client = this.client;
    const conversationId = this.state.conversationId;
    const runId = payload.runId ?? this.lastLocalBrowserRunId;
    if (!client || this.state.status !== 'ready' || !conversationId || !runId) {
      return;
    }
    if (this.state.streaming) {
      return;
    }

    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;
    const { controller: streamAbort, release } = this.trackController('session');
    this.activeStreamAbort = streamAbort;
    this.pendingCancel = false;
    this.cancelSentForRunId = null;

    let streamedText = '';
    try {
      const runView = await client.getRunView(conversationId, runId, streamAbort.signal);
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
      const waiting = runView.waiting;
      if (
        !runView.can_resume ||
        !waiting?.checkpoint_id ||
        waiting.approval_id !== payload.approvalId
      ) {
        this.emit({
          notice: '已批准该高风险动作，当前任务暂未进入可恢复等待点，请查看会话进度。',
          error: null,
        });
        return;
      }

      this.emit({
        error: null,
        notice: null,
        pendingHistoryRefresh: null,
        streaming: { runId, text: '' },
      });

      const onEvent = (event: ThreadEvent) => {
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
        if (event.type === 'message.delta') {
          streamedText += event.payload.delta;
          this.emit({
            streaming: {
              runId,
              text: streamedText,
              stopping: this.pendingCancel,
            },
          });
        } else if (event.type === 'thread.completed') {
          const answer =
            'goal_result' in event.payload && event.payload.goal_result
              ? event.payload.goal_result.answer
              : streamedText;
          streamedText = answer;
          this.emit({
            streaming: {
              runId,
              text: answer,
              goalStatus:
                'goal_result' in event.payload && event.payload.goal_result
                  ? event.payload.goal_result.status
                  : 'completed',
              stopping: this.pendingCancel,
            },
          });
        } else if (event.type === 'thread.failed') {
          this.emit({ error: event.payload.error.message });
        } else if (event.type === 'thread.cancelled') {
          this.emit({ notice: '本次生成已取消。' });
        }
      };

      await client.resumeLocalBrowserRun({
        conversationId,
        runId,
        checkpointId: waiting.checkpoint_id,
        idempotencyKey: this.newId(),
        onEvent,
        signal: streamAbort.signal,
      });
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
      if (this.pendingCancel) return;

      try {
        const messages = await client.listMessages(conversationId, streamAbort.signal);
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
        this.emit({
          messages: mergeMessages(this.state.messages, messages),
          streaming: null,
          pendingHistoryRefresh: null,
        });
      } catch (refreshError) {
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
        if (refreshError instanceof ExtensionUnauthorizedError) {
          await this.handleUnauthorized(undefined, myAuthGen);
          return;
        }
        this.emit({
          streaming: null,
          pendingHistoryRefresh: { conversationId },
          error: '已批准并恢复任务，但刷新历史记录失败，请点击「重新读取历史」。',
        });
      }
    } catch (error) {
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return;
      }
      if (streamAbort.signal.aborted) return;
      this.emit({
        streaming: null,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `已批准该动作，但恢复执行失败：${error.message}`
            : '已批准该动作，但恢复执行失败，请稍后重试。',
      });
    } finally {
      if (this.activeStreamAbort === streamAbort) {
        this.activeStreamAbort = null;
      }
      release();
    }
  }

  private async submitServerCancel(
    client: AlongExtensionClient,
    conversationId: string,
    runId: string,
    myAuthGen: number,
    mySessionGen: number,
  ): Promise<void> {
    if (this.cancelSentForRunId === runId) return;
    this.cancelSentForRunId = runId;
    const { controller, release } = this.trackController('session');
    try {
      const receipt = await client.cancelRun({
        conversationId,
        runId,
        idempotencyKey: this.newId(),
        signal: controller.signal,
      });
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
      const notice =
        receipt.status === 'cancelled'
          ? '本次生成已取消。'
          : '取消请求已提交（已落库的步骤不会回滚）。';
      try {
        const messages = await client.listMessages(conversationId, controller.signal);
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
        this.emit({
          messages: mergeMessages(this.state.messages, messages),
          streaming: null,
          pendingHistoryRefresh: null,
          notice,
          error: null,
        });
      } catch (refreshError) {
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
        if (refreshError instanceof ExtensionUnauthorizedError) {
          await this.handleUnauthorized(undefined, myAuthGen);
          return;
        }
        this.emit({
          streaming: null,
          pendingHistoryRefresh: { conversationId },
          notice,
          error: '取消已受理，但刷新历史记录失败，请点击「重新读取历史」。',
        });
      }
    } catch (error) {
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return;
      }
      if (controller.signal.aborted) return;
      this.emit({
        streaming: null,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `取消请求失败：${error.message}`
            : '取消请求失败，请刷新历史确认任务状态。',
      });
    } finally {
      release();
    }
  }

  async sendMessage(): Promise<boolean> {
    const client = this.client;
    if (!client || this.state.status !== 'ready') {
      this.emit({ error: '请先完成 Along 扩展配对。' });
      return false;
    }
    const text = this.state.draftText.trim();
    if (!text) {
      this.emit({ error: '请输入要发送的消息内容。' });
      return false;
    }
    const botId = this.state.selectedBotId;
    if (!botId) {
      this.emit({ error: '请先选择一个个人 Bot。' });
      return false;
    }
    if (this.state.streaming || this.state.capturingPage || this.state.creatingBot) return false;

    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;
    const attached = this.state.attachedPage;
    const pageSignature = attached ? pageSnapshotKey(attached) : null;
    let conversationId = this.state.conversationId;

    // Reuse the exact same idempotency key when retrying an identical send whose admission outcome was unknown.
    const samePending =
      this.pendingSendIntent &&
      this.pendingSendIntent.conversationId === conversationId &&
      this.pendingSendIntent.botId === botId &&
      this.pendingSendIntent.rawText === text &&
      this.pendingSendIntent.pageSignature === pageSignature;
    const idempotencyKey = samePending ? this.pendingSendIntent!.idempotencyKey : this.newId();
    this.pendingSendIntent = {
      conversationId,
      botId,
      rawText: text,
      pageSignature,
      idempotencyKey,
    };

    const { controller: streamAbort, release } = this.trackController('session');
    this.activeStreamAbort = streamAbort;
    this.pendingCancel = false;
    this.cancelSentForRunId = null;

    let admitted = false;
    let observedRunId: string | null = null;
    let activeConversationId: string | null = conversationId;
    let streamedText = '';

    const markAdmitted = (runId: string) => {
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
      observedRunId = runId;
      if (!admitted) {
        admitted = true;
        // Admission is confirmed: clear draft & retry intent immediately so a later history-refresh
        // error can never trick the user into re-sending and creating a duplicate Run.
        this.pendingSendIntent = null;
        this.emit({
          draftText: '',
          attachedPage: null,
          streaming: {
            runId,
            text: this.state.streaming?.text ?? '',
            stopping: this.pendingCancel,
          },
        });
      } else if (this.state.streaming && this.state.streaming.runId !== runId) {
        this.emit({
          streaming: { ...this.state.streaming, runId, stopping: this.pendingCancel },
        });
      }
      if (this.pendingCancel && activeConversationId) {
        streamAbort.abort();
        void this.submitServerCancel(client, activeConversationId, runId, myAuthGen, mySessionGen);
      }
    };

    this.emit({
      error: null,
      notice: null,
      pendingHistoryRefresh: null,
      streaming: { runId: null, text: '' },
    });

    try {
      if (!conversationId) {
        this.creatingConversation = true;
        try {
          conversationId = await client.createConversation(botId, this.newId(), streamAbort.signal);
        } finally {
          this.creatingConversation = false;
        }
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
        activeConversationId = conversationId;
        if (this.pendingSendIntent) {
          this.pendingSendIntent.conversationId = conversationId;
        }
        if (this.pendingCancel || streamAbort.signal.aborted) {
          this.emit({
            conversationId,
            streaming: null,
            notice: '已停止发送（消息尚未提交）。',
          });
          return false;
        }
        this.emit({ conversationId });
      }
      if (this.pendingCancel || streamAbort.signal.aborted) {
        this.emit({
          streaming: null,
          notice: '已停止发送（消息尚未提交）。',
        });
        return false;
      }

      const onEvent = (event: ThreadEvent) => {
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return;
        if (event.payload.run_id) {
          markAdmitted(event.payload.run_id);
        }
        if (event.type === 'message.delta') {
          streamedText += event.payload.delta;
          this.emit({
            streaming: {
              runId: observedRunId ?? event.payload.run_id,
              text: streamedText,
              stopping: this.pendingCancel,
            },
          });
        } else if (event.type === 'thread.completed') {
          const answer =
            'goal_result' in event.payload && event.payload.goal_result
              ? event.payload.goal_result.answer
              : streamedText;
          streamedText = answer;
          this.emit({
            streaming: {
              runId: observedRunId ?? event.payload.run_id,
              text: answer,
              goalStatus:
                'goal_result' in event.payload && event.payload.goal_result
                  ? event.payload.goal_result.status
                  : 'completed',
              stopping: this.pendingCancel,
            },
          });
        } else if (event.type === 'thread.failed') {
          this.emit({ error: event.payload.error.message });
        } else if (event.type === 'thread.cancelled') {
          this.emit({ notice: '本次生成已取消。' });
        }
      };

      const activeLocalLeaseId = this.localBrowserController.activeLeaseId;
      const { runId } = await client.sendMessageStream({
        conversationId,
        rawText: text,
        pageContext: activeLocalLeaseId ? null : attached,
        ...(activeLocalLeaseId ? { localBrowserLeaseId: activeLocalLeaseId } : {}),
        idempotencyKey,
        onRunStarted: (startedRunId) => {
          if (activeLocalLeaseId) {
            this.lastLocalBrowserRunId = startedRunId;
          }
          markAdmitted(startedRunId);
        },
        onEvent,
        signal: streamAbort.signal,
      });
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
      if (runId) {
        if (activeLocalLeaseId) {
          this.lastLocalBrowserRunId = runId;
        }
        markAdmitted(runId);
      }

      // If user already triggered stop & cancel is in flight, let submitServerCancel own the final refresh.
      if (this.pendingCancel && observedRunId) {
        return true;
      }

      // Admission succeeded; refresh durable messages in its own error domain so a 503 never restores the draft.
      try {
        const messages = await client.listMessages(conversationId, streamAbort.signal);
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
        this.emit({
          messages: mergeMessages(this.state.messages, messages),
          draftText: '',
          attachedPage: null,
          streaming: null,
          pendingHistoryRefresh: null,
        });
      } catch (refreshError) {
        if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
        if (refreshError instanceof ExtensionUnauthorizedError) {
          await this.handleUnauthorized(undefined, myAuthGen);
          return false;
        }
        const preserved: MessageHistoryItem[] = [...this.state.messages];
        if (streamedText.trim()) {
          preserved.push({
            message_id: `local-${observedRunId ?? this.newId()}`,
            role: 'assistant',
            content: streamedText,
            created_at: new Date().toISOString(),
          });
        }
        this.emit({
          messages: preserved,
          draftText: '',
          attachedPage: null,
          streaming: null,
          pendingHistoryRefresh: { conversationId },
          error: '消息已提交，但刷新历史记录失败，请点击「重新读取历史」（无需重复发送）。',
        });
      }
      return true;
    } catch (error) {
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return false;
      }
      if (streamAbort.signal.aborted) {
        if (this.pendingCancel && !observedRunId && this.state.streaming) {
          this.emit({
            streaming: null,
            notice: '已停止本地接收（服务端尚未返回任务号）。',
          });
        }
        return false;
      }
      if (admitted && activeConversationId) {
        this.emit({
          streaming: null,
          pendingHistoryRefresh: { conversationId: activeConversationId },
          error:
            error instanceof ExtensionApiError || error instanceof Error
              ? `流式连接中断（任务已受理）：${error.message}。请点击「重新读取历史」。`
              : '流式连接中断（任务已受理），请点击「重新读取历史」。',
        });
        return false;
      }
      // Admission failed or outcome unknown: keep draftText + pendingSendIntent (same idempotencyKey)
      // for explicit idempotent retry; clear non-retryable 4xx validation intents.
      if (error instanceof ExtensionApiError && error.status >= 400 && error.status < 500) {
        this.pendingSendIntent = null;
      }
      this.emit({
        streaming: null,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? error.message
            : '发送失败，请检查当前状态后重试。',
      });
      return false;
    } finally {
      if (this.activeStreamAbort === streamAbort) {
        this.activeStreamAbort = null;
      }
      release();
    }
  }

  async retryRefreshHistory(): Promise<boolean> {
    const client = this.client;
    const target = this.state.pendingHistoryRefresh?.conversationId ?? this.state.conversationId;
    if (!client || !target || this.state.status !== 'ready') return false;
    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;
    const { controller, release } = this.trackController('session');
    this.emit({ error: null, notice: '正在重新读取历史记录…' });
    try {
      const messages = await client.listMessages(target, controller.signal);
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
      this.emit({
        messages: mergeMessages(this.state.messages, messages),
        pendingHistoryRefresh: null,
        notice: '已同步最新会话记录。',
        error: null,
      });
      return true;
    } catch (error) {
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return false;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return false;
      }
      if (controller.signal.aborted) return false;
      this.emit({
        notice: null,
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `刷新历史失败：${error.message}`
            : '刷新历史失败，请稍后重试。',
      });
      return false;
    } finally {
      release();
    }
  }

  async stopStreaming(): Promise<void> {
    const client = this.client;
    const conversationId = this.state.conversationId;
    const runId = this.state.streaming?.runId ?? null;
    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;

    if (!this.state.streaming) return;
    this.pendingCancel = true;

    if (this.creatingConversation) {
      // Message has not been submitted yet; abort conversation creation immediately
      // so POST /api/v1/conversations/messages is never sent.
      this.activeStreamAbort?.abort();
      this.activeStreamAbort = null;
      this.emit({
        streaming: null,
        notice: '已停止发送（消息尚未提交）。',
      });
      return;
    }

    if (client && conversationId && runId) {
      this.activeStreamAbort?.abort();
      this.activeStreamAbort = null;
      this.emit({
        streaming: { ...this.state.streaming, stopping: true },
        notice: '正在提交停止请求…',
      });
      await this.submitServerCancel(client, conversationId, runId, myAuthGen, mySessionGen);
      return;
    }

    // Run ID has not arrived yet: keep the HTTP header read alive briefly so onRunStarted(x-run-id)
    // can immediately fire a real server-side cancel POST instead of dropping 0 cancel requests.
    this.emit({
      streaming: { ...this.state.streaming, stopping: true },
      notice: '已请求停止，正在等待服务端任务号以提交取消请求…',
    });
  }

  async saveToPersonalMemory(input: {
    key: string;
    title: string;
    summary: string;
    scope: string;
    source?: MemorySourceInput;
  }): Promise<SavedMemoryReceipt | null> {
    const client = this.client;
    if (!client || this.state.status !== 'ready') {
      this.emit({ error: '请先完成扩展配对后再保存个人记忆。' });
      return null;
    }
    const existing = this.state.memoryReceipts[input.key];
    if (existing) {
      this.emit({ notice: `该要点已保存至个人记忆（修订 v${existing.revision}）。` });
      return existing;
    }
    const myAuthGen = this.authGen;
    let requestId = this.memoryKeys.get(input.key);
    if (!requestId) {
      requestId = this.newId();
      this.memoryKeys.set(input.key, requestId);
    }
    const { controller, release } = this.trackController('auth');
    try {
      const receipt = await client.savePersonalMemory(
        {
          requestId,
          category: 'project',
          title: truncateCodePointsSafe(input.title.trim(), 120).text || '网页要点',
          summary: truncateCodePointsSafe(input.summary.trim(), 700).text,
          scope: truncateCodePointsSafe(input.scope.trim(), 160).text,
          ...(input.source ? { source: input.source } : {}),
        },
        controller.signal,
      );
      if (!this.isAuthCurrent(myAuthGen)) return null;
      this.emit({
        memoryReceipts: { ...this.state.memoryReceipts, [input.key]: receipt },
        notice: `已保存到本人个人记忆（修订 v${receipt.revision}），可在 Along Web 记忆页查看、更正或停止召回。`,
        error: null,
      });
      return receipt;
    } catch (error) {
      if (!this.isAuthCurrent(myAuthGen)) return null;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return null;
      }
      if (controller.signal.aborted) return null;
      this.emit({
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? error.message
            : '保存个人记忆失败，请重试。',
      });
      return null;
    } finally {
      release();
    }
  }

  async saveAttachedPageToMemory(): Promise<SavedMemoryReceipt | null> {
    const page = this.state.attachedPage;
    if (!page) return null;
    return this.saveToPersonalMemory({
      key: pageSnapshotKey(page),
      title: page.title,
      summary: page.content,
      scope: pageScopeLabel(page),
      source: { kind: 'webpage', title: page.title, url: page.url },
    });
  }

  async openStandingPrefillFromReply(messageId: string): Promise<string | null> {
    if (!this.state.conversationId) return null;
    const url = buildStandingPrefillUrl(this.state.instanceOrigin, {
      kind: 'reply',
      conversationId: this.state.conversationId,
      messageId,
    });
    await this.deps.openTab?.(url);
    return url;
  }

  /**
   * Creates a short-lived, single-owner opaque prefill reference on the server so private
   * webpage titles, URLs, and draft goals never appear in browser address bars.
   */
  async openStandingPrefillFromPage(): Promise<string | null> {
    const client = this.client;
    const botId = this.state.selectedBotId;
    const page = this.state.attachedPage;
    if (!client || this.state.status !== 'ready' || !botId || !page) return null;
    const myAuthGen = this.authGen;
    const mySessionGen = this.sessionGen;
    const { controller, release } = this.trackController('session');
    try {
      const output =
        this.state.draftText.trim() ||
        truncateCodePointsSafe(`围绕《${page.title}》定期整理关键变化`, 2000).text;
      const created = await client.createStandingPrefill(
        {
          botId,
          title: page.title,
          url: page.url,
          output: truncateCodePointsSafe(output, 2000).text,
        },
        controller.signal,
      );
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return null;
      const url = buildStandingPrefillUrl(this.state.instanceOrigin, {
        kind: 'opaque',
        ref: created.ref,
      });
      await this.deps.openTab?.(url);
      return url;
    } catch (error) {
      if (!this.isSessionCurrent(myAuthGen, mySessionGen)) return null;
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized(undefined, myAuthGen);
        return null;
      }
      if (controller.signal.aborted) return null;
      this.emit({
        error:
          error instanceof ExtensionApiError || error instanceof Error
            ? `准备常事草稿失败：${error.message}`
            : '准备常事草稿失败，请稍后重试。',
      });
      return null;
    } finally {
      release();
    }
  }
}
