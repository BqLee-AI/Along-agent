import type { MessageHistoryItem, PageContext, PageContextMode } from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import {
  AlongExtensionClient,
  buildStandingPrefillUrl,
  ExtensionApiError,
  ExtensionUnauthorizedError,
  type FetchLike,
  type PairedUser,
  type PersonalBotOption,
  type SavedMemoryReceipt,
} from './api-client.js';
import {
  DEFAULT_INSTANCE_ORIGIN,
  normalizeInstanceOrigin,
  validatePairingToken,
  type ConfigStorage,
} from './config.js';
import type { PageCaptureResult } from './page-context.js';

export interface SidepanelState {
  status: 'unpaired' | 'connecting' | 'ready';
  instanceOrigin: string;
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
  } | null;
  notice: string | null;
  error: string | null;
  memoryReceipts: Record<string, SavedMemoryReceipt>;
}

export interface SidepanelControllerDeps {
  storage: ConfigStorage;
  capturePage: (mode: PageContextMode) => Promise<PageCaptureResult>;
  fetchImpl?: FetchLike;
  openTab?: (url: string) => Promise<void>;
  uuid?: () => string;
}

export class SidepanelController {
  private client: AlongExtensionClient | null = null;
  private abortStream: AbortController | null = null;
  private memoryKeys = new Map<string, string>();
  private listeners = new Set<(state: SidepanelState) => void>();

  state: SidepanelState = {
    status: 'unpaired',
    instanceOrigin: DEFAULT_INSTANCE_ORIGIN,
    user: null,
    bots: [],
    selectedBotId: null,
    conversationId: null,
    messages: [],
    draftText: '',
    attachedPage: null,
    streaming: null,
    notice: null,
    error: null,
    memoryReceipts: {},
  };

  constructor(private readonly deps: SidepanelControllerDeps) {}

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

  /**
   * Immediately wipes token, pending draft, attached webpage preview, cached
   * conversation view, and cancels any active stream on HTTP 401. Never replays writes.
   */
  async handleUnauthorized(
    message = '配对令牌已失效或被吊销，已清理本地待发内容与缓存，请重新配对。',
  ): Promise<void> {
    this.abortStream?.abort();
    this.abortStream = null;
    this.client = null;
    this.memoryKeys.clear();
    await this.deps.storage.clearToken().catch(() => undefined);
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
      notice: null,
      error: message,
      memoryReceipts: {},
    });
  }

  private async runWithAuthGuard<T>(work: () => Promise<T>): Promise<T | undefined> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ExtensionUnauthorizedError) {
        await this.handleUnauthorized();
        return undefined;
      }
      if (error instanceof ExtensionApiError || error instanceof Error) {
        this.emit({ error: error.message });
        return undefined;
      }
      this.emit({ error: '操作未完成，请核对当前状态后重试。' });
      return undefined;
    }
  }

  /** Restores saved pairing config ONLY; never captures or sends any webpage context. */
  async initialize(): Promise<void> {
    const saved = await this.deps.storage.load();
    if (!saved) {
      this.emit({ status: 'unpaired' });
      return;
    }
    await this.pair(saved.instanceOrigin, saved.token, false);
  }

  async pair(rawOrigin: string, rawToken: string, persist = true): Promise<boolean> {
    let instanceOrigin: string;
    let token: string;
    try {
      instanceOrigin = normalizeInstanceOrigin(rawOrigin);
      token = validatePairingToken(rawToken);
    } catch (error) {
      this.emit({
        status: 'unpaired',
        error: error instanceof Error ? error.message : '配置格式无效。',
      });
      return false;
    }
    this.emit({ status: 'connecting', instanceOrigin, error: null, notice: null });
    const client = new AlongExtensionClient(instanceOrigin, token, this.deps.fetchImpl);
    const result = await this.runWithAuthGuard(async () => {
      const user = await client.verifyConnection();
      const bots = await client.listBots();
      return { user, bots };
    });
    if (!result) {
      if (this.state.status === 'connecting') {
        this.emit({ status: 'unpaired' });
      }
      return false;
    }
    this.client = client;
    if (persist) {
      await this.deps.storage.save({ instanceOrigin, token });
    }
    this.emit({
      status: 'ready',
      instanceOrigin,
      user: result.user,
      bots: result.bots,
      selectedBotId: result.bots[0]?.id ?? null,
      conversationId: null,
      messages: [],
      error: null,
      notice: result.bots.length ? null : '当前账号暂无可用个人 Bot，请先在 Along Web 创建。',
    });
    return true;
  }

  async disconnect(): Promise<void> {
    await this.handleUnauthorized('已断开扩展配对，本地缓存已清理。');
    this.emit({ error: null, notice: '已断开配对，可随时输入新令牌重新连接。' });
  }

  selectBot(botId: string): void {
    if (this.state.selectedBotId === botId) return;
    this.emit({
      selectedBotId: botId,
      conversationId: null,
      messages: [],
      streaming: null,
      error: null,
    });
  }

  startNewConversation(): void {
    this.emit({ conversationId: null, messages: [], streaming: null, error: null, notice: null });
  }

  setDraftText(draftText: string): void {
    this.emit({ draftText });
  }

  /** Explicit user click ONLY: reads active tab page or selection and freezes preview snapshot. */
  async attachContext(mode: PageContextMode): Promise<boolean> {
    this.emit({ error: null, notice: null });
    const result = await this.deps.capturePage(mode);
    if (!result.ok) {
      this.emit({ error: result.reason });
      return false;
    }
    this.emit({
      attachedPage: result.pageContext,
      notice: result.pageContext.truncated
        ? '已附带当前内容（因超过长度或字节上限，已安全截断）。发送前可随时移除。'
        : '已附带当前内容，发送前可预览或一键移除。',
    });
    return true;
  }

  removeAttachedPage(): void {
    this.emit({ attachedPage: null, notice: null });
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
    if (this.state.streaming) return false;

    const attached = this.state.attachedPage;
    const abort = new AbortController();
    this.abortStream = abort;
    this.emit({ error: null, notice: null, streaming: { runId: null, text: '' } });

    const ok = await this.runWithAuthGuard(async () => {
      let conversationId = this.state.conversationId;
      if (!conversationId) {
        conversationId = await client.createConversation(botId, this.newId(), abort.signal);
        this.emit({ conversationId });
      }
      const idempotencyKey = this.newId();
      const onEvent = (event: ThreadEvent) => {
        if (event.type === 'thread.started') {
          this.emit({
            streaming: {
              runId: event.payload.run_id,
              text: this.state.streaming?.text ?? '',
            },
          });
        } else if (event.type === 'message.delta') {
          this.emit({
            streaming: {
              runId: event.payload.run_id,
              text: (this.state.streaming?.text ?? '') + event.payload.delta,
            },
          });
        } else if (event.type === 'thread.completed') {
          const answer =
            'goal_result' in event.payload && event.payload.goal_result
              ? event.payload.goal_result.answer
              : (this.state.streaming?.text ?? '');
          this.emit({
            streaming: {
              runId: event.payload.run_id,
              text: answer,
              goalStatus:
                'goal_result' in event.payload && event.payload.goal_result
                  ? event.payload.goal_result.status
                  : 'completed',
            },
          });
        } else if (event.type === 'thread.failed') {
          this.emit({ error: event.payload.error.message });
        } else if (event.type === 'thread.cancelled') {
          this.emit({ notice: '已请求停止本次生成。' });
        }
      };

      const { runId } = await client.sendMessageStream({
        conversationId,
        rawText: text,
        pageContext: attached,
        idempotencyKey,
        onEvent,
        signal: abort.signal,
      });
      if (runId && this.state.streaming && !this.state.streaming.runId) {
        this.emit({ streaming: { ...this.state.streaming, runId } });
      }
      // Refresh durable messages from server so Along Web & Side Panel share exact history.
      const messages = await client.listMessages(conversationId);
      this.emit({
        messages,
        draftText: '',
        attachedPage: null,
        streaming: null,
      });
      return true;
    });

    this.abortStream = null;
    if (!ok && this.state.streaming) {
      this.emit({ streaming: null });
    }
    return Boolean(ok);
  }

  async stopStreaming(): Promise<void> {
    const client = this.client;
    const conversationId = this.state.conversationId;
    const runId = this.state.streaming?.runId;
    this.abortStream?.abort();
    this.abortStream = null;
    if (client && conversationId && runId) {
      await this.runWithAuthGuard(async () => {
        await client.cancelRun({
          conversationId,
          runId,
          idempotencyKey: this.newId(),
        });
        const messages = await client.listMessages(conversationId);
        this.emit({
          messages,
          streaming: null,
          notice: '已发送停止请求（已落库的步骤不会回滚）。',
        });
      });
    } else {
      this.emit({ streaming: null, notice: '已停止当前流式接收。' });
    }
  }

  async saveToPersonalMemory(input: {
    key: string;
    title: string;
    summary: string;
    scope: string;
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
    let requestId = this.memoryKeys.get(input.key);
    if (!requestId) {
      requestId = this.newId();
      this.memoryKeys.set(input.key, requestId);
    }
    const receipt = await this.runWithAuthGuard(() =>
      client.savePersonalMemory({
        requestId: requestId!,
        category: 'project',
        title: input.title.trim().slice(0, 120) || '网页要点',
        summary: input.summary.trim().slice(0, 700),
        scope: input.scope.trim().slice(0, 160),
      }),
    );
    if (!receipt) return null;
    this.emit({
      memoryReceipts: { ...this.state.memoryReceipts, [input.key]: receipt },
      notice: `已保存到本人个人记忆（修订 v${receipt.revision}），可在 Along Web 记忆页查看、更正或停止召回。`,
      error: null,
    });
    return receipt;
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

  async openStandingPrefillFromPage(): Promise<string | null> {
    const botId = this.state.selectedBotId;
    const page = this.state.attachedPage;
    if (!botId || !page) return null;
    const url = buildStandingPrefillUrl(this.state.instanceOrigin, {
      kind: 'page',
      botId,
      title: page.title,
      url: page.url,
      output: this.state.draftText.trim() || `围绕《${page.title}》定期整理关键变化`,
    });
    await this.deps.openTab?.(url);
    return url;
  }
}
