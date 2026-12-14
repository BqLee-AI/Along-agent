import {
  EnvelopeSchema,
  isAllowedPageContextUrl,
  type MessageHistoryItem,
  type PageContext,
} from '@along/contracts';
import { ThreadEventSchema, type ThreadEvent } from '@along/stream-protocol';

export const MAX_JSON_BODY_BYTES = 131_072;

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

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const utf8Encoder = new TextEncoder();

export class AlongExtensionClient {
  constructor(
    readonly instanceOrigin: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
  ) {}

  private url(path: string): string {
    return `${this.instanceOrigin}${path}`;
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
    } = {},
  ): Promise<T> {
    const method = init.method ?? 'GET';
    let serialized: string | undefined;
    if (init.body !== undefined) {
      serialized = JSON.stringify(init.body);
      if (utf8Encoder.encode(serialized).byteLength > MAX_JSON_BODY_BYTES) {
        throw new ExtensionApiError(
          413,
          'PAYLOAD_TOO_LARGE',
          '请求内容超过 128 KiB 安全上限，请精简后再发送。',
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
        `无法连接到 Along 实例（${this.instanceOrigin}），请确认地址和网络可达。`,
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

  async listBots(signal?: AbortSignal): Promise<PersonalBotOption[]> {
    const data = await this.requestJson<{
      items: Array<{
        id: string;
        read_only?: boolean;
        config: { name: string; role: string };
      }>;
    }>('/api/v1/bots?format=avatars-v1', { signal });
    return (data.items ?? [])
      .map((bot) => ({
        id: bot.id,
        name: bot.config.name,
        role: bot.config.role,
        readOnly: bot.read_only === true,
      }))
      .filter((bot) => !bot.readOnly);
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

  async listMessages(conversationId: string, signal?: AbortSignal): Promise<MessageHistoryItem[]> {
    const data = await this.requestJson<{ items: MessageHistoryItem[] }>(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      { signal },
    );
    return data.items ?? [];
  }

  async sendMessageStream(input: {
    conversationId: string;
    rawText: string;
    pageContext: PageContext | null;
    idempotencyKey: string;
    onEvent: (event: ThreadEvent) => void;
    signal?: AbortSignal;
  }): Promise<{ runId: string | null }> {
    const payload = {
      conversation_id: input.conversationId,
      execution: 'harness' as const,
      authorization_revision: 'delegation/1' as const,
      raw_text: input.rawText,
      ...(input.pageContext ? { page_context: input.pageContext } : {}),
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
    const runId = response.headers.get('x-run-id');
    if (!response.body) return { runId };
    const reader = response.body.getReader();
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
              if (event.success) input.onEvent(event.data);
            } catch {
              // Ignore malformed SSE comments/keepalives.
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { runId };
  }

  async cancelRun(input: {
    conversationId: string;
    runId: string;
    idempotencyKey: string;
  }): Promise<void> {
    await this.requestJson(
      `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/runs/${encodeURIComponent(input.runId)}/actions/cancel`,
      {
        method: 'POST',
        body: { idempotency_key: input.idempotencyKey, reason: 'extension_user_stop' },
      },
    );
  }

  async savePersonalMemory(input: {
    requestId: string;
    category: 'project' | 'person' | 'goal' | 'preference' | 'responsibility';
    title: string;
    summary: string;
    scope: string;
  }): Promise<SavedMemoryReceipt> {
    return this.requestJson<SavedMemoryReceipt>('/api/v1/memories/account', {
      method: 'POST',
      body: input,
    });
  }
}

export function buildStandingPrefillUrl(
  instanceOrigin: string,
  params:
    | { kind: 'reply'; conversationId: string; messageId: string }
    | { kind: 'page'; botId: string; title: string; url: string; output?: string },
): string {
  const query = new URLSearchParams({ tab: 'standing' });
  if (params.kind === 'reply') {
    query.set('prefillConversationId', params.conversationId);
    query.set('prefillMessageId', params.messageId);
  } else {
    query.set('prefillBotId', params.botId);
    query.set('prefillTitle', params.title.slice(0, 300));
    if (isAllowedPageContextUrl(params.url)) {
      query.set('prefillUrl', params.url);
    }
    if (params.output?.trim()) {
      query.set('prefillOutput', params.output.trim().slice(0, 2000));
    }
  }
  return `${instanceOrigin}/tasks?${query.toString()}`;
}

export function buildWebConversationUrl(instanceOrigin: string, conversationId: string): string {
  const query = new URLSearchParams({ conversation_id: conversationId });
  return `${instanceOrigin}/conversations?${query.toString()}`;
}
