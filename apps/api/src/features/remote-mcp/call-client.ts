import {
  REMOTE_MCP_MAX_TEXT_BYTES,
  RemoteMcpResultPayloadSchema,
  type RemoteMcpResultPayload,
} from '../../platform/harness-contracts';
import {
  runManagedMcp,
  type ManagedMcpFailureCode,
  type ManagedMcpOptions,
} from './managed-session.js';

const MAX_TEXT_BLOCKS = 64;

export type CallManagedMcpResult =
  | { status: 'ok'; result: RemoteMcpResultPayload }
  | { status: 'failed'; code: ManagedMcpFailureCode }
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
export function callManagedMcpTool(
  input: CallManagedMcpInput,
  options: ManagedMcpOptions = {},
): Promise<CallManagedMcpResult> {
  return runManagedMcp({ method: 'tools/call', input }, options, (raw) =>
    projectCallResult(input, raw),
  );
}
