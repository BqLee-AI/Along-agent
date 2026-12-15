import { afterAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ToolContext } from '../src/agent/tools/contracts.js';
import {
  callWorkspaceMcp,
  resolveWorkspaceMcpEntry,
} from '../src/agent/tools/workspace/mcp-workspace.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../src/features/workspaces/public.js';
import { loadTimeContext } from '../src/features/time/context.js';

describe('workspace MCP entrypoint resolution and source execution (#314)', () => {
  const roots: string[] = [];

  afterAll(async () => {
    await configureWorkspaceRegistry([]);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  it('resolves .ts in source execution and .js in compiled dist execution', () => {
    const base = tmpdir();
    const sourceEntry = resolveWorkspaceMcpEntry(
      pathToFileURL(join(base, 'apps/api/src/agent/tools/workspace/mcp-workspace.ts')).href,
    );
    const distEntry = resolveWorkspaceMcpEntry(
      pathToFileURL(join(base, 'apps/api/dist/agent/tools/workspace/mcp-workspace.js')).href,
    );
    const norm = (value: string) => value.split(sep).join('/');
    expect(norm(sourceEntry)).toEndWith('/apps/api/src/features/workspaces/mcp/mcp-server.ts');
    expect(norm(distEntry)).toEndWith('/apps/api/dist/features/workspaces/mcp/mcp-server.js');
  });

  it('executes real workspace_list and workspace_read through the source MCP server without apps/api/dist', async () => {
    const ownerId = randomUUID();
    const root = await mkdtemp(join(tmpdir(), 'along-mcp-source-entry-'));
    roots.push(root);
    await writeFile(join(root, 'hello.txt'), 'source-mode mcp ok\n', { mode: 0o600 });
    await configureWorkspaceRegistry([
      {
        workspace_id: 'source-mcp-test',
        owner_id: ownerId,
        label: 'Source MCP Test',
        root,
        readable_paths: ['hello.txt'],
        writable_paths: [],
      },
    ]);
    const grant = getWorkspaceGrant(ownerId, 'source-mcp-test');
    const ctx: ToolContext = {
      ownerId,
      conversationId: randomUUID(),
      runId: randomUUID(),
      attemptId: randomUUID(),
      requestId: randomUUID(),
      confirmedTimezone: null,
      anchorReceivedAtUtc: '2026-12-15T00:00:00Z',
      receivedAtUtc: '2026-12-15T00:00:00Z',
      foldChoice: 'none',
      timeContext: loadTimeContext('fixture-v1'),
      workspaceGrant: grant,
      allowlist: ['workspace_list', 'workspace_read'],
    };

    const listed = await callWorkspaceMcp(ctx, 'workspace_list', { path: '' });
    expect(listed).toMatchObject({
      kind: 'list',
      entries: [{ path: 'hello.txt', kind: 'file' }],
    });

    const read = await callWorkspaceMcp(ctx, 'workspace_read', { path: 'hello.txt' });
    expect(read).toMatchObject({
      kind: 'read',
      path: 'hello.txt',
      content: 'source-mode mcp ok\n',
    });
  }, 15_000);
});
