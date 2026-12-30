import { createHash } from 'node:crypto';
import {
  McpOriginalToolNameSchema,
  type McpSnapshotTool,
  type McpToolUnselectableReason,
} from '@along/contracts';
import { canonicalJson } from '../../platform/canonical-json.js';
import type { AuthorizeDispatch } from '../../platform/net/outbound-fetch.js';
import {
  runManagedMcp,
  type ManagedMcpListFailureCode,
  type ManagedMcpOptions,
} from './managed-session.js';
import { MAX_MCP_SCHEMA_JSON_BYTES, validateSupportedMcpInputSchema } from './schema-validator.js';
import {
  normalizeMcpInputSchemaMetadata,
  normalizeMcpMetadataText,
} from './metadata-normalizer.js';
import { assignMcpModelNames } from './tool-naming.js';

export const REMOTE_MCP_MAX_TOOLS = 32;
export const REMOTE_MCP_MAX_DESCRIPTION_UTF16 = 8_192;

export type SyncManagedMcpResult =
  | { status: 'ok'; tools: McpSnapshotTool[]; catalogSha256: string }
  | { status: 'failed'; code: ManagedMcpListFailureCode };

export interface SyncManagedMcpInput {
  serverId: string;
  slug: string;
  endpointUrl: string;
  authHeader: { name: string; value: string } | null;
  signal?: AbortSignal;
  authorizeDispatch: AuthorizeDispatch;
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
export function syncManagedMcpCatalog(
  input: SyncManagedMcpInput,
  options: ManagedMcpOptions = {},
): Promise<SyncManagedMcpResult> {
  return runManagedMcp({ method: 'tools/list', input }, options, (discovery) =>
    validateAndNormalizeTools(input.serverId, input.slug, discovery),
  );
}
