import {
  REMOTE_MCP_MAX_TEXT_BYTES,
  RemoteMcpResultPayloadSchema,
  type RemoteMcpResultPayload,
} from '../../platform/harness-contracts';
import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  OutboundError,
  outboundFetchWithOptions,
  type AuthorizeDispatch,
  type OutboundAddressPolicy,
  type OutboundTransport,
} from '../../platform/net/outbound-fetch.js';

export const REMOTE_MCP_CALL_DEADLINE_MS = 15_000;
/** 131 KiB cumulative response ceiling across initialize + notifications/initialized + tools/call, including SSE trailing bytes. */
export const REMOTE_MCP_CALL_MAX_RESPONSE_BYTES = 131 * 1024; // 134,144 bytes
const MAX_TEXT_BLOCKS = 64;

const CALL_RPC_SEQUENCE = ['initialize', 'notifications/initialized', 'tools/call'] as const;

export type CallFailureCode =
  | 'REMOTE_MCP_TIMEOUT'
  | 'REMOTE_MCP_SERVICE_FAILED'
  | 'REMOTE_MCP_PROTOCOL_ERROR'
  | 'REMOTE_MCP_RESULT_TOO_LARGE';

export type CallManagedMcpResult =
  | { status: 'ok'; result: RemoteMcpResultPayload }
  | { status: 'failed'; code: CallFailureCode }
  | { status: 'denied' };

export interface CallManagedMcpInput {
  serverId: string;
  serverSlug: string;
  catalogRevision: number;
  originalName: string;
  modelName: string;
  endpointUrl: string;
  authHeader: { name: string; value: string } | null;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  /** Re-verified under attempt/Run/Bot/server locks before every HTTP POST. Return false to deny with zero bytes sent. */
  authorizeDispatch: (enqueue: () => void) => Promise<boolean>;
}

export interface CallManagedMcpOptions {
  deadlineMs?: number;
  outboundPolicy?: OutboundAddressPolicy;
  outboundTransport?: OutboundTransport;
}

class DispatchDeniedError extends Error {
  constructor() {
    super('managed mcp dispatch denied');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Buffer each wire response within the shared operation-wide 131 KiB ceiling before
// handing bytes to the SDK so an early SSE event cannot hide oversized trailing data.
async function boundedCumulativeResponse(
  response: Response,
  signal: AbortSignal,
  budget: { remaining: number },
  onOverflow: () => never,
): Promise<Response> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > budget.remaining) {
    void response.body?.cancel().catch(() => {});
    onOverflow();
  }
  const reader = response.body?.getReader();
  if (!reader) return response;
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      budget.remaining -= next.value.byteLength;
      if (budget.remaining < 0) onOverflow();
      if (next.value.byteLength) chunks.push(next.value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (index === chunks.length) controller.close();
          else controller.enqueue(chunks[index++]!);
        },
      },
      { highWaterMark: 0 },
    ),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  );
}

function projectCallResult(
  input: Pick<
    CallManagedMcpInput,
    'serverId' | 'serverSlug' | 'catalogRevision' | 'originalName' | 'modelName'
  >,
  raw: unknown,
): CallManagedMcpResult {
  if (!isPlainRecord(raw)) return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  if (raw.isError === true) return { status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' };
  if (!Array.isArray(raw.content)) return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  if (raw.content.length > MAX_TEXT_BLOCKS) {
    return { status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' };
  }

  const blocks: Array<{ type: 'text'; text: string }> = [];
  let totalTextBytes = 0;

  for (const item of raw.content) {
    // Phase 1 strictly accepts text blocks only; images, audio, resources, and links are rejected.
    if (!isPlainRecord(item) || item.type !== 'text' || typeof item.text !== 'string') {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    if (item.text.includes('\0') || !item.text.isWellFormed()) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    totalTextBytes += Buffer.byteLength(item.text, 'utf8');
    if (totalTextBytes > REMOTE_MCP_MAX_TEXT_BYTES) {
      return { status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' };
    }
    blocks.push({ type: 'text', text: item.text });
  }

  const parsed = RemoteMcpResultPayloadSchema.safeParse({
    kind: 'remote_mcp_result',
    source: {
      server_id: input.serverId,
      server_slug: input.serverSlug,
      catalog_revision: input.catalogRevision,
      tool_name: input.originalName,
      model_name: input.modelName,
    },
    fetched_at: new Date().toISOString(),
    content: blocks,
  });
  if (!parsed.success) return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  return { status: 'ok', result: parsed.data };
}

/**
 * Executes a single authorized Streamable HTTP `tools/call` against a managed MCP
 * server. Uses low-level SDK `request` (no `tools/list`, no schema compilation, no
 * GET SSE, no retries, no redirects), enforces 15 s total deadline, 131 KiB wire
 * ceiling, per-dispatch `authorizeDispatch`, and 64 KiB text-only projection.
 */
export async function callManagedMcpTool(
  input: CallManagedMcpInput,
  options: CallManagedMcpOptions = {},
): Promise<CallManagedMcpResult> {
  if (input.signal?.aborted) return { status: 'denied' };

  const operation = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, operation.signal])
    : operation.signal;

  let stopped: Exclude<CallManagedMcpResult, { status: 'ok' }> | undefined;
  let authorizationError: { error: unknown } | undefined;

  const stop = (reason: Exclude<CallManagedMcpResult, { status: 'ok' }>) => {
    if (signal.aborted) return;
    stopped = reason;
    operation.abort(reason);
  };
  const fail = (reason: Exclude<CallManagedMcpResult, { status: 'ok' }>): never => {
    stop(reason);
    throw signal.reason;
  };

  const deadlineMs =
    options.deadlineMs !== undefined &&
    Number.isSafeInteger(options.deadlineMs) &&
    options.deadlineMs > 0 &&
    options.deadlineMs < REMOTE_MCP_CALL_DEADLINE_MS
      ? options.deadlineMs
      : REMOTE_MCP_CALL_DEADLINE_MS;
  const timer = setTimeout(
    () => stop({ status: 'failed', code: 'REMOTE_MCP_TIMEOUT' }),
    deadlineMs,
  );

  const responseBudget = { remaining: REMOTE_MCP_CALL_MAX_RESPONSE_BYTES };
  let nextRpc = 0;

  const client = new Client(
    { name: 'along-managed-mcp', version: '1.0.0' },
    {
      versionNegotiation: { mode: 'legacy' },
      enforceStrictCapabilities: true,
    },
  );

  const transport = new StreamableHTTPClientTransport(new URL(input.endpointUrl), {
    reconnectionOptions: {
      maxRetries: 0,
      maxReconnectionDelay: 0,
      initialReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
    requestInit: { redirect: 'error', credentials: 'omit' },
    async fetch(url, init) {
      if (String(url) !== input.endpointUrl) {
        return fail({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
      }
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (init?.method !== 'POST' || typeof init.body !== 'string') {
        return fail({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
      }
      let rpc: { method?: string; id?: number | string };
      try {
        rpc = JSON.parse(init.body) as { method?: string; id?: number | string };
      } catch {
        return fail({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
      }
      if (rpc.method === 'notifications/cancelled') return new Response(null, { status: 202 });
      if (nextRpc >= CALL_RPC_SEQUENCE.length || rpc.method !== CALL_RPC_SEQUENCE[nextRpc++]) {
        return fail({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
      }

      const dispatchSignal = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
      dispatchSignal.throwIfAborted();

      const headers = new Headers(init.headers);
      if (input.authHeader) {
        headers.set(input.authHeader.name, input.authHeader.value);
      }

      const authorizeDispatch: AuthorizeDispatch = async (enqueue) => {
        let allowed: boolean;
        try {
          allowed = await input.authorizeDispatch(enqueue);
        } catch (error) {
          if (!signal.aborted && !dispatchSignal.aborted) authorizationError = { error };
          throw error;
        }
        if (!allowed) {
          stop({ status: 'denied' });
          throw new DispatchDeniedError();
        }
      };

      let response: Response;
      try {
        response = await outboundFetchWithOptions(
          input.endpointUrl,
          {
            ...init,
            headers,
            redirect: 'error',
            credentials: 'omit',
            signal: dispatchSignal,
          },
          {
            ...(options.outboundPolicy ? { policy: options.outboundPolicy } : {}),
            ...(options.outboundTransport ? { transport: options.outboundTransport } : {}),
            authorizeDispatch,
          },
        );
      } catch (error) {
        if (error instanceof DispatchDeniedError) return fail({ status: 'denied' });
        if (authorizationError) throw authorizationError.error;
        if (signal.aborted) throw signal.reason;
        if (dispatchSignal.aborted) throw error;
        if (error instanceof OutboundError && error.category === 'timeout') {
          return fail({ status: 'failed', code: 'REMOTE_MCP_TIMEOUT' });
        }
        return fail({ status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' });
      }

      if (
        dispatchSignal.aborted ||
        !response.ok ||
        response.redirected ||
        (rpc.id !== undefined && (response.status === 202 || !response.body))
      ) {
        void response.body?.cancel().catch(() => {});
        dispatchSignal.throwIfAborted();
        return fail({
          status: 'failed',
          code:
            response.ok && !response.redirected
              ? 'REMOTE_MCP_PROTOCOL_ERROR'
              : 'REMOTE_MCP_SERVICE_FAILED',
        });
      }

      return boundedCumulativeResponse(response, dispatchSignal, responseBudget, () =>
        fail({ status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' }),
      );
    },
  });
  client.onerror = () => {
    if (!authorizationError) stop({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
  };

  try {
    const reqOptions = { signal };
    await client.connect(transport, reqOptions);
    // Use low-level request directly with frozen original_name and validated args;
    // never call tools/list or SDK schema compilation paths at runtime.
    const raw = await client.request(
      {
        method: 'tools/call',
        params: { name: input.originalName, arguments: input.args },
      },
      reqOptions,
    );
    signal.throwIfAborted();
    return projectCallResult(input, raw);
  } catch (error) {
    if (authorizationError) throw authorizationError.error;
    if (signal.aborted) return stopped ?? { status: 'denied' };
    return ProtocolError.isInstance(error)
      ? { status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' }
      : { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  } finally {
    clearTimeout(timer);
    operation.abort();
    await client.close();
  }
}
