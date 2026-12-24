import {
  EnvelopeSchema,
  EXTENSION_PREFILL_REF_PATTERN,
  LOCAL_BROWSER_MAX_RESULT_HTTP_BODY_BYTES,
  RunViewSchema,
  type LocalBrowserApprovalDecided,
  type LocalBrowserApprovalDecisionInput,
  type LocalBrowserCommandResultAck,
  type LocalBrowserCommandResultInput,
  type LocalBrowserGrantOriginInput,
  type LocalBrowserHeartbeatInput,
  type LocalBrowserLeaseCreateInput,
  type LocalBrowserLeaseList,
  type LocalBrowserLeaseView,
  type LocalBrowserNextCommandResponse,
  type LocalBrowserRevokeInput,
  type MessageHistoryItem,
  type PageContext,
  type RunView,
} from '@along/contracts';
import { ThreadEventSchema, type ThreadEvent } from '@along/stream-protocol';

export const MAX_JSON_BODY_BYTES = 131_072;
const MAX_BOT_PAGES = 50;
const MAX_MESSAGE_PAGES = 100;

export class ExtensionUnauthorizedError extends Error {
  constructor(message = '配对令牌已失效或被吊销，请重新配对。') {
    super(message);
    this.name = 'ExtensionUnauthorizedError';
  }
}

export class ExtensionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'ExtensionApiError';
  }
}

export interface PairedUser {
  id: string;
  displayName: string;
  confirmedTimezone: string | null;
}

export interface PersonalBotOption {
  id: string;
  name: string;
  role: string;
  readOnly: boolean;
}

export interface SavedMemoryReceipt {
  id: string;
  revision: number;
}

export type MemorySourceInput =
  | { kind: 'chat'; conversationId: string; messageId: string }
  | { kind: 'webpage'; title: string; url: string };

export interface CancelRunReceipt {
  status: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const utf8Encoder = new TextEncoder();

export class AlongExtensionClient {
  constructor(
    readonly apiOrigin: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  private url(path: string): string {
    return `${this.apiOrigin}${path}`;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      ...extra,
    };
  }

  private async requestJson<T>(
    path: string,
    init: {
      method?: 'GET' | 'POST';
      body?: unknown;
      idempotencyKey?: string;
      signal?: AbortSignal;
      maxBodyBytes?: number;
    } = {},
  ): Promise<T> {
    const method = init.method ?? 'GET';
    const maxBodyBytes = init.maxBodyBytes ?? MAX_JSON_BODY_BYTES;
    let serialized: string | undefined;
    if (init.body !== undefined) {
      serialized = JSON.stringify(init.body);
      if (utf8Encoder.encode(serialized).byteLength > maxBodyBytes) {
        const limitLabel =
          maxBodyBytes >= 1024 * 1024
            ? `${(maxBodyBytes / (1024 * 1024)).toFixed(1)} MiB`
            : `${Math.round(maxBodyBytes / 1024)} KiB`;
        throw new ExtensionApiError(
          413,
          'PAYLOAD_TOO_LARGE',
          `请求内容超过 ${limitLabel} 安全上限，请精简后再发送。`,
        );
      }
    }
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method,
        credentials: 'omit',
        cache: 'no-store',
        signal: init.signal,
        headers: this.headers({
          ...(serialized !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(init.idempotencyKey ? { 'idempotency-key': init.idempotencyKey } : {}),
        }),
        ...(serialized !== undefined ? { body: serialized } : {}),
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new ExtensionApiError(
        0,
        'NETWORK_ERROR',
        `无法连接到 Along 实例（${this.apiOrigin}），请确认地址和网络可达。`,
      );
    }
    if (response.status === 401) {
      throw new ExtensionUnauthorizedError();
    }
    const raw = await response.json().catch(() => null);
    const parsed = EnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ExtensionApiError(
        response.status,
        null,
        `目标实例返回了非预期的响应（HTTP ${response.status}）。`,
      );
    }
    if (!response.ok || parsed.data.code !== 0) {
      throw new ExtensionApiError(
        response.status,
        parsed.data.error?.code ?? null,
        parsed.data.error?.message ?? parsed.data.msg ?? `请求失败（HTTP ${response.status}）`,
      );
    }
    return parsed.data.data as T;
  }

  async verifyConnection(signal?: AbortSignal): Promise<PairedUser> {
    const data = await this.requestJson<{
      user: { id: string; display_name: string };
      confirmed_timezone: string | null;
    }>('/api/v1/me', { signal });
    return {
      id: data.user.id,
      displayName: data.user.display_name,
      confirmedTimezone: data.confirmed_timezone,
    };
  }

  /** Traverses all bot pagination cursors so accounts with > 5 personal Bots can pick any of them. */
  async listBots(signal?: AbortSignal): Promise<PersonalBotOption[]> {
    const collected = new Map<string, PersonalBotOption>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_BOT_PAGES; page++) {
      const qs = new URLSearchParams({ format: 'avatars-v1' });
      if (cursor) qs.set('cursor', cursor);
      const data = await this.requestJson<{
        items?: Array<{
          id: string;
          read_only?: boolean;
          config: { name: string; role: string };
        }>;
        next_cursor?: string | null;
      }>(`/api/v1/bots?${qs.toString()}`, { signal });
      for (const bot of data.items ?? []) {
        if (bot.read_only === true) continue;
        if (!collected.has(bot.id)) {
          collected.set(bot.id, {
            id: bot.id,
            name: bot.config.name,
            role: bot.config.role,
            readOnly: false,
          });
        }
      }
      if (!data.next_cursor || data.next_cursor === cursor) break;
      cursor = data.next_cursor;
    }
    return [...collected.values()];
  }

  /** Creates a zero-privilege personal chat Bot directly from the side panel. */
  async createBot(
    input: { name: string; role?: string; introduction?: string; instructions?: string },
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<{ bot: PersonalBotOption; openingConversationId: string | null }> {
    const data = await this.requestJson<{
      id: string;
      config: { name: string; role: string };
      opening_conversation_id?: string | null;
    }>('/api/v1/bots', {
      method: 'POST',
      idempotencyKey,
      signal,
      body: {
        name: input.name.trim(),
        introduction: (input.introduction ?? '').trim(),
        role: (input.role ?? '').trim(),
        instructions: (input.instructions ?? '').trim(),
        model_selection: null,
        tool_ids: [],
        workspace_ids: [],
      },
    });
    return {
      bot: {
        id: data.id,
        name: data.config.name,
        role: data.config.role,
        readOnly: false,
      },
      openingConversationId: data.opening_conversation_id ?? null,
    };
  }

  async createConversation(
    botId: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const data = await this.requestJson<{ conversation_id: string }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/conversations`,
      { method: 'POST', body: {}, idempotencyKey, signal },
    );
    return data.conversation_id;
  }

  /**
   * Traverses all ascending message pages until the tail so long conversations (> 20 messages)
   * never overwrite newly completed replies with the earliest page.
   */
  async listMessages(conversationId: string, signal?: AbortSignal): Promise<MessageHistoryItem[]> {
    const byId = new Map<string, MessageHistoryItem>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
      const qs = new URLSearchParams({ limit: '50' });
      if (cursor) qs.set('cursor', cursor);
      const data = await this.requestJson<{
        items?: MessageHistoryItem[];
        next_cursor?: string | null;
      }>(`/api/v1/conversations/${encodeURIComponent(conversationId)}/messages?${qs.toString()}`, {
        signal,
      });
      for (const item of data.items ?? []) {
        byId.set(item.message_id, item);
      }
      if (!data.next_cursor || data.next_cursor === cursor) break;
      cursor = data.next_cursor;
    }
    return [...byId.values()];
  }

  private async consumeThreadEventStream(
    response: Response,
    input: {
      onRunStarted?: (runId: string) => void;
      onEvent: (event: ThreadEvent) => void;
      signal?: AbortSignal;
    },
  ): Promise<{ runId: string | null }> {
    // Notify caller immediately on response headers so Stop before the first SSE event
    // can submit a real server-side cancel POST using x-run-id.
    let runId = response.headers.get('x-run-id');
    if (runId) {
      input.onRunStarted?.(runId);
    }
    if (input.signal?.aborted) {
      await response.body?.cancel().catch(() => undefined);
      return { runId };
    }
    if (!response.body) return { runId };
    const reader = response.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const jsonText = line.slice(5).trim();
            if (!jsonText) continue;
            try {
              const event = ThreadEventSchema.safeParse(JSON.parse(jsonText));
              if (event.success) {
                if (!runId && event.data.payload.run_id) {
                  runId = event.data.payload.run_id;
                  input.onRunStarted?.(runId);
                }
                input.onEvent(event.data);
              }
            } catch {
              // Ignore malformed SSE comments/keepalives.
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
    return { runId };
  }

  async sendMessageStream(input: {
    conversationId: string;
    rawText: string;
    pageContext: PageContext | null;
    localBrowserLeaseId?: string | null;
    idempotencyKey: string;
    onRunStarted?: (runId: string) => void;
    onEvent: (event: ThreadEvent) => void;
    signal?: AbortSignal;
  }): Promise<{ runId: string | null }> {
    const payload = {
      conversation_id: input.conversationId,
      execution: 'harness' as const,
      authorization_revision: 'delegation/1' as const,
      raw_text: input.rawText,
      ...(input.pageContext ? { page_context: input.pageContext } : {}),
      ...(input.localBrowserLeaseId ? { local_browser_lease_id: input.localBrowserLeaseId } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (utf8Encoder.encode(serialized).byteLength > MAX_JSON_BODY_BYTES) {
      throw new ExtensionApiError(
        413,
        'PAYLOAD_TOO_LARGE',
        '附带网页与消息总大小超过 128 KiB 安全上限，请移除或精简后再发送。',
      );
    }
    let response: Response;
    try {
      response = await this.fetchImpl(this.url('/api/v1/conversations/messages'), {
        method: 'POST',
        credentials: 'omit',
        cache: 'no-store',
        signal: input.signal,
        headers: this.headers({
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'idempotency-key': input.idempotencyKey,
        }),
        body: serialized,
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw new ExtensionApiError(0, 'NETWORK_ERROR', '发送失败，无法连接到 Along 实例。');
    }
    if (response.status === 401) {
      throw new ExtensionUnauthorizedError();
    }
    if (!response.ok) {
      const raw = await response.json().catch(() => null);
      const parsed = EnvelopeSchema.safeParse(raw);
      throw new ExtensionApiError(
        response.status,
        parsed.success ? (parsed.data.error?.code ?? null) : null,
        parsed.success
          ? (parsed.data.error?.message ?? parsed.data.msg)
          : `发送失败（HTTP ${response.status}）`,
      );
    }
    return this.consumeThreadEventStream(response, input);
  }

  async getRunView(conversationId: string, runId: string, signal?: AbortSignal): Promise<RunView> {
    const data = await this.requestJson<unknown>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/runs/${encodeURIComponent(runId)}`,
      { signal },
    );
    const parsed = RunViewSchema.safeParse(data);
    if (!parsed.success) {
      throw new ExtensionApiError(502, null, '服务端返回的任务状态格式无效。');
    }
    return parsed.data;
  }

  /**
   * Resumes a bound local browser Run from its explicit approval checkpoint after the user
   * clicks「批准并继续」in the sidepanel.
   */
  async resumeLocalBrowserRun(input: {
    conversationId: string;
    runId: string;
    checkpointId: string;
    idempotencyKey: string;
    onRunStarted?: (runId: string) => void;
    onEvent: (event: ThreadEvent) => void;
    signal?: AbortSignal;
  }): Promise<{ runId: string | null }> {
    const serialized = JSON.stringify({
      checkpoint_id: input.checkpointId,
      idempotency_key: input.idempotencyKey,
    });
    let response: Response;
    try {
      response = await this.fetchImpl(
        this.url(
          `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/runs/${encodeURIComponent(input.runId)}/actions/resume`,
        ),
        {
          method: 'POST',
          credentials: 'omit',
          cache: 'no-store',
          signal: input.signal,
          headers: this.headers({
            'content-type': 'application/json',
            accept: 'text/event-stream',
            'idempotency-key': input.idempotencyKey,
          }),
          body: serialized,
        },
      );
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw new ExtensionApiError(0, 'NETWORK_ERROR', '恢复任务失败，无法连接到 Along 实例。');
    }
    if (response.status === 401) {
      throw new ExtensionUnauthorizedError();
    }
    if (!response.ok) {
      const raw = await response.json().catch(() => null);
      const parsed = EnvelopeSchema.safeParse(raw);
      throw new ExtensionApiError(
        response.status,
        parsed.success ? (parsed.data.error?.code ?? null) : null,
        parsed.success
          ? (parsed.data.error?.message ?? parsed.data.msg)
          : `恢复任务失败（HTTP ${response.status}）`,
      );
    }
    return this.consumeThreadEventStream(response, input);
  }

  async cancelRun(input: {
    conversationId: string;
    runId: string;
    idempotencyKey: string;
    signal?: AbortSignal;
  }): Promise<CancelRunReceipt> {
    const data = await this.requestJson<{ status?: string }>(
      `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/runs/${encodeURIComponent(input.runId)}/actions/cancel`,
      {
        method: 'POST',
        body: { idempotency_key: input.idempotencyKey, reason: 'extension_user_stop' },
        signal: input.signal,
      },
    );
    return { status: data?.status ?? 'cancelled' };
  }

  async savePersonalMemory(
    input: {
      requestId: string;
      category: 'project' | 'person' | 'goal' | 'preference' | 'responsibility';
      title: string;
      summary: string;
      scope: string;
      source?: MemorySourceInput;
    },
    signal?: AbortSignal,
  ): Promise<SavedMemoryReceipt> {
    return this.requestJson<SavedMemoryReceipt>('/api/v1/memories/account', {
      method: 'POST',
      body: input,
      signal,
    });
  }

  async createStandingPrefill(
    input: {
      botId: string;
      title: string;
      url: string;
      output: string;
    },
    signal?: AbortSignal,
  ): Promise<{ ref: string; expiresAt: string }> {
    const data = await this.requestJson<{ ref: string; expiresAt: string }>(
      '/api/v1/standing-tasks/extension-prefill',
      {
        method: 'POST',
        body: input,
        signal,
      },
    );
    if (!EXTENSION_PREFILL_REF_PATTERN.test(data.ref)) {
      throw new ExtensionApiError(502, null, '服务端返回的预填引用格式无效。');
    }
    return data;
  }

  async createLocalBrowserLease(
    input: LocalBrowserLeaseCreateInput,
    signal?: AbortSignal,
  ): Promise<LocalBrowserLeaseView> {
    return this.requestJson<LocalBrowserLeaseView>('/api/v1/local-browser/leases', {
      method: 'POST',
      body: input,
      signal,
    });
  }

  async listLocalBrowserLeases(signal?: AbortSignal): Promise<LocalBrowserLeaseList> {
    return this.requestJson<LocalBrowserLeaseList>('/api/v1/local-browser/leases', { signal });
  }

  async getLocalBrowserLease(
    leaseId: string,
    signal?: AbortSignal,
  ): Promise<LocalBrowserLeaseView> {
    return this.requestJson<LocalBrowserLeaseView>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}`,
      { signal },
    );
  }

  async heartbeatLocalBrowserLease(
    leaseId: string,
    input: LocalBrowserHeartbeatInput,
    signal?: AbortSignal,
  ): Promise<LocalBrowserLeaseView> {
    return this.requestJson<LocalBrowserLeaseView>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}/heartbeat`,
      { method: 'POST', body: input, signal },
    );
  }

  async grantLocalBrowserOrigin(
    leaseId: string,
    input: LocalBrowserGrantOriginInput,
    signal?: AbortSignal,
  ): Promise<LocalBrowserLeaseView> {
    return this.requestJson<LocalBrowserLeaseView>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}/grant-origin`,
      { method: 'POST', body: input, signal },
    );
  }

  async revokeLocalBrowserLease(
    leaseId: string,
    input: LocalBrowserRevokeInput = {},
    signal?: AbortSignal,
  ): Promise<LocalBrowserLeaseView> {
    return this.requestJson<LocalBrowserLeaseView>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}/revoke`,
      { method: 'POST', body: input, signal },
    );
  }

  async pollNextLocalBrowserCommand(
    leaseId: string,
    waitMs = 20_000,
    signal?: AbortSignal,
  ): Promise<LocalBrowserNextCommandResponse> {
    const qs = new URLSearchParams({ wait_ms: String(Math.max(0, Math.trunc(waitMs))) });
    return this.requestJson<LocalBrowserNextCommandResponse>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}/next-command?${qs.toString()}`,
      { signal },
    );
  }

  /**
   * Submits a single command execution result (including an optional <= 800 KiB redacted
   * screenshot) within the server's 1.5 MiB body budget. All other endpoints stay capped at 128 KiB.
   */
  async submitLocalBrowserCommandResult(
    leaseId: string,
    commandId: string,
    input: LocalBrowserCommandResultInput,
    signal?: AbortSignal,
  ): Promise<LocalBrowserCommandResultAck> {
    return this.requestJson<LocalBrowserCommandResultAck>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}/commands/${encodeURIComponent(commandId)}/result`,
      {
        method: 'POST',
        body: input,
        signal,
        maxBodyBytes: LOCAL_BROWSER_MAX_RESULT_HTTP_BODY_BYTES,
      },
    );
  }

  async decideLocalBrowserApproval(
    leaseId: string,
    approvalId: string,
    input: LocalBrowserApprovalDecisionInput,
    signal?: AbortSignal,
  ): Promise<LocalBrowserApprovalDecided> {
    return this.requestJson<LocalBrowserApprovalDecided>(
      `/api/v1/local-browser/leases/${encodeURIComponent(leaseId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: 'POST', body: input, signal },
    );
  }
}

export function buildStandingPrefillUrl(
  webOrigin: string,
  params:
    | { kind: 'reply'; conversationId: string; messageId: string }
    | { kind: 'opaque'; ref: string },
): string {
  const query = new URLSearchParams({ tab: 'standing' });
  if (params.kind === 'reply') {
    query.set('prefillConversationId', params.conversationId);
    query.set('prefillMessageId', params.messageId);
  } else {
    query.set('prefillRef', params.ref);
  }
  return `${webOrigin}/tasks?${query.toString()}`;
}

export function buildWebConversationUrl(webOrigin: string, conversationId: string): string {
  const query = new URLSearchParams({ conversation_id: conversationId });
  return `${webOrigin}/conversations?${query.toString()}`;
}
