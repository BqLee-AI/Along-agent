import { describe, expect, test } from 'bun:test';
import * as http from 'node:http';
import { once } from 'node:events';
import { callManagedMcpTool } from '../src/features/remote-mcp/call-client.js';
import { MANAGED_MCP_MAX_RESPONSE_BYTES } from '../src/features/remote-mcp/managed-session.js';
import { syncManagedMcpCatalog } from '../src/features/remote-mcp/sync-client.js';
import type { OutboundAddressPolicy } from '../src/platform/net/outbound-fetch.js';

type RpcBody = { jsonrpc: '2.0'; id?: number | string; method: string; params?: unknown };

async function startMcpServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rpc: RpcBody | null,
  ) => void | Promise<void>,
) {
  const seenMethods: string[] = [];
  const seenHeaders: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    seenHeaders.push({ ...req.headers });
    if (req.method !== 'POST') {
      seenMethods.push(`HTTP:${req.method}`);
      void handler(req, res, null);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const rpc = text ? (JSON.parse(text) as RpcBody) : null;
      if (rpc?.method) seenMethods.push(rpc.method);
      void handler(req, res, rpc);
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing server address');
  const origin = `http://127.0.0.1:${addr.port}`;
  const policy: OutboundAddressPolicy = {
    allowHttpOrigin: (url) => url.origin === origin,
    allowNonPublicAddress: (url, address) => url.origin === origin && address === '127.0.0.1',
  };
  return {
    url: `${origin}/mcp`,
    origin,
    policy,
    seenMethods,
    seenHeaders,
    close: async () => {
      // Initiate server.close() before closeAllConnections() so Bun on Linux does not report ERR_SERVER_NOT_RUNNING.
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
            ? reject(error)
            : resolve(),
        ),
      );
      server.closeAllConnections();
      await closed;
    },
  };
}

function sendJsonRpc(res: http.ServerResponse, id: number | string | undefined, result: unknown) {
  res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
}

function makeTool(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    description: `Tool ${name}`,
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: { q: { type: 'string', maxLength: 100 } },
      required: ['q'],
      additionalProperties: false,
    },
    ...overrides,
  };
}

describe('managed MCP tool calls over Streamable HTTP', () => {
  test.each([
    ['timeout', null, 'REMOTE_MCP_TIMEOUT'],
    [
      'oversized wire response',
      { content: [{ type: 'text', text: 'w'.repeat(140 * 1024) }] },
      'REMOTE_MCP_RESULT_TOO_LARGE',
    ],
    [
      'oversized text projection',
      { content: [{ type: 'text', text: 't'.repeat(70 * 1024) }] },
      'REMOTE_MCP_RESULT_TOO_LARGE',
    ],
    ['tool error', { isError: true, content: [] }, 'REMOTE_MCP_SERVICE_FAILED'],
    [
      'non-text content',
      { content: [{ type: 'resource', resource: { uri: 'file:///fixture', text: 'no' } }] },
      'REMOTE_MCP_PROTOCOL_ERROR',
    ],
  ] as const)('reports %s without a result', async (_label, result, code) => {
    const srv = await startMcpServer((_req, res, rpc) => {
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else if (rpc?.method === 'notifications/initialized') {
        res.writeHead(202).end();
      } else if (rpc?.method === 'tools/call' && result !== null) {
        sendJsonRpc(res, rpc.id, result);
      }
      // For the deadline case, leave the real tools/call response open.
    });
    try {
      expect(
        await callManagedMcpTool(
          {
            serverId: '11111111-1111-4111-8111-111111111111',
            serverSlug: 'wiki-mcp',
            catalogRevision: 1,
            originalName: 'lookup',
            modelName: 'mcp__wiki-mcp__lookup',
            endpointUrl: srv.url,
            authHeader: null,
            args: {},
            authorizeDispatch: async (enqueue) => {
              enqueue();
              return true;
            },
          },
          { outboundPolicy: srv.policy, deadlineMs: result === null ? 500 : 2_000 },
        ),
      ).toEqual({ status: 'failed', code });
      expect(srv.seenMethods).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    } finally {
      await srv.close();
    }
  });
});

describe('remote-mcp Streamable HTTP sync client', () => {
  test('discovers tools over real local HTTP server, injects auth header, and classifies selectability', async () => {
    const srv = await startMcpServer((_req, res, rpc) => {
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else if (rpc?.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (rpc?.method === 'tools/list') {
        sendJsonRpc(res, rpc.id, {
          tools: [
            makeTool('search_docs'),
            makeTool('delete_item', {
              annotations: { readOnlyHint: true, destructiveHint: true },
            }),
            makeTool('write_item', { annotations: {} }),
            makeTool('regex_tool', {
              inputSchema: {
                type: 'object',
                properties: { q: { type: 'string', pattern: '.*' } },
              },
            }),
          ],
        });
      } else {
        res.writeHead(405);
        res.end();
      }
    });

    try {
      const result = await syncManagedMcpCatalog(
        {
          serverId: '11111111-1111-4111-8111-111111111111',
          slug: 'wiki-mcp',
          endpointUrl: srv.url,
          authHeader: { name: 'x-api-key', value: 'secret-token-value' },
          authorizeDispatch: async (enqueue) => {
            enqueue();
          },
        },
        { outboundPolicy: srv.policy },
      );

      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('expected ok');
      expect(srv.seenMethods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
      expect(srv.seenHeaders.every((h) => h['x-api-key'] === 'secret-token-value')).toBe(true);
      expect(result.tools).toHaveLength(4);
      expect(result.tools[0]).toMatchObject({
        original_name: 'search_docs',
        model_name: 'mcp__wiki-mcp__search_docs',
        selectable: true,
        unselectable_reasons: [],
      });
      expect(result.tools[1]).toMatchObject({
        original_name: 'delete_item',
        selectable: false,
        unselectable_reasons: ['destructive'],
      });
      expect(result.tools[2]).toMatchObject({
        original_name: 'write_item',
        selectable: false,
        unselectable_reasons: ['not_read_only'],
      });
      expect(result.tools[3]).toMatchObject({
        original_name: 'regex_tool',
        selectable: false,
        unselectable_reasons: ['unsupported_schema'],
      });
      expect(result.catalogSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await srv.close();
    }
  });

  test('enforces exact 32/33 tool count, 8192/8193 UTF-16 description, 16 KiB schema, no pagination, no duplicates', async () => {
    let listPayload: unknown = { tools: [] };
    const srv = await startMcpServer((_req, res, rpc) => {
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else if (rpc?.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (rpc?.method === 'tools/list') {
        sendJsonRpc(res, rpc.id, listPayload);
      }
    });

    const runSync = () =>
      syncManagedMcpCatalog(
        {
          serverId: '22222222-2222-4222-8222-222222222222',
          slug: 'bounds',
          endpointUrl: srv.url,
          authHeader: null,
          authorizeDispatch: async (enqueue) => {
            enqueue();
          },
        },
        { outboundPolicy: srv.policy },
      );

    try {
      // Exactly 32 tools succeeds.
      listPayload = { tools: Array.from({ length: 32 }, (_, i) => makeTool(`tool_${i}`)) };
      expect((await runSync()).status).toBe('ok');

      // 33 tools fails whole page.
      listPayload = { tools: Array.from({ length: 33 }, (_, i) => makeTool(`tool_${i}`)) };
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' });

      // Description exactly 8192 UTF-16 code units succeeds; 8193 fails whole page.
      listPayload = { tools: [makeTool('desc_ok', { description: 'a'.repeat(8192) })] };
      expect((await runSync()).status).toBe('ok');
      listPayload = { tools: [makeTool('desc_bad', { description: 'a'.repeat(8193) })] };
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' });

      // Emoji surrogate pair counts as 2 UTF-16 code units (4096 * 2 = 8192 ok; 4096 * 2 + 1 = 8193 fails).
      listPayload = { tools: [makeTool('emoji_ok', { description: '😀'.repeat(4096) })] };
      expect((await runSync()).status).toBe('ok');
      listPayload = { tools: [makeTool('emoji_bad', { description: `${'😀'.repeat(4096)}a` })] };
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' });

      // Pagination cursor fails whole page.
      listPayload = { tools: [makeTool('page1')], nextCursor: 'cursor-2' };
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });

      // Duplicate raw tool names fail whole page.
      listPayload = { tools: [makeTool('dup'), makeTool('dup')] };
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });

      // Input schema > 16 KiB fails whole page.
      listPayload = {
        tools: [
          makeTool('big_schema', {
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string', description: 'x'.repeat(16_400) } },
            },
          }),
        ],
      };
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' });
    } finally {
      await srv.close();
    }
  });

  test('rejects cumulative response over 131 KiB (134144 bytes) including SSE trailing data and rejects redirects', async () => {
    expect(MANAGED_MCP_MAX_RESPONSE_BYTES).toBe(134_144);
    let mode: 'sse-overflow' | 'redirect' | 'timeout' = 'sse-overflow';
    let redirectHits = 0;

    const srv = await startMcpServer((req, res, rpc) => {
      if (req.url === '/redirect-target') {
        redirectHits++;
        res.end('nope');
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(302, { location: '/redirect-target' });
        res.end();
        return;
      }
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else if (rpc?.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (rpc?.method === 'tools/list') {
        if (mode === 'timeout') {
          // Hold open without responding so deadline aborts it.
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const payload = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } });
        res.write(`event: message\ndata: ${payload}\n\n`);
        res.write(`: ${'p'.repeat(135_000)}\n\n`);
        res.end();
      }
    });

    const runSync = (deadlineMs?: number) =>
      syncManagedMcpCatalog(
        {
          serverId: '33333333-3333-4333-8333-333333333333',
          slug: 'limits',
          endpointUrl: srv.url,
          authHeader: null,
          authorizeDispatch: async (enqueue) => {
            enqueue();
          },
        },
        { outboundPolicy: srv.policy, deadlineMs },
      );

    try {
      mode = 'sse-overflow';
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_RESULT_TOO_LARGE' });

      mode = 'redirect';
      expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_SERVICE_FAILED' });
      expect(redirectHits).toBe(0);

      mode = 'timeout';
      expect(await runSync(80)).toEqual({ status: 'failed', code: 'REMOTE_MCP_TIMEOUT' });
    } finally {
      await srv.close();
    }
  });

  test('aborts blocked authorizeDispatch within operation deadline and sends zero HTTP requests', async () => {
    const srv = await startMcpServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });
    let authTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const startedAt = performance.now();
      const result = await syncManagedMcpCatalog(
        {
          serverId: '44444444-4444-4444-8444-444444444444',
          slug: 'blocked-auth',
          endpointUrl: srv.url,
          authHeader: null,
          authorizeDispatch: async (enqueue) => {
            await new Promise<void>((resolve) => {
              authTimer = setTimeout(resolve, 500);
            });
            enqueue();
          },
        },
        { outboundPolicy: srv.policy, deadlineMs: 100 },
      );
      const elapsed = performance.now() - startedAt;
      expect(result).toEqual({ status: 'failed', code: 'REMOTE_MCP_TIMEOUT' });
      expect(elapsed).toBeLessThan(350);
      expect(srv.seenMethods).toEqual([]);
    } finally {
      if (authTimer) clearTimeout(authTimer);
      await srv.close();
    }
  });

  test('rejects NUL (U+0000) in tool name, description, and nested inputSchema strings with REMOTE_MCP_PROTOCOL_ERROR', async () => {
    let listPayload: unknown = { tools: [] };
    const srv = await startMcpServer((_req, res, rpc) => {
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else if (rpc?.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (rpc?.method === 'tools/list') {
        sendJsonRpc(res, rpc.id, listPayload);
      }
    });

    const runSync = () =>
      syncManagedMcpCatalog(
        {
          serverId: '55555555-5555-4555-8555-555555555555',
          slug: 'nul-check',
          endpointUrl: srv.url,
          authHeader: null,
          authorizeDispatch: async (enqueue) => {
            enqueue();
          },
        },
        { outboundPolicy: srv.policy },
      );

    try {
      for (const badTool of [
        makeTool('bad\u0000name'),
        makeTool('bad_desc', { description: 'hello\u0000world' }),
        makeTool('bad_schema_key', {
          inputSchema: {
            type: 'object',
            properties: { 'q\u0000k': { type: 'string' } },
          },
        }),
        makeTool('bad_schema_val', {
          inputSchema: {
            type: 'object',
            properties: { q: { type: 'string', description: 'nested\u0000nul' } },
          },
        }),
        makeTool('bad_schema_enum', {
          inputSchema: {
            type: 'object',
            properties: { q: { type: 'string', enum: ['ok', 'bad\u0000enum'] } },
          },
        }),
      ]) {
        listPayload = { tools: [badTool] };
        expect(await runSync()).toEqual({ status: 'failed', code: 'REMOTE_MCP_PROTOCOL_ERROR' });
      }
    } finally {
      await srv.close();
    }
  });

  test('rethrows local authorizeDispatch error on second dispatch without disguising it as REMOTE_MCP_PROTOCOL_ERROR', async () => {
    const srv = await startMcpServer((_req, res, rpc) => {
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else {
        res.writeHead(202);
        res.end();
      }
    });
    const authErr = new Error('fixture-local-auth-failure');
    let calls = 0;
    try {
      await expect(
        syncManagedMcpCatalog(
          {
            serverId: '66666666-6666-4666-8666-666666666666',
            slug: 'auth-err',
            endpointUrl: srv.url,
            authHeader: null,
            authorizeDispatch: async (enqueue) => {
              if (++calls === 2) throw authErr;
              enqueue();
            },
          },
          { outboundPolicy: srv.policy },
        ),
      ).rejects.toBe(authErr);
      expect(srv.seenMethods).toEqual(['initialize']);
    } finally {
      await srv.close();
    }
  });

  test('accepts dense valid inputSchema under 16 KiB with >4096 JSON nodes (64 properties x 64 integer enum)', async () => {
    const enumValues = Array.from({ length: 64 }, (_, i) => i);
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 64; i++) {
      properties[`p${i}`] = { type: 'integer', enum: enumValues };
    }
    const denseSchema = { type: 'object', properties, additionalProperties: false };
    expect(Buffer.byteLength(JSON.stringify(denseSchema), 'utf8')).toBeLessThanOrEqual(16_384);

    const srv = await startMcpServer((_req, res, rpc) => {
      if (rpc?.method === 'initialize') {
        sendJsonRpc(res, rpc.id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
        });
      } else if (rpc?.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
      } else if (rpc?.method === 'tools/list') {
        sendJsonRpc(res, rpc.id, {
          tools: [makeTool('dense_valid', { inputSchema: denseSchema })],
        });
      }
    });

    try {
      const result = await syncManagedMcpCatalog(
        {
          serverId: '77777777-7777-4777-8777-777777777777',
          slug: 'dense',
          endpointUrl: srv.url,
          authHeader: null,
          authorizeDispatch: async (enqueue) => {
            enqueue();
          },
        },
        { outboundPolicy: srv.policy },
      );
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error('expected ok');
      expect(result.tools[0]).toMatchObject({
        original_name: 'dense_valid',
        selectable: true,
        unselectable_reasons: [],
      });
    } finally {
      await srv.close();
    }
  });
});
