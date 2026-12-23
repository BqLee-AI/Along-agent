#!/usr/bin/env bun
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  admitTestUser,
  createIntegrationDatabase,
  type IntegrationDatabase,
} from '../../apps/api/test/integration/setup.js';
import { createAccountService } from '../../apps/api/src/features/identity/public.js';
import {
  addModel,
  createProvider,
  setDefault,
  updateProvider,
} from '../../apps/api/src/features/model-providers/public.js';
import { createPool, type Pool } from '../../apps/api/src/db/pool.js';
import { withTransaction } from '../../apps/api/src/db/transaction.js';
import { setUserTimezoneWithinTransaction } from '../../apps/api/src/features/identity/public.js';
import { loadTimeContext } from '../../apps/api/src/features/time/context.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_MEMO_CONTENT = 'Alpha baseline\nOld paragraph\nFooter\n';
const E2E_MODEL_ID = 'e2e-controlled-model';
const E2E_WORKSPACE_ID = 'e2e-docs';
const E2E_LOGIN_NAME = 'e2e_admin';
const E2E_PASSWORD = 'E2ePassword!2026';
const E2E_DISPLAY_NAME = 'E2E Admin';
const E2E_BOT_NAME = 'Along E2E 助理';

export type ShutdownStep = {
  name: string;
  run: () => Promise<void>;
};

export class StartupAbortedError extends Error {
  constructor() {
    super('Host startup aborted by shutdown signal');
    this.name = 'StartupAbortedError';
  }
}

/**
 * Coordinates startup resource acquisition with overlapping shutdown triggers
 * (stdin EOF, SIGINT, SIGTERM) behind a single shared cleanup Promise:
 * - If shutdown arrives while an async init step (e.g. createIntegrationDatabase) is in flight,
 *   shutdown waits for that step to finish assigning its handle before running cleanup steps.
 * - No subsequent startup step begins after shutdown is requested.
 * - Every cleanup step runs even if an earlier step throws; failures are preserved.
 */
export function createLifecycleCoordinator(steps: readonly ShutdownStep[]): {
  signal: AbortSignal;
  runInitStep<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>;
  isShutdownRequested(): boolean;
  shutdown(): Promise<void>;
} {
  const abortController = new AbortController();
  let shutdownRequested = false;
  let inFlightInit: Promise<unknown> | null = null;
  let sharedCleanup: Promise<void> | undefined;

  async function runInitStep<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (shutdownRequested) throw new StartupAbortedError();
    const pending = task(abortController.signal);
    inFlightInit = pending;
    try {
      const value = await pending;
      if (shutdownRequested) throw new StartupAbortedError();
      return value;
    } finally {
      if (inFlightInit === pending) inFlightInit = null;
    }
  }

  function shutdown(): Promise<void> {
    shutdownRequested = true;
    if (!abortController.signal.aborted) {
      abortController.abort(new StartupAbortedError());
    }
    sharedCleanup ??= (async () => {
      if (inFlightInit) {
        await inFlightInit.catch(() => undefined);
      }
      const errors: unknown[] = [];
      for (const step of steps) {
        try {
          await step.run();
        } catch (error) {
          errors.push(
            error instanceof Error
              ? new Error(`${step.name}: ${error.message}`, { cause: error })
              : new Error(`${step.name}: ${String(error)}`),
          );
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, `Host shutdown failed in ${errors.length} step(s)`);
      }
    })();
    return sharedCleanup;
  }

  return {
    signal: abortController.signal,
    runInitStep,
    isShutdownRequested: () => shutdownRequested,
    shutdown,
  };
}

export function createIdempotentShutdown(steps: readonly ShutdownStep[]): () => Promise<void> {
  return createLifecycleCoordinator(steps).shutdown;
}

type ScriptedToolCall = {
  name: string;
  args: Record<string, unknown>;
  /** Inject latest accepted invocation_id(s) for each listed tool into finish_goal outcomes[0].receipt_refs. */
  injectReceiptTools?: string[];
  /** Inject latest accepted workspace_read invocation_id into args.read_invocation_id. */
  injectReadInvocation?: boolean;
  /** Inject latest document approval id into args.approval_id. */
  injectLatestDocumentApproval?: boolean;
};

type ScriptedStreamStage = {
  chunk: string;
  gate?: string;
};

type ScriptedTurn = {
  /** Incremental content deltas flushed before any gate or tool call. */
  chunks?: string[];
  /** Named gate paused after emitting `chunks[0]` (or before chunks if no chunks). */
  gateAfterFirstChunk?: string;
  /** Ordered multi-stage stream chunks, each optionally pausing at a named gate after flushing. */
  stages?: ScriptedStreamStage[];
  /** Optional tool call emitted after all content chunks complete. */
  toolCall?: ScriptedToolCall;
};

type GateState = {
  entered: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
  enteredFlag: boolean;
  releasedFlag: boolean;
  aborted: boolean;
};

function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const parts: Buffer[] = [];
    request.on('data', (chunk: Buffer) => parts.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(parts).toString('utf8').trim();
      if (!text) {
        resolveBody({});
        return;
      }
      try {
        resolveBody(JSON.parse(text));
      } catch (error) {
        rejectBody(error);
      }
    });
    request.on('error', rejectBody);
  });
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
}

async function listenLoopback(server: Server): Promise<{ port: number; origin: string }> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address() as AddressInfo;
  return { port: address.port, origin: `http://127.0.0.1:${address.port}` };
}

async function reserveEphemeralPort(): Promise<number> {
  const probe = createServer();
  const { port } = await listenLoopback(probe);
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  return port;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new StartupAbortedError());
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectSleep(new StartupAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForHttpOk(
  url: string,
  label: string,
  timeoutMs = 45_000,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new StartupAbortedError();
    try {
      const fetchSignal = signal
        ? AbortSignal.any([AbortSignal.timeout(2_000), signal])
        : AbortSignal.timeout(2_000);
      const response = await fetch(url, { signal: fetchSignal });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      if (signal?.aborted) throw new StartupAbortedError();
      lastError = error instanceof Error ? error.message : String(error);
    }
    await abortableSleep(200, signal);
  }
  throw new Error(`${label} did not become ready at ${url}: ${lastError}`);
}

function writeSseChunk(response: ServerResponse, payload: unknown): void {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function terminateProcess(
  proc: ReturnType<typeof Bun.spawn> | undefined,
  graceMs = 3_000,
): Promise<void> {
  if (!proc) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(graceMs).then(() => false),
  ]);
  if (!exited) {
    try {
      proc.kill('SIGKILL');
    } catch {}
    await proc.exited.catch(() => undefined);
  }
}

function closeHttpServer(server: Server | undefined): Promise<void> {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) rejectClose(error);
      else resolveClose();
    });
  });
}

async function main(): Promise<void> {
  let database: IntegrationDatabase | undefined;
  let startupPool: Pool | undefined;
  let workspaceDir: string | undefined;
  let modelServer: Server | undefined;
  let controlServer: Server | undefined;
  let apiProc: ReturnType<typeof Bun.spawn> | undefined;
  let webProc: ReturnType<typeof Bun.spawn> | undefined;

  const scriptedTurns: ScriptedTurn[] = [];
  const gates = new Map<string, GateState>();
  let modelCallCount = 0;

  function getOrCreateGate(name: string): GateState {
    let gate = gates.get(name);
    if (!gate) {
      gate = {
        entered: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
        enteredFlag: false,
        releasedFlag: false,
        aborted: false,
      };
      gates.set(name, gate);
    }
    return gate;
  }

  function resetModelState(): void {
    scriptedTurns.length = 0;
    for (const gate of gates.values()) {
      gate.release.resolve();
    }
    gates.clear();
    modelCallCount = 0;
  }

  // Terminate child processes in parallel within <=3s so the parent harness's 12s wait
  // always covers child shutdown, server teardown, workspace removal, and PG schema drop.
  const lifecycle = createLifecycleCoordinator([
    {
      name: 'release-model-gates',
      run: async () => {
        resetModelState();
      },
    },
    {
      name: 'stop-child-processes',
      run: async () => {
        const results = await Promise.allSettled([
          terminateProcess(webProc, 3_000),
          terminateProcess(apiProc, 3_000),
        ]);
        const rejected = results.filter(
          (item): item is PromiseRejectedResult => item.status === 'rejected',
        );
        if (rejected.length > 0) {
          throw new AggregateError(
            rejected.map((item) => item.reason),
            'Failed terminating child process(es)',
          );
        }
      },
    },
    {
      name: 'close-http-servers',
      run: async () => {
        const results = await Promise.allSettled([
          closeHttpServer(controlServer),
          closeHttpServer(modelServer),
        ]);
        const rejected = results.filter(
          (item): item is PromiseRejectedResult => item.status === 'rejected',
        );
        if (rejected.length > 0) {
          throw new AggregateError(
            rejected.map((item) => item.reason),
            'Failed closing HTTP server(s)',
          );
        }
      },
    },
    {
      name: 'remove-workspace-dir',
      run: async () => {
        if (workspaceDir) {
          await rm(workspaceDir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'close-integration-database',
      run: async () => {
        const errors: unknown[] = [];
        try {
          await startupPool?.end();
        } catch (error) {
          errors.push(error);
        }
        try {
          await database?.close();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, 'Failed closing E2E database handles');
        }
      },
    },
  ]);
  let startupReady = false;

  const exitWithCleanup = () => {
    void lifecycle.shutdown().then(
      () => process.exit(startupReady ? 0 : 1),
      (error) => {
        console.error('[web-e2e-host] cleanup failed:', error);
        process.exit(1);
      },
    );
  };

  process.on('SIGINT', exitWithCleanup);
  process.on('SIGTERM', exitWithCleanup);
  process.stdin.resume();
  process.stdin.once('end', exitWithCleanup);

  try {
    const authSecret = process.env.BETTER_AUTH_SECRET ?? 'ci-only-secret-for-web-e2e-tests';
    const encryptionKey =
      process.env.MODEL_PROVIDER_ENCRYPTION_KEY ?? Buffer.alloc(32, 7).toString('base64');
    process.env.BETTER_AUTH_SECRET = authSecret;
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = encryptionKey;

    // Assign `database` and bounded `startupPool` inside runInitStep so if shutdown arrives
    // mid-init, cleanup still closes both handles and no startup SQL can block shutdown beyond
    // the parent's 12s grace window (statement_timeout 5s / lock_timeout 3s / query_timeout 6s).
    const { activeDatabase, boundedDb } = await lifecycle.runInitStep(async () => {
      const created = await createIntegrationDatabase();
      database = created;
      const createdStartupPool = createPool({
        connectionString: created.connectionString,
        max: 2,
        statement_timeout: 5_000,
        lock_timeout: 3_000,
        query_timeout: 6_000,
      });
      if (!createdStartupPool) throw new Error('Failed creating bounded E2E startup DB pool');
      startupPool = createdStartupPool;
      return { activeDatabase: created, boundedDb: createdStartupPool };
    });
    const ownerId = await lifecycle.runInitStep(async (signal) => {
      const accountService = createAccountService(boundedDb, {
        hasOrphanHistory: async () => false,
        secret: authSecret,
      });
      await accountService.initialize({
        login_name: E2E_LOGIN_NAME,
        password: E2E_PASSWORD,
        display_name: E2E_DISPLAY_NAME,
      });
      if (signal.aborted) throw new StartupAbortedError();
      const userRow = await boundedDb.query<{ id: string }>(
        'SELECT id FROM users ORDER BY created_at ASC LIMIT 1',
      );
      const id = userRow.rows[0]?.id;
      if (!id) throw new Error('E2E admin user was not created');
      if (signal.aborted) throw new StartupAbortedError();
      await admitTestUser(boundedDb, id);
      if (signal.aborted) throw new StartupAbortedError();
      const timeContext = loadTimeContext('fixture-v1');
      await withTransaction(boundedDb, (client) =>
        setUserTimezoneWithinTransaction(client, id, 'Asia/Shanghai', timeContext),
      );
      return id;
    });

    const { docsRoot, registryFile } = await lifecycle.runInitStep(async () => {
      workspaceDir = await mkdtemp(join(tmpdir(), 'along-web-e2e-workspace-'));
      const rootDir = join(workspaceDir, 'docs');
      await mkdir(rootDir, { recursive: true });
      await writeFile(join(rootDir, 'memo.txt'), DEFAULT_MEMO_CONTENT, 'utf8');
      const regFile = join(workspaceDir, 'workspaces.json');
      await writeFile(
        regFile,
        JSON.stringify([
          {
            workspace_id: E2E_WORKSPACE_ID,
            label: 'E2E 受管资料',
            owner_id: ownerId,
            root: rootDir,
            readable_paths: ['memo.txt'],
            writable_paths: ['memo.txt'],
          },
        ]),
        'utf8',
      );
      return { docsRoot: rootDir, registryFile: regFile };
    });

    // Local OpenAI-compatible SSE server controlled by Playwright journeys.
    modelServer = createServer(async (request, response) => {
      try {
        // A dedicated, local read-only MCP fixture exercises real discovery and calls
        // without network access outside this isolated test host.
        if (request.method === 'POST' && request.url === '/mcp') {
          const rpc = (await readJsonBody(request)) as {
            id?: string | number;
            method?: string;
            params?: { arguments?: { fail?: boolean } };
          };
          if (request.headers.authorization !== 'Bearer e2e-mcp-fixture') {
            sendJson(response, 401, { error: 'fixture authentication required' });
            return;
          }
          if (rpc.method === 'notifications/initialized') {
            response.writeHead(202);
            response.end();
            return;
          }
          if (rpc.method === 'tools/call' && rpc.params?.arguments?.fail) {
            sendJson(response, 503, { error: 'fixture lookup unavailable' });
            return;
          }
          const result =
            rpc.method === 'initialize'
              ? {
                  protocolVersion: '2025-06-18',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'e2e-mcp', version: '1' },
                }
              : rpc.method === 'tools/list'
                ? {
                    tools: [
                      {
                        name: 'lookup',
                        description: 'Look up fixture data',
                        inputSchema: {
                          type: 'object',
                          properties: { fail: { type: 'boolean' } },
                          additionalProperties: false,
                        },
                        annotations: { readOnlyHint: true, destructiveHint: false },
                      },
                      {
                        name: 'mutate',
                        description: 'Unavailable write tool',
                        inputSchema: {
                          type: 'object',
                          properties: {},
                          additionalProperties: false,
                        },
                        annotations: { readOnlyHint: false, destructiveHint: true },
                      },
                    ],
                  }
                : rpc.method === 'tools/call'
                  ? { content: [{ type: 'text', text: 'E2E MCP lookup receipt' }] }
                  : null;
          sendJson(
            response,
            200,
            result
              ? { jsonrpc: '2.0', id: rpc.id, result }
              : { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'unknown method' } },
          );
          return;
        }
        if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
          sendJson(response, 404, { error: 'not found' });
          return;
        }
        const body = (await readJsonBody(request)) as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        // Automatic chat memory extraction and Bot opening run in the background once a default
        // model is set; respond cleanly without popping scripted foreground E2E turns.
        const backgroundReply = body.messages?.some(
          (message) =>
            message.role === 'system' &&
            typeof message.content === 'string' &&
            message.content.startsWith(
              'Identify durable, account-relevant facts in the single untrusted source supplied as JSON.',
            ),
        )
          ? '{"memories":[]}'
          : body.messages?.some(
                (message) =>
                  message.role === 'system' &&
                  typeof message.content === 'string' &&
                  (message.content.startsWith(
                    'Write one short, plain-text introductory observation',
                  ) ||
                    message.content.startsWith('Write one specific, plain-text question')),
              )
            ? '你好，有什么我可以帮你？'
            : null;
        if (backgroundReply !== null) {
          response.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          writeSseChunk(response, {
            choices: [{ index: 0, delta: { content: backgroundReply }, finish_reason: null }],
          });
          writeSseChunk(response, {
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          });
          response.write('data: [DONE]\n\n');
          response.end();
          return;
        }
        modelCallCount += 1;
        const turn: ScriptedTurn = scriptedTurns.shift() ?? {
          toolCall: {
            name: 'finish_goal',
            args: {
              status: 'completed',
              outcomes: [{ description: '默认回复', status: 'achieved', receipt_refs: [] }],
              clarification: null,
              answer: '默认 E2E 回复。',
            },
          },
        };

        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });

        let aborted = false;
        let activeGate: GateState | undefined;
        // Observe client disconnect on the open SSE response socket (request 'close'
        // fires as soon as the POST body is consumed, before streaming begins).
        response.on('close', () => {
          if (!response.writableEnded) {
            aborted = true;
            if (activeGate) {
              activeGate.aborted = true;
              activeGate.release.resolve();
            }
          }
        });

        const stages: ScriptedStreamStage[] = turn.stages?.length
          ? turn.stages
          : (turn.chunks ?? []).map((chunk, index) => ({
              chunk,
              gate: index === 0 ? turn.gateAfterFirstChunk : undefined,
            }));

        if (!stages.length && turn.gateAfterFirstChunk) {
          activeGate = getOrCreateGate(turn.gateAfterFirstChunk);
          activeGate.enteredFlag = true;
          activeGate.entered.resolve();
          await activeGate.release.promise;
          if (aborted || response.destroyed || response.writableEnded) return;
        }

        for (const stage of stages) {
          if (aborted || response.destroyed || response.writableEnded) return;
          if (stage.chunk) {
            writeSseChunk(response, {
              choices: [{ index: 0, delta: { content: stage.chunk }, finish_reason: null }],
            });
          }
          if (stage.gate) {
            activeGate = getOrCreateGate(stage.gate);
            activeGate.enteredFlag = true;
            activeGate.entered.resolve();
            await activeGate.release.promise;
            activeGate = undefined;
            if (aborted || response.destroyed || response.writableEnded) return;
          }
        }

        if (turn.toolCall) {
          const resolvedArgs = structuredClone(turn.toolCall.args);
          if (turn.toolCall.injectReadInvocation) {
            const readRow = await database!.pool.query<{ invocation_id: string }>(
              `SELECT i.invocation_id
                 FROM tool_invocations i
                 JOIN agent_runs r ON r.id = i.run_id
                WHERE r.owner_id = $1 AND i.tool_id = 'workspace_read' AND i.state = 'completed'
                ORDER BY i.created_at DESC
                LIMIT 1`,
              [ownerId],
            );
            const readInvocationId = readRow.rows[0]?.invocation_id;
            if (!readInvocationId) throw new Error('No completed workspace_read invocation found');
            resolvedArgs.read_invocation_id = readInvocationId;
          }
          if (turn.toolCall.injectLatestDocumentApproval) {
            const approvalRow = await database!.pool.query<{ id: string }>(
              `SELECT id
                 FROM document_approvals
                WHERE owner_id = $1
                ORDER BY created_at DESC
                LIMIT 1`,
              [ownerId],
            );
            const approvalId = approvalRow.rows[0]?.id;
            if (!approvalId) throw new Error('No document approval found');
            resolvedArgs.approval_id = approvalId;
          }
          if (turn.toolCall.injectReceiptTools?.length && turn.toolCall.name === 'finish_goal') {
            const refs: string[] = [];
            for (const toolName of turn.toolCall.injectReceiptTools) {
              const receiptRow = await database!.pool.query<{ invocation_id: string }>(
                `SELECT i.invocation_id
                   FROM tool_invocations i
                   JOIN agent_runs r ON r.id = i.run_id
                  WHERE r.owner_id = $1 AND i.tool_id = $2 AND i.state = 'completed'
                  ORDER BY i.created_at DESC
                  LIMIT 1`,
                [ownerId, toolName],
              );
              const invocationId = receiptRow.rows[0]?.invocation_id;
              if (!invocationId) {
                throw new Error(`No completed invocation found for ${toolName}`);
              }
              if (!refs.includes(invocationId)) refs.push(invocationId);
            }
            const outcomes = resolvedArgs.outcomes as Array<{ receipt_refs: string[] }> | undefined;
            if (outcomes?.[0]) outcomes[0].receipt_refs = refs;
          }

          const callId = randomUUID();
          const serializedArgs = JSON.stringify(resolvedArgs);
          writeSseChunk(response, {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: callId,
                      type: 'function',
                      function: { name: turn.toolCall.name, arguments: serializedArgs },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          });
        }

        if (aborted || response.destroyed) return;
        writeSseChunk(response, {
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: turn.toolCall ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 16, completion_tokens: 16, total_tokens: 32 },
        });
        response.write('data: [DONE]\n\n');
        response.end();
      } catch (error) {
        console.error('[web-e2e-host:model]', error);
        if (response.headersSent) response.destroy();
        else sendJson(response, 500, { error: 'model fixture error' });
      }
    });

    const { origin: modelOrigin } = await lifecycle.runInitStep(() => listenLoopback(modelServer!));
    process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = modelOrigin;

    await lifecycle.runInitStep(async (signal) => {
      const provider = await createProvider(boundedDb, ownerId, 'E2E Controlled Provider');
      if (signal.aborted) throw new StartupAbortedError();
      await updateProvider(boundedDb, ownerId, provider.id, {
        base_url: `${modelOrigin}/v1`,
        credential: { action: 'replace', api_key: 'e2e-fixture-key' },
      });
      if (signal.aborted) throw new StartupAbortedError();
      await addModel(boundedDb, ownerId, provider.id, E2E_MODEL_ID);
      if (signal.aborted) throw new StartupAbortedError();
      await setDefault(boundedDb, ownerId, {
        provider_id: provider.id,
        model_id: E2E_MODEL_ID,
      });
    });

    const { apiPort, webPort } = await lifecycle.runInitStep(async (signal) => {
      const reservedApiPort = await reserveEphemeralPort();
      if (signal.aborted) throw new StartupAbortedError();
      const reservedWebPort = await reserveEphemeralPort();
      return { apiPort: reservedApiPort, webPort: reservedWebPort };
    });
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const webUrl = `http://127.0.0.1:${webPort}`;
    const apiEntry = join(REPO_ROOT, 'scripts/ci/web-e2e-api.ts');

    await lifecycle.runInitStep(async (signal) => {
      apiProc = Bun.spawn([process.execPath, '--no-env-file', apiEntry, modelOrigin], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ROLE: 'all',
          PORT: String(apiPort),
          HOST: '127.0.0.1',
          APP_ORIGIN: webUrl,
          DATABASE_URL: activeDatabase.connectionString,
          TZDB_VERSION: 'fixture-v1',
          BETTER_AUTH_SECRET: authSecret,
          MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS: modelOrigin,
          MODEL_PROVIDER_ENCRYPTION_KEY: encryptionKey,
          WORKSPACE_REGISTRY_FILE: registryFile,
          HARNESS_COMPLETION_CAP: '1024',
        },
        stdout: 'ignore',
        stderr: 'inherit',
      });
      await waitForHttpOk(`${apiUrl}/readyz`, 'API server', 45_000, signal);
    });

    // Create the default E2E bot via the real API, then clear bootstrap sessions
    // so Journey 1 begins strictly unauthenticated.
    const botId = await lifecycle.runInitStep(async (signal) => {
      const requestSignal = () => AbortSignal.any([AbortSignal.timeout(10_000), signal]);
      const signInResponse = await fetch(`${apiUrl}/api/v1/auth/sign-in`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: webUrl },
        body: JSON.stringify({ login_name: E2E_LOGIN_NAME, password: E2E_PASSWORD }),
        signal: requestSignal(),
      });
      if (!signInResponse.ok) {
        throw new Error(
          `Bootstrap sign-in failed (${signInResponse.status}): ${await signInResponse.text()}`,
        );
      }
      if (signal.aborted) throw new StartupAbortedError();
      const setCookies = signInResponse.headers.getSetCookie();
      const cookieHeader = setCookies.map((item) => item.split(';')[0]).join('; ');
      const meResponse = await fetch(`${apiUrl}/api/v1/me`, {
        headers: { cookie: cookieHeader },
        signal: requestSignal(),
      });
      const mePayload = (await meResponse.json()) as { data?: { csrf_token?: string } };
      const csrfToken = mePayload.data?.csrf_token;
      if (!csrfToken) throw new Error('Bootstrap /api/v1/me did not return csrf_token');
      if (signal.aborted) throw new StartupAbortedError();

      const botResponse = await fetch(`${apiUrl}/api/v1/bots`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: cookieHeader,
          'x-csrf-token': csrfToken,
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({
          name: E2E_BOT_NAME,
          introduction: '用于端到端旅程验证的受控个人助理。',
          role: 'E2E 助理',
          instructions: '严格按已授权工具与冻结证据回复。',
          model_selection: null,
          tool_ids: [
            'create_reminder',
            'list_tasks',
            'get_task',
            'cancel_reminder',
            'workspace_list',
            'workspace_read',
            'workspace_propose_replace',
            'workspace_apply_replace',
          ],
          workspace_ids: [E2E_WORKSPACE_ID],
        }),
        signal: requestSignal(),
      });
      const botPayload = (await botResponse.json()) as { data?: { id?: string } };
      const createdBotId = botPayload.data?.id;
      if (!botResponse.ok || !createdBotId) {
        throw new Error(`Bootstrap bot creation failed: ${JSON.stringify(botPayload)}`);
      }
      if (signal.aborted) throw new StartupAbortedError();

      await boundedDb.query('DELETE FROM sessions WHERE user_id = $1', [ownerId]);
      return createdBotId;
    });

    const nextBin = join(REPO_ROOT, 'apps/web/node_modules/next/dist/bin/next');
    await lifecycle.runInitStep(async (signal) => {
      webProc = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          nextBin,
          'start',
          '-H',
          '127.0.0.1',
          '-p',
          String(webPort),
        ],
        {
          cwd: join(REPO_ROOT, 'apps/web'),
          env: {
            ...process.env,
            NODE_ENV: 'production',
            API_BASE: apiUrl,
            PORT: String(webPort),
          },
          stdout: 'ignore',
          stderr: 'inherit',
        },
      );
      await waitForHttpOk(`${webUrl}/login`, 'Next.js Web server', 60_000, signal);
    });

    // Loopback-only control server for Playwright tests to queue scripted model turns,
    // manage gates, revoke sessions in PG16, and inspect real DB/file state.
    controlServer = createServer(async (request, response) => {
      try {
        const parsedUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (request.method === 'GET' && parsedUrl.pathname === '/control/info') {
          sendJson(response, 200, {
            webUrl,
            apiUrl,
            ownerId,
            botId,
            botName: E2E_BOT_NAME,
            workspaceId: E2E_WORKSPACE_ID,
            mcpEndpoint: `${modelOrigin}/mcp`,
            credentials: {
              loginName: E2E_LOGIN_NAME,
              password: E2E_PASSWORD,
              displayName: E2E_DISPLAY_NAME,
            },
          });
          return;
        }
        if (request.method === 'POST' && parsedUrl.pathname === '/control/model/reset') {
          resetModelState();
          sendJson(response, 200, { ok: true });
          return;
        }
        if (request.method === 'GET' && parsedUrl.pathname === '/control/model/calls') {
          sendJson(response, 200, { count: modelCallCount });
          return;
        }
        if (request.method === 'POST' && parsedUrl.pathname === '/control/model/queue') {
          const body = (await readJsonBody(request)) as { turns?: ScriptedTurn[] };
          if (!Array.isArray(body.turns)) {
            sendJson(response, 400, { error: 'turns array required' });
            return;
          }
          scriptedTurns.push(...body.turns);
          sendJson(response, 200, { queued: scriptedTurns.length });
          return;
        }
        if (request.method === 'POST' && parsedUrl.pathname === '/control/model/gate/wait') {
          const body = (await readJsonBody(request)) as { name?: string; timeoutMs?: number };
          if (!body.name) {
            sendJson(response, 400, { error: 'gate name required' });
            return;
          }
          const gate = getOrCreateGate(body.name);
          const entered = await Promise.race([
            gate.entered.promise.then(() => true),
            Bun.sleep(body.timeoutMs ?? 20_000).then(() => false),
          ]);
          sendJson(response, entered ? 200 : 504, {
            entered,
            aborted: gate.aborted,
            released: gate.releasedFlag,
          });
          return;
        }
        if (request.method === 'GET' && parsedUrl.pathname === '/control/model/gate/status') {
          const name = parsedUrl.searchParams.get('name');
          const gate = name ? gates.get(name) : undefined;
          sendJson(response, 200, {
            exists: Boolean(gate),
            entered: gate?.enteredFlag ?? false,
            released: gate?.releasedFlag ?? false,
            aborted: gate?.aborted ?? false,
          });
          return;
        }
        if (request.method === 'POST' && parsedUrl.pathname === '/control/model/gate/release') {
          const body = (await readJsonBody(request)) as { name?: string };
          if (!body.name) {
            sendJson(response, 400, { error: 'gate name required' });
            return;
          }
          const gate = getOrCreateGate(body.name);
          gate.releasedFlag = true;
          gate.release.resolve();
          sendJson(response, 200, { ok: true, aborted: gate.aborted });
          return;
        }
        if (request.method === 'POST' && parsedUrl.pathname === '/control/sessions/revoke-all') {
          const updated = await database!.pool.query(
            'UPDATE sessions SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL',
            [ownerId],
          );
          sendJson(response, 200, { revoked: updated.rowCount ?? 0 });
          return;
        }
        if (request.method === 'POST' && parsedUrl.pathname === '/control/workspace/reset') {
          const body = (await readJsonBody(request)) as { content?: string };
          await writeFile(join(docsRoot, 'memo.txt'), body.content ?? DEFAULT_MEMO_CONTENT, 'utf8');
          sendJson(response, 200, { ok: true });
          return;
        }
        if (request.method === 'GET' && parsedUrl.pathname === '/control/workspace/file') {
          const content = await readFile(join(docsRoot, 'memo.txt'), 'utf8');
          sendJson(response, 200, { content });
          return;
        }
        if (
          request.method === 'GET' &&
          parsedUrl.pathname === '/control/db/latest-document-approval'
        ) {
          const row = await database!.pool.query<{
            id: string;
            state: string;
            run_id: string;
            conversation_id: string;
          }>(
            `SELECT id, state, run_id, conversation_id
               FROM document_approvals
              WHERE owner_id = $1
              ORDER BY created_at DESC
              LIMIT 1`,
            [ownerId],
          );
          sendJson(response, 200, { approval: row.rows[0] ?? null });
          return;
        }
        if (request.method === 'GET' && parsedUrl.pathname.startsWith('/control/db/task/')) {
          const taskId = parsedUrl.pathname.slice('/control/db/task/'.length);
          const row = await database!.pool.query<{ id: string; state: string; wall_time: string }>(
            'SELECT id, state, wall_time FROM tasks WHERE owner_id = $1 AND id = $2',
            [ownerId, taskId],
          );
          sendJson(response, 200, { task: row.rows[0] ?? null });
          return;
        }
        if (request.method === 'GET' && parsedUrl.pathname.startsWith('/control/db/run/')) {
          const runId = parsedUrl.pathname.slice('/control/db/run/'.length);
          const row = await database!.pool.query<{
            id: string;
            status: string;
            conversation_id: string;
          }>('SELECT id, status, conversation_id FROM agent_runs WHERE owner_id = $1 AND id = $2', [
            ownerId,
            runId,
          ]);
          sendJson(response, 200, { run: row.rows[0] ?? null });
          return;
        }
        if (request.method === 'GET' && parsedUrl.pathname === '/control/db/latest-run') {
          const row = await database!.pool.query<{
            id: string;
            status: string;
            conversation_id: string;
          }>(
            `SELECT id, status, conversation_id
               FROM agent_runs
              WHERE owner_id = $1
              ORDER BY created_at DESC
              LIMIT 1`,
            [ownerId],
          );
          sendJson(response, 200, { run: row.rows[0] ?? null });
          return;
        }
        sendJson(response, 404, { error: 'unknown control endpoint' });
      } catch (error) {
        console.error('[web-e2e-host:control]', error);
        sendJson(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    const { origin: controlUrl } = await lifecycle.runInitStep(() =>
      listenLoopback(controlServer!),
    );
    if (lifecycle.isShutdownRequested()) throw new StartupAbortedError();
    startupReady = true;
    process.stdout.write(`${JSON.stringify({ controlUrl, webUrl, apiUrl })}\n`);
  } catch (error) {
    if (!(error instanceof StartupAbortedError)) {
      console.error('[web-e2e-host] startup failed:', error);
    }
    try {
      await lifecycle.shutdown();
    } catch (cleanupError) {
      console.error('[web-e2e-host] cleanup after startup failure also failed:', cleanupError);
    }
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
