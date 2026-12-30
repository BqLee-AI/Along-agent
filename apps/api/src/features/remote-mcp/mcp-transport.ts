import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const requestConstraints = { redirect: 'error', credentials: 'omit' } as const;

type WireFailure = 'REMOTE_MCP_PROTOCOL_ERROR' | 'REMOTE_MCP_SERVICE_FAILED';
type RpcId = number | string | undefined;

export function createMcpTransport(
  endpoint: string,
  clientName: string,
  tools: readonly ('tools/list' | 'tools/call')[],
  signal: AbortSignal,
  fail: (code: WireFailure) => never,
  dispatch: (init: RequestInit & { signal: AbortSignal }, id: RpcId) => Promise<Response>,
) {
  const sequence = ['initialize', 'notifications/initialized', ...tools];
  let nextRpc = 0;
  const client = new Client(
    { name: clientName, version: '1.0.0' },
    { versionNegotiation: { mode: 'legacy' }, enforceStrictCapabilities: true },
  );
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    reconnectionOptions: {
      maxRetries: 0,
      maxReconnectionDelay: 0,
      initialReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
    requestInit: requestConstraints,
    async fetch(url, init) {
      if (String(url) !== endpoint) return fail('REMOTE_MCP_PROTOCOL_ERROR');
      // Neither optional GET SSE nor SDK cancellation notifications leave the process.
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (init?.method !== 'POST' || typeof init.body !== 'string') {
        return fail('REMOTE_MCP_PROTOCOL_ERROR');
      }
      let rpc: { method?: string; id?: number | string };
      try {
        rpc = JSON.parse(init.body) as typeof rpc;
      } catch {
        return fail('REMOTE_MCP_PROTOCOL_ERROR');
      }
      if (rpc.method === 'notifications/cancelled') return new Response(null, { status: 202 });
      if (nextRpc >= sequence.length || rpc.method !== sequence[nextRpc++]) {
        return fail('REMOTE_MCP_PROTOCOL_ERROR');
      }
      const dispatchSignal = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
      dispatchSignal.throwIfAborted();
      return dispatch({ ...init, ...requestConstraints, signal: dispatchSignal }, rpc.id);
    },
  });
  return { client, transport };
}

export function assertMcpResponse(
  response: Response,
  signal: AbortSignal,
  id: RpcId,
  fail: (code: WireFailure) => never,
): void {
  if (
    signal.aborted ||
    !response.ok ||
    response.redirected ||
    (id !== undefined && (response.status === 202 || !response.body))
  ) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    fail(
      response.ok && !response.redirected
        ? 'REMOTE_MCP_PROTOCOL_ERROR'
        : 'REMOTE_MCP_SERVICE_FAILED',
    );
  }
}
