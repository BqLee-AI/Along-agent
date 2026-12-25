import { expect } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { McpServerView } from '@along/contracts';
import type { PersonalBot } from '../../src/features/bots/public.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { deriveCsrfToken, type SeededSession } from '../../src/features/identity/public.js';
import { measureSdkContext } from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createApp } from '../../src/http/app.js';
import { attachConnection } from '../../src/http/transport/metadata.js';
import type { OutboundAddressPolicy } from '../../src/platform/net/outbound-fetch.js';
import { jsonBody, listen, sendModelSse } from './harness-consumer.js';
import { createLocalFixtureModelTransport } from './local-fixture-model.js';

export const MCP_TEST_ORIGIN = 'https://app.along.test';

export const LOOPBACK_POLICY: OutboundAddressPolicy = {
  allowHttpOrigin: (url) => url.hostname === '127.0.0.1',
  allowNonPublicAddress: (url, ip) => url.hostname === '127.0.0.1' && ip === '127.0.0.1',
};

const MCP_TEST_ENV_KEYS = [
  'APP_CREDENTIAL_KEYRING_FILE',
  'APP_CREDENTIAL_KEYRING_JSON',
  'MODEL_PROVIDER_ENCRYPTION_KEY',
  'BETTER_AUTH_SECRET',
  'APP_ORIGIN',
  'BILLING_ENABLED',
] as const;

export function installMcpTestEnv(): () => void {
  const saved = new Map(MCP_TEST_ENV_KEYS.map((key) => [key, process.env[key]] as const));
  for (const key of MCP_TEST_ENV_KEYS) delete process.env[key];
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
  process.env.APP_ORIGIN = MCP_TEST_ORIGIN;
  process.env.BILLING_ENABLED = 'false';
  const k1 = randomBytes(32).toString('base64');
  process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
    version: 1,
    active: 'k1',
    keys: { k1 },
  });
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
      else resolve();
    });
    server.closeAllConnections();
  });
}

export interface MockMcpToolDef {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
}

export interface ControlledMcpServerBehavior {
  expectedAuth?: string;
  tools: MockMcpToolDef[] | (() => MockMcpToolDef[]);
  onCall?: (
    params: { name: string; arguments: Record<string, unknown> },
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rpcId: unknown,
  ) => Promise<void> | void;
  serverName?: string;
}

export function sendMcpJsonRpc(
  res: http.ServerResponse,
  rpcId: unknown,
  result: unknown,
  status = 200,
): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, result }));
}

export function sendMcpTextResult(
  res: http.ServerResponse,
  rpcId: unknown,
  text: string,
  extra: Record<string, unknown> = {},
): void {
  sendMcpJsonRpc(res, rpcId, { ...extra, content: [{ type: 'text', text }] });
}

export async function startControlledMcpServer(behavior: ControlledMcpServerBehavior) {
  let requests = 0;
  let callCount = 0;
  let listCount = 0;
  let lastAuthHeader: string | undefined;
  let lastAborted = false;

  const server = http.createServer((req, res) => {
    requests++;
    lastAuthHeader = req.headers.authorization;
    req.on('close', () => {
      if (!res.writableEnded) lastAborted = true;
    });
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        if (behavior.expectedAuth && req.headers.authorization !== behavior.expectedAuth) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (rpc.method === 'initialize') {
          sendMcpJsonRpc(res, rpc.id, {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: behavior.serverName ?? 'test-mcp', version: '1.0.0' },
          });
          return;
        }
        if (rpc.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === 'tools/list') {
          listCount++;
          const tools = typeof behavior.tools === 'function' ? behavior.tools() : behavior.tools;
          sendMcpJsonRpc(res, rpc.id, { tools });
          return;
        }
        if (rpc.method === 'tools/call' && behavior.onCall) {
          callCount++;
          await behavior.onCall(
            {
              name: String(rpc.params?.name ?? ''),
              arguments: (rpc.params?.arguments ?? {}) as Record<string, unknown>,
            },
            req,
            res,
            rpc.id,
          );
          return;
        }
        res.writeHead(404);
        res.end();
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
  return {
    server,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    get requests() {
      return requests;
    },
    get callCount() {
      return callCount;
    },
    get listCount() {
      return listCount;
    },
    get lastAuthHeader() {
      return lastAuthHeader;
    },
    get lastAborted() {
      return lastAborted;
    },
    resetRequests() {
      requests = 0;
    },
    resetCounters() {
      callCount = 0;
      listCount = 0;
      lastAborted = false;
    },
  };
}

export function startMockMcpServer(getTools: () => MockMcpToolDef[]) {
  return startControlledMcpServer({ tools: getTools });
}

export async function callMcpApi(
  app: ReturnType<typeof createApp>,
  session: SeededSession,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const req = new Request(`${MCP_TEST_ORIGIN}${path}`, {
    method,
    headers: {
      cookie: `better-auth.session_token=${session.token}`,
      ...(method !== 'GET'
        ? {
            'x-csrf-token': deriveCsrfToken(session.sessionId),
            origin: MCP_TEST_ORIGIN,
            'content-type': 'application/json',
          }
        : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  attachConnection(req, { encrypted: true, remoteAddress: null, localAddress: null });
  const res = await app.handle(req);
  return {
    status: res.status,
    json: (await res.json()) as { data?: unknown; error?: { code: string; message: string } },
  };
}

export async function registerAndSyncMcpServer(
  app: ReturnType<typeof createApp>,
  session: SeededSession,
  input: { slug: string; url: string; authKind?: 'none' | 'bearer'; credential?: string },
): Promise<McpServerView> {
  const created = await callMcpApi(app, session, 'POST', '/api/v1/mcp-servers', {
    slug: input.slug,
    display_name: input.slug,
    endpoint_url: input.url,
    auth_kind: input.authKind ?? 'none',
    ...(input.credential ? { credential: input.credential } : {}),
  });
  expect(created.status).toBe(200);
  const serverView = created.json.data as McpServerView;
  return syncMcpServer(app, session, serverView);
}

export async function syncMcpServer(
  app: ReturnType<typeof createApp>,
  session: SeededSession,
  serverView: Pick<McpServerView, 'id' | 'revision'>,
): Promise<McpServerView> {
  const synced = await callMcpApi(
    app,
    session,
    'POST',
    `/api/v1/mcp-servers/${serverView.id}/actions/sync`,
    { expected_revision: serverView.revision },
  );
  expect(synced.status).toBe(200);
  return (synced.json.data as { server: McpServerView }).server;
}

export function mcpBinding(server: McpServerView, allowedTools: string[]) {
  return {
    server_id: server.id,
    catalog_revision: server.latest_catalog_revision,
    allowed_tools: allowedTools,
  };
}

export async function createMcpBot(
  app: ReturnType<typeof createApp>,
  session: SeededSession,
  body: Record<string, unknown>,
  path = '/api/v1/bots',
  headers: Record<string, string> = {},
): Promise<PersonalBot> {
  const res = await callMcpApi(app, session, 'POST', path, body, headers);
  expect(res.status).toBe(200);
  return res.json.data as PersonalBot;
}

export async function createBotConversation(
  app: ReturnType<typeof createApp>,
  session: SeededSession,
  botId: string,
): Promise<string> {
  const res = await callMcpApi(
    app,
    session,
    'POST',
    `/api/v1/bots/${botId}/conversations`,
    {},
    { 'idempotency-key': randomUUID() },
  );
  expect(res.status).toBe(200);
  return (res.json.data as { conversation_id: string }).conversation_id;
}

export const ModelReqSchema = z
  .object({
    messages: z.array(z.any()),
    tools: z
      .array(
        z.object({
          function: z.object({
            name: z.string(),
            description: z.string().optional(),
            parameters: z.record(z.unknown()).optional(),
          }),
        }),
      )
      .optional(),
  })
  .passthrough();

export type CapturedModelReq = z.infer<typeof ModelReqSchema>;

export async function startModelCaptureServer(
  handler: (body: CapturedModelReq, res: http.ServerResponse) => void,
) {
  const captured: CapturedModelReq[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const body = ModelReqSchema.parse(await jsonBody(req));
      captured.push(body);
      handler(body, res);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  const base = await listen(server);
  return { server, baseUrl: `${base}/v1`, captured };
}

export function sendToolCallsSse(
  res: http.ServerResponse,
  calls: Array<{ id?: string; name: string; args: unknown }>,
  totalTokens = 20,
  content = '',
): void {
  sendModelSse(res, {
    message: {
      content,
      tool_calls: calls.map((call) => ({
        id: call.id ?? randomUUID(),
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    },
    usage: { total_tokens: totalTokens },
  });
}

export function sendFinishGoalSse(
  res: http.ServerResponse,
  answer: string,
  options: {
    id?: string;
    status?: 'completed' | 'blocked';
    description?: string;
    receiptRefs?: string[];
    totalTokens?: number;
  } = {},
): void {
  const status = options.status ?? 'completed';
  sendToolCallsSse(
    res,
    [
      {
        id: options.id,
        name: 'finish_goal',
        args: {
          status,
          outcomes: [
            {
              description: options.description ?? answer,
              status: status === 'completed' ? 'achieved' : 'blocked',
              receipt_refs: options.receiptRefs ?? [],
            },
          ],
          clarification: null,
          answer,
        },
      },
    ],
    options.totalTokens ?? 20,
  );
}

export function createHarnessMcpDeps(
  pool: Pool,
  modelId: string,
  options: {
    modelBaseUrl?: string;
    maxIterations?: number;
    syncDeadlineMs?: number;
  } = {},
) {
  return {
    pool,
    timeContext: loadTimeContext('fixture-v1'),
    remoteMcpOptions: {
      outboundPolicy: LOOPBACK_POLICY,
      ...(options.syncDeadlineMs !== undefined ? { syncDeadlineMs: options.syncDeadlineMs } : {}),
    },
    harness: {
      maxIterations: options.maxIterations ?? 8,
      maxTokens: 8000,
      contextPolicy: createContextPolicy({ completionCap: 512, model: modelId }),
    },
    ...(options.modelBaseUrl
      ? {
          modelTransport: async ({ model_id }: { model_id: string }) => ({
            model: createLocalFixtureModelTransport({
              baseUrl: options.modelBaseUrl!,
              model: model_id,
            }),
            measure: measureSdkContext,
          }),
        }
      : {}),
  };
}

export async function admitHarnessRun(
  deps: Parameters<typeof startConversationRun>[0],
  owner: SeededSession,
  conversationId: string,
  rawText: string,
  extra: Record<string, unknown> = {},
  requestId: string | null = null,
) {
  return startConversationRun(
    deps,
    owner.userId,
    randomUUID(),
    {
      conversation_id: conversationId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      raw_text: rawText,
      ...extra,
    },
    requestId,
    owner.sessionId,
  );
}
