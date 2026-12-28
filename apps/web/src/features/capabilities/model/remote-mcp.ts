import {
  McpServerCreateSchema,
  McpServerUpdateSchema,
  type McpServerCreateInput,
  type McpServerUpdateInput,
  type McpServerView,
} from '@along/contracts';
import { ApiReadError, readEnvelope, readWriteOptions } from '@/shared/http/client';
import { api, type ApiClient } from '@/shared/http/eden';

export async function readMcpServers(
  _cursor: string | null,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const data = await readEnvelope(await client.api.v1['mcp-servers'].get({ fetch: { signal } }));
  return { items: data.items, nextCursor: null };
}

function checkServerId(server: McpServerView, id?: string) {
  if (id && server.id !== id) throw new Error('MCP 服务回执与所选服务不匹配。');
  return server;
}

export async function readMcpServer(id: string, signal: AbortSignal, client: ApiClient = api) {
  const server = await readEnvelope(
    await client.api.v1['mcp-servers']({ id }).get({ fetch: { signal } }),
  );
  return checkServerId(server, id);
}

export async function registerMcpServer(
  input: McpServerCreateInput,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await readWriteOptions(signal, { client });
  return readEnvelope(
    await client.api.v1['mcp-servers'].post(McpServerCreateSchema.parse(input), options),
  );
}

export async function updateMcpServer(
  id: string,
  input: McpServerUpdateInput,
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const options = await readWriteOptions(signal, { client });
  const server = await readEnvelope(
    await client.api.v1['mcp-servers']({ id }).patch(McpServerUpdateSchema.parse(input), options),
  );
  return checkServerId(server, id);
}

export async function actOnMcpServer(
  server: McpServerView,
  action: 'sync' | 'enable' | 'disable' | 'delete',
  signal: AbortSignal,
  client: ApiClient = api,
) {
  const actions = client.api.v1['mcp-servers']({ id: server.id }).actions;
  const input = { expected_revision: server.revision };
  const options = await readWriteOptions(signal, { client });
  if (action === 'delete') {
    await readEnvelope(await actions.delete.post(input, options));
    return null;
  }
  if (action === 'sync') {
    const { server: updated, snapshot } = await readEnvelope(
      await actions.sync.post(input, options),
    );
    if (updated.latest_snapshot?.id !== snapshot.id) throw new Error('MCP 同步回执不一致。');
    return checkServerId(updated, server.id);
  }
  const updated = await readEnvelope(
    await (action === 'enable'
      ? actions.enable.post(input, options)
      : actions.disable.post(input, options)),
  );
  return checkServerId(updated, server.id);
}

// Only display a closed set of error messages: transport errors may contain submitted credential data.
export function mcpErrorMessage(error: unknown): string {
  if (error instanceof ApiReadError) {
    if (error.status === 409) return '服务已变更，请读取最新版本后重试。草稿未提交。';
    if (error.status === 429) return '已达到服务端配额或请求预算。';
    if (error.status === 422) return '配置或工具目录不符合服务要求，请检查输入及权限。';
    if (error.status === 403 || error.status === 401) return '需要有效的登录会话及操作权限。';
  }
  return 'MCP 请求未确认，请重新读取服务器状态。';
}

export function currentMcpSnapshot(server: McpServerView) {
  const snapshot = server.latest_snapshot;
  return server.status === 'active' &&
    snapshot?.server_id === server.id &&
    snapshot.catalog_revision === server.latest_catalog_revision &&
    snapshot.grant_revision === server.grant_revision
    ? snapshot
    : null;
}
