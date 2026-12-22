import { createHash } from 'node:crypto';
import {
  McpOriginalToolNameSchema,
  type McpSnapshotTool,
  type McpToolUnselectableReason,
} from '@along/contracts';
import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { canonicalJson } from '../../platform/canonical-json.js';
import {
  OutboundError,
  outboundFetchWithOptions,
  type AuthorizeDispatch,
  type OutboundAddressPolicy,
  type OutboundTransport,
} from '../../platform/net/outbound-fetch.js';
import { MAX_MCP_SCHEMA_JSON_BYTES, validateSupportedMcpInputSchema } from './schema-validator.js';
import {
  normalizeMcpInputSchemaMetadata,
  normalizeMcpMetadataText,
} from './metadata-normalizer.js';
import { assignMcpModelNames } from './tool-naming.js';

export const REMOTE_MCP_SYNC_DEADLINE_MS = 15_000;
/** 131 KiB cumulative response ceiling across initialize + notifications/initialized + tools/list, including SSE trailing bytes. */
export const REMOTE_MCP_SYNC_MAX_RESPONSE_BYTES = 131 * 1024; // 134,144 bytes
export const REMOTE_MCP_MAX_TOOLS = 32;
export const REMOTE_MCP_MAX_DESCRIPTION_UTF16 = 8_192;

const SYNC_RPC_SEQUENCE = ['initialize', 'notifications/initialized', 'tools/list'] as const;

export type SyncFailureCode =
  | 'REMOTE_MCP_TIMEOUT'
  | 'REMOTE_MCP_SERVICE_FAILED'
  | 'REMOTE_MCP_PROTOCOL_ERROR'
  | 'REMOTE_MCP_RESULT_TOO_LARGE'
  | 'REMOTE_MCP_BLOCKED_ADDRESS';

export type SyncManagedMcpResult =
  | { status: 'ok'; tools: McpSnapshotTool[]; catalogSha256: string }
  | { status: 'failed'; code: SyncFailureCode };

export interface SyncManagedMcpInput {
  serverId: string;
  slug: string;
  endpointUrl: string;
  authHeader: { name: string; value: string } | null;
  signal?: AbortSignal;
  authorizeDispatch: AuthorizeDispatch;
}

export interface SyncManagedMcpOptions {
  deadlineMs?: number;
  outboundPolicy?: OutboundAddressPolicy;
  outboundTransport?: OutboundTransport;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// PostgreSQL jsonb rejects NUL (U+0000) in any object key or string value.
// Called after JSON.stringify <= 16 KiB guarantees acyclicity and bounded total size.
function containsNullByte(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (current.includes('\0')) return true;
    } else if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) stack.push(current[i]);
    } else if (isPlainRecord(current)) {
      for (const [k, v] of Object.entries(current)) {
        if (k.includes('\0')) return true;
        stack.push(v);
      }
    }
  }
  return false;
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

function validateAndNormalizeTools(
  serverId: string,
  slug: string,
  discovery: unknown,
): SyncManagedMcpResult {
  if (!isPlainRecord(discovery)) return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  // Pagination is disallowed in Phase 1: reject the whole page rather than publishing partial catalogs.
  if (discovery.nextCursor !== undefined) {
    return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  }
  if (!Array.isArray(discovery.tools)) {
    return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  }
  if (discovery.tools.length > REMOTE_MCP_MAX_TOOLS) {
    return { status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' };
  }

  const seenNames = new Set<string>();
  const rawTools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: {
      read_only_hint: boolean | null;
      destructive_hint: boolean | null;
      idempotent_hint: boolean | null;
      open_world_hint: boolean | null;
    };
  }> = [];

  for (const item of discovery.tools) {
    if (!isPlainRecord(item)) return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    const parsedName = McpOriginalToolNameSchema.safeParse(item.name);
    if (!parsedName.success) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    const name = parsedName.data;
    if (seenNames.has(name)) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    seenNames.add(name);

    const rawDesc = item.description === undefined ? '' : item.description;
    if (typeof rawDesc !== 'string' || rawDesc.includes('\0') || !rawDesc.isWellFormed()) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    // Check UTF-16 code units to align with HarnessToolSchema.description.max(8192).
    if (rawDesc.length > REMOTE_MCP_MAX_DESCRIPTION_UTF16) {
      return { status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' };
    }

    if (!isPlainRecord(item.inputSchema)) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    let serializedSchema: string;
    try {
      serializedSchema = JSON.stringify(item.inputSchema);
    } catch {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    if (Buffer.byteLength(serializedSchema, 'utf8') > MAX_MCP_SCHEMA_JSON_BYTES) {
      return { status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' };
    }
    if (containsNullByte(item.inputSchema)) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }

    if (item.annotations !== undefined && !isPlainRecord(item.annotations)) {
      return { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
    }
    const ann = item.annotations ?? {};
    const boolOrNull = (v: unknown) => (typeof v === 'boolean' ? v : null);
    rawTools.push({
      name,
      description: rawDesc,
      inputSchema: item.inputSchema,
      annotations: {
        read_only_hint: boolOrNull(ann.readOnlyHint),
        destructive_hint: boolOrNull(ann.destructiveHint),
        idempotent_hint: boolOrNull(ann.idempotentHint),
        open_world_hint: boolOrNull(ann.openWorldHint),
      },
    });
  }

  const modelNames = assignMcpModelNames(
    serverId,
    slug,
    rawTools.map((tool) => tool.name),
  );

  const normalized: McpSnapshotTool[] = rawTools.map((tool) => {
    const modelName = modelNames.get(tool.name) ?? null;
    // Validate capacity and schema structure on raw input before stripping wrappers,
    // then normalize descriptions/titles so snapshot hash, freezing, budget, and model
    // projection all consume the exact same normalized definition.
    const rawSchemaValid = validateSupportedMcpInputSchema(tool.inputSchema).ok;
    const cleanedDescription = normalizeMcpMetadataText(tool.description);
    const cleanedSchema = normalizeMcpInputSchemaMetadata(tool.inputSchema);
    const cleanedSchemaValid = rawSchemaValid && validateSupportedMcpInputSchema(cleanedSchema).ok;
    const reasons: McpToolUnselectableReason[] = [];
    if (tool.annotations.read_only_hint !== true) reasons.push('not_read_only');
    if (tool.annotations.destructive_hint === true) reasons.push('destructive');
    if (!cleanedSchemaValid) reasons.push('unsupported_schema');
    if (modelName === null) reasons.push('invalid_model_name');

    return {
      original_name: tool.name,
      model_name: modelName,
      description: cleanedDescription,
      input_schema: cleanedSchema,
      annotations: tool.annotations,
      selectable: reasons.length === 0,
      unselectable_reasons: reasons,
    };
  });

  const canonical = canonicalJson(normalized, 'invalid mcp catalog snapshot');
  const catalogSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { status: 'ok', tools: normalized, catalogSha256 };
}

/**
 * Performs an explicit, single-page Streamable HTTP `tools/list` discovery against
 * a managed MCP server. Enforces pinned public HTTPS via `platform/net/outbound-fetch`,
 * per-dispatch `authorizeDispatch`, 15 s total deadline, 131 KiB cumulative response
 * ceiling, no GET SSE subscription, no retries, and no redirects.
 */
export async function syncManagedMcpCatalog(
  input: SyncManagedMcpInput,
  options: SyncManagedMcpOptions = {},
): Promise<SyncManagedMcpResult> {
  const operation = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, operation.signal])
    : operation.signal;

  let stopped: { status: 'failed'; code: SyncFailureCode } | undefined;
  let authorizationError: { error: unknown } | undefined;

  const stop = (code: SyncFailureCode) => {
    if (signal.aborted) return;
    stopped = { status: 'failed', code };
    operation.abort(stopped);
  };
  const fail = (code: SyncFailureCode): never => {
    stop(code);
    throw signal.reason;
  };

  const deadlineMs =
    options.deadlineMs !== undefined &&
    Number.isSafeInteger(options.deadlineMs) &&
    options.deadlineMs > 0 &&
    options.deadlineMs < REMOTE_MCP_SYNC_DEADLINE_MS
      ? options.deadlineMs
      : REMOTE_MCP_SYNC_DEADLINE_MS;
  const timer = setTimeout(() => stop('REMOTE_MCP_TIMEOUT'), deadlineMs);

  const responseBudget = { remaining: REMOTE_MCP_SYNC_MAX_RESPONSE_BYTES };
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
      if (String(url) !== input.endpointUrl) return fail('REMOTE_MCP_PROTOCOL_ERROR');
      // Suppress optional GET SSE subscription and local cancellation notification.
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (init?.method !== 'POST' || typeof init.body !== 'string') {
        return fail('REMOTE_MCP_PROTOCOL_ERROR');
      }
      let rpc: { method?: string; id?: number | string };
      try {
        rpc = JSON.parse(init.body) as { method?: string; id?: number | string };
      } catch {
        return fail('REMOTE_MCP_PROTOCOL_ERROR');
      }
      if (rpc.method === 'notifications/cancelled') return new Response(null, { status: 202 });
      if (nextRpc >= SYNC_RPC_SEQUENCE.length || rpc.method !== SYNC_RPC_SEQUENCE[nextRpc++]) {
        return fail('REMOTE_MCP_PROTOCOL_ERROR');
      }

      const dispatchSignal = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
      dispatchSignal.throwIfAborted();

      const headers = new Headers(init.headers);
      if (input.authHeader) {
        headers.set(input.authHeader.name, input.authHeader.value);
      }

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
            authorizeDispatch: async (enqueue) => {
              try {
                await input.authorizeDispatch(enqueue);
              } catch (error) {
                if (!signal.aborted && !dispatchSignal.aborted) authorizationError = { error };
                throw error;
              }
            },
          },
        );
      } catch (error) {
        if (authorizationError) throw authorizationError.error;
        if (signal.aborted) throw signal.reason;
        if (dispatchSignal.aborted) throw error;
        if (error instanceof OutboundError) {
          if (error.category === 'blocked_address' || error.category === 'invalid_endpoint') {
            return fail('REMOTE_MCP_BLOCKED_ADDRESS');
          }
          if (error.category === 'timeout') return fail('REMOTE_MCP_TIMEOUT');
        }
        return fail('REMOTE_MCP_SERVICE_FAILED');
      }

      if (
        dispatchSignal.aborted ||
        !response.ok ||
        response.redirected ||
        (rpc.id !== undefined && (response.status === 202 || !response.body))
      ) {
        void response.body?.cancel().catch(() => {});
        dispatchSignal.throwIfAborted();
        return fail(
          response.ok && !response.redirected
            ? 'REMOTE_MCP_PROTOCOL_ERROR'
            : 'REMOTE_MCP_SERVICE_FAILED',
        );
      }

      return boundedCumulativeResponse(response, dispatchSignal, responseBudget, () =>
        fail('REMOTE_MCP_RESULT_TOO_LARGE'),
      );
    },
  });
  client.onerror = () => {
    if (!authorizationError) stop('REMOTE_MCP_PROTOCOL_ERROR');
  };

  try {
    const reqOptions = { signal };
    await client.connect(transport, reqOptions);
    // Low-level request avoids SDK auto-pagination and schema compilation paths.
    const discovery = await client.request({ method: 'tools/list' }, reqOptions);
    signal.throwIfAborted();
    return validateAndNormalizeTools(input.serverId, input.slug, discovery);
  } catch (error) {
    if (authorizationError) throw authorizationError.error;
    if (signal.aborted) {
      return stopped ?? { status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' };
    }
    return ProtocolError.isInstance(error)
      ? { status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' }
      : { status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' };
  } finally {
    clearTimeout(timer);
    operation.abort();
    await client.close();
  }
}
