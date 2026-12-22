import type { PoolClient } from 'pg';
import {
  FrozenMcpToolSchema,
  REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT,
  type FrozenMcpTool,
  type McpServerAuthKind,
  type McpServerStatus,
  type McpSnapshotTool,
  type PersonalBotMcpBinding,
} from '@along/contracts';
import { canonicalJson } from '../../platform/canonical-json.js';
import { ApplicationError, notFound, stateConflict } from '../../platform/errors.js';
import { openMcpCredential } from './crypto.js';
import { validateSupportedMcpInputSchema } from './schema-validator.js';
import { isMcpModelToolName } from './tool-naming.js';

interface LockedServerRow {
  id: string;
  owner_id: string;
  slug: string;
  endpoint_url: string;
  auth_kind: McpServerAuthKind;
  auth_header_name: string | null;
  credential_ciphertext: string | null;
  status: McpServerStatus;
  grant_revision: number;
  latest_catalog_revision: number;
}

interface SnapshotRow {
  server_id: string;
  catalog_revision: number;
  grant_revision: number;
  tools_json: McpSnapshotTool[];
  catalog_sha256: string;
}

export interface AuthorizedMcpDispatchTarget {
  endpointUrl: string;
  authKind: McpServerAuthKind;
  authHeaderName: string | null;
  credentialCiphertext: string | null;
}

function unprocessable(message: string, reason: string): ApplicationError {
  return new ApplicationError(422, 'VALIDATION_ERROR', message, { reason });
}

function isSelectableReadOnlyTool(tool: McpSnapshotTool): boolean {
  return (
    tool.selectable === true &&
    tool.model_name !== null &&
    isMcpModelToolName(tool.model_name) &&
    tool.annotations.read_only_hint === true &&
    tool.annotations.destructive_hint !== true &&
    validateSupportedMcpInputSchema(tool.input_schema).ok
  );
}

// Compare normalized tool identity and executable semantics across catalog revisions
// so adding an unrelated tool on a newer sync preserves old bindings while changing
// a bound tool's description, schema, annotations, or model_name blocks continued use.
function comparableToolDefinition(tool: {
  original_name: string;
  model_name: string | null;
  description: string;
  input_schema: Record<string, unknown>;
  annotations?: McpSnapshotTool['annotations'];
}): string {
  return canonicalJson(
    {
      original_name: tool.original_name,
      model_name: tool.model_name,
      description: tool.description,
      input_schema: tool.input_schema,
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    },
    'invalid mcp tool definition',
  );
}

function snapshotToolMatchesLatest(
  boundTool: McpSnapshotTool,
  latestTools: readonly McpSnapshotTool[],
): boolean {
  const latestTool = latestTools.find((item) => item.original_name === boundTool.original_name);
  if (!latestTool || !isSelectableReadOnlyTool(latestTool)) return false;
  return comparableToolDefinition(boundTool) === comparableToolDefinition(latestTool);
}

function frozenToolMatchesBoundSnapshot(
  frozen: FrozenMcpTool,
  boundTool: McpSnapshotTool,
): boolean {
  if (!isSelectableReadOnlyTool(boundTool)) return false;
  return (
    comparableToolDefinition({
      original_name: frozen.original_name,
      model_name: frozen.model_name,
      description: frozen.description,
      input_schema: frozen.input_schema,
    }) ===
    comparableToolDefinition({
      original_name: boundTool.original_name,
      model_name: boundTool.model_name,
      description: boundTool.description,
      input_schema: boundTool.input_schema,
    })
  );
}

async function lockOwnedServersForShare(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  serverIds: readonly string[],
): Promise<Map<string, LockedServerRow>> {
  if (serverIds.length === 0) return new Map();
  // Lock mcp_servers in deterministic id order after any Bot lock to prevent deadlocks.
  const sorted = [...new Set(serverIds.map((id) => id.toLowerCase()))].sort();
  const { rows } = await client.query<LockedServerRow>(
    `SELECT id, owner_id, slug, endpoint_url, auth_kind, auth_header_name,
            credential_ciphertext, status, grant_revision, latest_catalog_revision
       FROM mcp_servers
      WHERE owner_id = $1 AND id = ANY($2::uuid[])
      ORDER BY id
      FOR SHARE`,
    [ownerId, sorted],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

async function readSnapshots(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  keys: ReadonlyArray<{ serverId: string; catalogRevision: number }>,
): Promise<Map<string, SnapshotRow>> {
  if (keys.length === 0) return new Map();
  const serverIds = keys.map((k) => k.serverId);
  const revisions = keys.map((k) => k.catalogRevision);
  const { rows } = await client.query<SnapshotRow>(
    `SELECT s.server_id, s.catalog_revision, s.grant_revision, s.tools_json, s.catalog_sha256
       FROM mcp_server_tool_snapshots s
       JOIN unnest($2::uuid[], $3::int[]) AS wanted(server_id, catalog_revision)
         ON s.server_id = wanted.server_id AND s.catalog_revision = wanted.catalog_revision
      WHERE s.owner_id = $1`,
    [ownerId, serverIds, revisions],
  );
  return new Map(rows.map((row) => [`${row.server_id}:${row.catalog_revision}`, row]));
}

/**
 * Validates Bot `mcp_bindings` inside the Bot write transaction (holding Bot lock first).
 * Verifies owner isolation, active server status, exact latest synced catalog revision,
 * active grant_revision, exact selectable read-only members, and cross-server uniqueness.
 */
export async function validateBotMcpBindingsInTx(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  bindings: readonly PersonalBotMcpBinding[],
): Promise<FrozenMcpTool[]> {
  if (bindings.length === 0) return [];

  const seenServers = new Set<string>();
  let totalCount = 0;
  for (const binding of bindings) {
    const id = binding.server_id.toLowerCase();
    if (seenServers.has(id)) {
      throw unprocessable('duplicate mcp server binding', 'DUPLICATE_MCP_SERVER');
    }
    seenServers.add(id);
    if (binding.allowed_tools.length === 0) {
      throw unprocessable('mcp binding must select at least one tool', 'EMPTY_MCP_BINDING');
    }
    if (new Set(binding.allowed_tools).size !== binding.allowed_tools.length) {
      throw unprocessable('duplicate mcp tool in binding', 'DUPLICATE_MCP_TOOL');
    }
    totalCount += binding.allowed_tools.length;
  }
  if (totalCount > REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT) {
    throw unprocessable(
      `Bot cannot bind more than ${REMOTE_MCP_MAX_BOUND_TOOLS_PER_BOT} MCP tools`,
      'MCP_TOOL_LIMIT_EXCEEDED',
    );
  }

  const servers = await lockOwnedServersForShare(
    client,
    ownerId,
    bindings.map((b) => b.server_id),
  );
  const snapshotKeys: Array<{ serverId: string; catalogRevision: number }> = [];

  for (const binding of bindings) {
    const server = servers.get(binding.server_id.toLowerCase());
    // Cross-owner and deleted servers are indistinguishable from nonexistent servers.
    if (!server || server.status === 'deleted') {
      throw notFound('mcp server not found');
    }
    if (server.status !== 'active') {
      throw stateConflict('mcp server is disabled', { reason: 'SERVER_DISABLED' });
    }
    if (server.latest_catalog_revision < 1) {
      throw unprocessable('mcp server has no synced tool catalog', 'CATALOG_NOT_SYNCED');
    }
    if (binding.catalog_revision !== server.latest_catalog_revision) {
      throw stateConflict('mcp catalog revision is stale', { reason: 'CATALOG_REVISION_STALE' });
    }
    snapshotKeys.push({ serverId: server.id, catalogRevision: binding.catalog_revision });
  }

  const snapshots = await readSnapshots(client, ownerId, snapshotKeys);
  const resolved: FrozenMcpTool[] = [];
  const seenModelNames = new Set<string>();

  for (const binding of bindings) {
    const server = servers.get(binding.server_id.toLowerCase())!;
    const snapshot = snapshots.get(`${server.id}:${binding.catalog_revision}`);
    if (!snapshot) {
      throw stateConflict('mcp catalog snapshot unavailable', { reason: 'CATALOG_REVISION_STALE' });
    }
    if (snapshot.grant_revision !== server.grant_revision) {
      throw stateConflict('mcp server authorization changed; re-sync required', {
        reason: 'GRANT_REVISION_STALE',
      });
    }
    const toolsByOriginal = new Map(snapshot.tools_json.map((tool) => [tool.original_name, tool]));
    for (const originalName of binding.allowed_tools) {
      const tool = toolsByOriginal.get(originalName);
      if (!tool) {
        throw unprocessable(`unknown mcp tool "${originalName}"`, 'UNKNOWN_MCP_TOOL');
      }
      if (!isSelectableReadOnlyTool(tool)) {
        throw unprocessable(
          `mcp tool "${originalName}" is not bindable as a read-only tool`,
          'UNSELECTABLE_MCP_TOOL',
        );
      }
      const modelName = tool.model_name!;
      if (seenModelNames.has(modelName)) {
        throw unprocessable(`duplicate mcp model tool name "${modelName}"`, 'DUPLICATE_MCP_TOOL');
      }
      seenModelNames.add(modelName);
      resolved.push(
        FrozenMcpToolSchema.parse({
          model_name: modelName,
          server_id: server.id,
          server_slug: server.slug,
          grant_revision: snapshot.grant_revision,
          catalog_revision: snapshot.catalog_revision,
          catalog_sha256: snapshot.catalog_sha256,
          original_name: tool.original_name,
          description: tool.description,
          classification: 'read_only',
          input_schema: tool.input_schema,
        }),
      );
    }
  }
  return resolved;
}

/**
 * Freezes currently valid bound MCP tools for a new Run during message admission
 * (caller holds Bot FOR SHARE). Excludes servers/tools that are disabled, deleted,
 * grant-rotated, or whose definition changed/disappeared in a newer sync without
 * blocking ordinary chat on unaffected tools.
 */
export async function freezeBotMcpToolsForRun(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  bindings: readonly PersonalBotMcpBinding[],
): Promise<FrozenMcpTool[]> {
  if (bindings.length === 0) return [];
  const servers = await lockOwnedServersForShare(
    client,
    ownerId,
    bindings.map((b) => b.server_id),
  );
  const snapshotKeys: Array<{ serverId: string; catalogRevision: number }> = [];
  for (const binding of bindings) {
    const server = servers.get(binding.server_id.toLowerCase());
    if (
      !server ||
      server.status !== 'active' ||
      server.latest_catalog_revision < binding.catalog_revision
    ) {
      continue;
    }
    snapshotKeys.push({ serverId: server.id, catalogRevision: binding.catalog_revision });
    if (server.latest_catalog_revision > binding.catalog_revision) {
      snapshotKeys.push({ serverId: server.id, catalogRevision: server.latest_catalog_revision });
    }
  }
  const snapshots = await readSnapshots(client, ownerId, snapshotKeys);
  const frozen: FrozenMcpTool[] = [];
  const seenModelNames = new Set<string>();

  for (const binding of bindings) {
    const server = servers.get(binding.server_id.toLowerCase());
    if (!server || server.status !== 'active') continue;
    const boundSnapshot = snapshots.get(`${server.id}:${binding.catalog_revision}`);
    if (!boundSnapshot || boundSnapshot.grant_revision !== server.grant_revision) continue;

    let latestSnapshot: SnapshotRow | undefined;
    if (server.latest_catalog_revision > binding.catalog_revision) {
      latestSnapshot = snapshots.get(`${server.id}:${server.latest_catalog_revision}`);
      if (!latestSnapshot || latestSnapshot.grant_revision !== server.grant_revision) continue;
    }

    const toolsByOriginal = new Map(
      boundSnapshot.tools_json.map((tool) => [tool.original_name, tool]),
    );
    for (const originalName of binding.allowed_tools) {
      const tool = toolsByOriginal.get(originalName);
      if (!tool || !isSelectableReadOnlyTool(tool)) continue;
      if (latestSnapshot && !snapshotToolMatchesLatest(tool, latestSnapshot.tools_json)) continue;
      const modelName = tool.model_name!;
      if (seenModelNames.has(modelName)) continue;
      seenModelNames.add(modelName);
      frozen.push(
        FrozenMcpToolSchema.parse({
          model_name: modelName,
          server_id: server.id,
          server_slug: server.slug,
          grant_revision: boundSnapshot.grant_revision,
          catalog_revision: boundSnapshot.catalog_revision,
          catalog_sha256: boundSnapshot.catalog_sha256,
          original_name: tool.original_name,
          description: tool.description,
          classification: 'read_only',
          input_schema: tool.input_schema,
        }),
      );
    }
  }
  return frozen;
}

/**
 * Checks which frozen MCP tools in a Run remain currently authorized under live
 * server status, grant_revision, bound snapshot digest, and latest-snapshot drift.
 * Caller must already hold the Run and Bot FOR SHARE locks.
 */
export async function resolveLiveAuthorizedMcpModelNames(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  mcpTools: readonly FrozenMcpTool[],
): Promise<Set<string>> {
  if (mcpTools.length === 0) return new Set();
  const servers = await lockOwnedServersForShare(
    client,
    ownerId,
    mcpTools.map((tool) => tool.server_id),
  );
  const snapshotKeys: Array<{ serverId: string; catalogRevision: number }> = [];
  const seenKeys = new Set<string>();
  const addKey = (serverId: string, catalogRevision: number) => {
    const key = `${serverId}:${catalogRevision}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    snapshotKeys.push({ serverId, catalogRevision });
  };

  for (const tool of mcpTools) {
    const server = servers.get(tool.server_id.toLowerCase());
    if (!server || server.status !== 'active' || server.grant_revision !== tool.grant_revision) {
      continue;
    }
    addKey(server.id, tool.catalog_revision);
    if (server.latest_catalog_revision > tool.catalog_revision) {
      addKey(server.id, server.latest_catalog_revision);
    }
  }

  const snapshots = await readSnapshots(client, ownerId, snapshotKeys);
  const authorized = new Set<string>();

  for (const tool of mcpTools) {
    const server = servers.get(tool.server_id.toLowerCase());
    if (
      !server ||
      server.status !== 'active' ||
      server.slug !== tool.server_slug ||
      server.grant_revision !== tool.grant_revision
    ) {
      continue;
    }
    const bound = snapshots.get(`${server.id}:${tool.catalog_revision}`);
    if (
      !bound ||
      bound.grant_revision !== tool.grant_revision ||
      bound.catalog_sha256 !== tool.catalog_sha256
    ) {
      continue;
    }
    const boundTool = bound.tools_json.find((item) => item.original_name === tool.original_name);
    if (!boundTool || !frozenToolMatchesBoundSnapshot(tool, boundTool)) {
      continue;
    }
    if (server.latest_catalog_revision > tool.catalog_revision) {
      const latest = snapshots.get(`${server.id}:${server.latest_catalog_revision}`);
      if (
        !latest ||
        latest.grant_revision !== server.grant_revision ||
        !snapshotToolMatchesLatest(boundTool, latest.tools_json)
      ) {
        continue;
      }
    }
    authorized.add(tool.model_name);
  }
  return authorized;
}

/**
 * Revalidates a single frozen MCP tool against live server state and returns
 * its dispatch connection target (or `null` if revoked/changed).
 * Caller must hold Run and Bot FOR SHARE locks before calling.
 */
export async function readAuthorizedMcpDispatchTarget(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  frozenTool: FrozenMcpTool,
): Promise<AuthorizedMcpDispatchTarget | null> {
  const servers = await lockOwnedServersForShare(client, ownerId, [frozenTool.server_id]);
  const server = servers.get(frozenTool.server_id.toLowerCase());
  if (
    !server ||
    server.status !== 'active' ||
    server.slug !== frozenTool.server_slug ||
    server.grant_revision !== frozenTool.grant_revision
  ) {
    return null;
  }
  const keys = [{ serverId: server.id, catalogRevision: frozenTool.catalog_revision }];
  if (server.latest_catalog_revision > frozenTool.catalog_revision) {
    keys.push({ serverId: server.id, catalogRevision: server.latest_catalog_revision });
  }
  const snapshots = await readSnapshots(client, ownerId, keys);
  const bound = snapshots.get(`${server.id}:${frozenTool.catalog_revision}`);
  if (
    !bound ||
    bound.grant_revision !== frozenTool.grant_revision ||
    bound.catalog_sha256 !== frozenTool.catalog_sha256
  ) {
    return null;
  }
  const boundTool = bound.tools_json.find(
    (item) => item.original_name === frozenTool.original_name,
  );
  if (!boundTool || !frozenToolMatchesBoundSnapshot(frozenTool, boundTool)) {
    return null;
  }
  if (server.latest_catalog_revision > frozenTool.catalog_revision) {
    const latest = snapshots.get(`${server.id}:${server.latest_catalog_revision}`);
    if (
      !latest ||
      latest.grant_revision !== server.grant_revision ||
      !snapshotToolMatchesLatest(boundTool, latest.tools_json)
    ) {
      return null;
    }
  }
  return {
    endpointUrl: server.endpoint_url,
    authKind: server.auth_kind,
    authHeaderName: server.auth_header_name,
    credentialCiphertext: server.credential_ciphertext,
  };
}

export async function isFrozenMcpToolAuthorizedInTx(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  frozenTool: FrozenMcpTool,
): Promise<boolean> {
  return (await readAuthorizedMcpDispatchTarget(client, ownerId, frozenTool)) !== null;
}

/**
 * Decrypts the bound server credential outside any DB transaction.
 * Fails closed (`ok: false`) if encryption material is unavailable or AAD binding fails.
 */
export function resolveMcpAuthHeader(
  ownerId: string,
  serverId: string,
  target: AuthorizedMcpDispatchTarget,
): { ok: true; authHeader: { name: string; value: string } | null } | { ok: false } {
  if (target.authKind === 'none') {
    return { ok: true, authHeader: null };
  }
  if (!target.credentialCiphertext || !target.authHeaderName) {
    return { ok: false };
  }
  try {
    const secret = openMcpCredential(
      {
        ownerId,
        serverId,
        endpointUrl: target.endpointUrl,
        authKind: target.authKind,
        authHeaderName: target.authHeaderName,
      },
      target.credentialCiphertext,
    );
    return {
      ok: true,
      authHeader:
        target.authKind === 'bearer'
          ? { name: 'authorization', value: `Bearer ${secret}` }
          : { name: target.authHeaderName, value: secret },
    };
  } catch {
    return { ok: false };
  }
}
