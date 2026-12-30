import { ProtocolError } from '@modelcontextprotocol/client';
import {
  OutboundError,
  outboundFetchWithOptions,
  type AuthorizeDispatch,
  type OutboundAddressPolicy,
  type OutboundTransport,
} from '../../platform/net/outbound-fetch.js';
import { boundedCumulativeResponse } from './bounded-response.js';
import { assertMcpResponse, createMcpTransport } from './mcp-transport.js';

const MANAGED_MCP_DEADLINE_MS = 15_000;
/** Cumulative wire ceiling across the handshake and tool request, including SSE trailing bytes. */
export const MANAGED_MCP_MAX_RESPONSE_BYTES = 131 * 1024;

export interface ManagedMcpOptions {
  deadlineMs?: number;
  outboundPolicy?: OutboundAddressPolicy;
  outboundTransport?: OutboundTransport;
}

type Target = {
  endpointUrl: string;
  authHeader: { name: string; value: string } | null;
  signal?: AbortSignal;
};
type List = { method: 'tools/list'; input: Target & { authorizeDispatch: AuthorizeDispatch } };
type Call = {
  method: 'tools/call';
  input: Target & {
    originalName: string;
    args: Record<string, unknown>;
    authorizeDispatch: (enqueue: () => void) => Promise<boolean>;
  };
};

export type ManagedMcpFailureCode =
  | 'REMOTE_MCP_TIMEOUT'
  | 'REMOTE_MCP_SERVICE_FAILED'
  | 'REMOTE_MCP_PROTOCOL_ERROR'
  | 'REMOTE_MCP_RESULT_TOO_LARGE';
export type ManagedMcpListFailureCode = ManagedMcpFailureCode | 'REMOTE_MCP_BLOCKED_ADDRESS';

type ListFailure = { status: 'failed'; code: ManagedMcpListFailureCode };
type CallFailure = { status: 'failed'; code: ManagedMcpFailureCode } | { status: 'denied' };
type Failure = ListFailure | CallFailure;

export function runManagedMcp<T>(
  request: List,
  options: ManagedMcpOptions,
  project: (raw: unknown) => T,
): Promise<T | ListFailure>;
export function runManagedMcp<T>(
  request: Call,
  options: ManagedMcpOptions,
  project: (raw: unknown) => T,
): Promise<T | CallFailure>;
export async function runManagedMcp<T>(
  request: List | Call,
  options: ManagedMcpOptions,
  project: (raw: unknown) => T,
): Promise<T | Failure> {
  const { input, method } = request;
  const denied = { status: 'denied' } as const;
  const service = { status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' } as const;
  if (method === 'tools/call' && input.signal?.aborted) return denied;

  const operation = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, operation.signal])
    : operation.signal;
  let stopped: Failure | undefined;
  let authorizationError: { error: unknown } | undefined;
  const stop = (reason: Failure) => {
    if (signal.aborted) return;
    stopped = reason;
    operation.abort(reason);
  };
  const fail = (code: ManagedMcpListFailureCode): never => {
    stop({ status: 'failed', code });
    throw signal.reason;
  };

  const limit = options.deadlineMs;
  const deadlineMs =
    limit !== undefined &&
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    limit < MANAGED_MCP_DEADLINE_MS
      ? limit
      : MANAGED_MCP_DEADLINE_MS;
  const timer = setTimeout(
    () => stop({ status: 'failed', code: 'REMOTE_MCP_TIMEOUT' }),
    deadlineMs,
  );
  const budget = { remaining: MANAGED_MCP_MAX_RESPONSE_BYTES };

  const { client, transport } = createMcpTransport(
    input.endpointUrl,
    'along-managed-mcp',
    [method],
    signal,
    fail,
    async (init, id) => {
      const dispatchSignal = init.signal;
      const headers = new Headers(init.headers);
      if (input.authHeader) headers.set(input.authHeader.name, input.authHeader.value);
      init.headers = headers;

      let response: Response;
      try {
        response = await outboundFetchWithOptions(input.endpointUrl, init, {
          ...(options.outboundPolicy ? { policy: options.outboundPolicy } : {}),
          ...(options.outboundTransport ? { transport: options.outboundTransport } : {}),
          authorizeDispatch: async (enqueue) => {
            let allowed: boolean | void;
            try {
              allowed = await input.authorizeDispatch(enqueue);
            } catch (error) {
              if (!signal.aborted && !dispatchSignal.aborted) authorizationError = { error };
              throw error;
            }
            if (method === 'tools/call' && !allowed) {
              stop(denied);
              throw signal.reason;
            }
          },
        });
      } catch (error) {
        if (authorizationError) throw authorizationError.error;
        if (signal.aborted) throw signal.reason;
        if (dispatchSignal.aborted) throw error;
        if (error instanceof OutboundError) {
          if (error.category === 'timeout') return fail('REMOTE_MCP_TIMEOUT');
          if (
            method === 'tools/list' &&
            (error.category === 'blocked_address' || error.category === 'invalid_endpoint')
          ) {
            return fail('REMOTE_MCP_BLOCKED_ADDRESS');
          }
        }
        return fail('REMOTE_MCP_SERVICE_FAILED');
      }

      assertMcpResponse(response, dispatchSignal, id, fail);
      return boundedCumulativeResponse(response, dispatchSignal, budget, () =>
        fail('REMOTE_MCP_RESULT_TOO_LARGE'),
      );
    },
  );
  client.onerror = () => {
    if (!authorizationError) stop({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
  };

  try {
    const reqOptions = { signal };
    await client.connect(transport, reqOptions);
    // Request exactly one page or one frozen tool, without SDK pagination or schema compilation.
    const raw =
      request.method === 'tools/list'
        ? await client.request({ method: request.method }, reqOptions)
        : await client.request(
            {
              method: request.method,
              params: { name: request.input.originalName, arguments: request.input.args },
            },
            reqOptions,
          );
    signal.throwIfAborted();
    return project(raw);
  } catch (error) {
    if (authorizationError) throw authorizationError.error;
    if (signal.aborted) return stopped ?? (method === 'tools/list' ? service : denied);
    return ProtocolError.isInstance(error)
      ? service
      : { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  } finally {
    clearTimeout(timer);
    operation.abort();
    await client.close();
  }
}
