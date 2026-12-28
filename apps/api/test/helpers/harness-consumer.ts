import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  ApprovalDetailSchema,
  DocumentApprovalActionResultSchema,
  DocumentApprovalDetailSchema,
  DocumentApprovalReceiptSchema,
  EnvelopeSchema,
  RunViewSchema,
  TrustedExecutionContextSchema,
  workspaceResultSchema,
} from '@along/contracts';
import {
  HarnessApprovalDecisionSchema,
  HarnessModelMessageSchema,
  HarnessObservationSchema,
} from '../../src/platform/harness-contracts';
import type {
  DocumentApprovalActionResult,
  DocumentApprovalDetail,
  RunView,
} from '@along/contracts';
import type { HarnessModelReply } from '../../src/platform/harness-contracts';
import { ThreadEventSchema } from '@along/stream-protocol';
import type { ThreadEvent } from '@along/stream-protocol';
import { handleRequest } from './http-app.js';
import { ApplicationError } from '../../src/platform/errors.js';
import { confirmApproval, rejectApproval } from '../../src/features/approvals/reminder/confirm.js';
import type { ConfirmResult, RejectResult } from '../../src/features/approvals/reminder/confirm.js';
import { getApprovalDetail } from '../../src/features/approvals/reminder/service.js';
import { getDocumentApprovalDetail } from '../../src/features/approvals/public.js';
import { readRunDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import {
  confirmDocumentApproval,
  rejectDocumentApproval,
} from '../../src/agent/run/approvals/document-decision.js';
import { requestCancel, type CancelResult } from '../../src/features/tasks/public.js';
import { executeRun } from '../../src/agent/run/execute-turn.js';
import { getConversationDetail } from '../../src/features/conversations/history/conversation-detail.js';
import {
  cancelConversationRun,
  getRunView,
  resumeConversationRun,
} from '../../src/agent/run/run-actions.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import type {
  ConversationDeps,
  RunContext,
  StartResult,
} from '../../src/agent/execution/contracts.js';
import { createLocalFixtureModelTransport } from './local-fixture-model.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { measureSdkContext } from '../../src/features/model-providers/public.js';
import { configureTestModel } from './model-selection.js';
import { futureShanghaiWallTarget } from './future-wall-time.js';
import { createFixtureConversation } from './bot-conversation.js';
import { seedAdmittedSession as seedSession } from '../integration/setup.js';
import type { SeededSession } from '../../src/features/identity/session/seed.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createIntegrationDatabase } from '../integration/setup.js';
import type { IntegrationDatabase } from '../integration/setup.js';

type HarnessModelMessage = z.infer<typeof HarnessModelMessageSchema>;

// Inspect typed data delivered to the model, not the runtime's explanatory prompt wording.
export function findModelObservation<T>(
  messages: readonly HarnessModelMessage[],
  schema: z.ZodType<T>,
): T | undefined {
  for (const message of messages) {
    for (
      let offset = message.content.indexOf('{');
      offset >= 0;
      offset = message.content.indexOf('{', offset + 1)
    ) {
      let value: unknown;
      try {
        value = JSON.parse(message.content.slice(offset));
      } catch {
        continue;
      }
      const parsed = schema.safeParse(value);
      if (parsed.success) return parsed.data;
    }
  }
  return undefined;
}

// These small HTTP/SSE helpers are shared with the runtime integration suite.
export function frames(text: string): ThreadEvent[] {
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => ThreadEventSchema.parse(JSON.parse(line.slice(6))));
}

export function started(events: ThreadEvent[]) {
  const event = events.find((value) => value.type === 'thread.started');
  if (!event || event.type !== 'thread.started') throw new Error('missing started');
  return event.payload;
}

export function pending(events: ThreadEvent[]) {
  const event = events.find((value) => value.type === 'approval_required');
  if (!event || event.type !== 'approval_required') throw new Error('missing approval');
  return event.payload.approval_id;
}

export async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const value of req) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// A provider fixture emits the production streaming protocol, including explicit
// choice/call indexes, terminal reason, usage-only chunk and stream terminator.
export function sendModelSse(res: ServerResponse, reply: HarnessModelReply): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
  const { content, tool_calls: calls } = reply.message;
  if (content) {
    for (let offset = 0; offset < content.length;) {
      let end = Math.min(offset + 1000, content.length);
      if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1]!)) end--;
      chunk({
        choices: [
          { index: 0, delta: { content: content.slice(offset, end) }, finish_reason: null },
        ],
      });
      offset = end;
    }
  }
  if (calls.length) {
    chunk({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.id,
              type: call.type,
              function: { name: call.function.name, arguments: '' },
            })),
          },
          finish_reason: null,
        },
      ],
    });
    for (const [index, call] of calls.entries()) {
      for (const fragment of call.function.arguments.match(/.{1,16}/gsu) ?? []) {
        chunk({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index, function: { arguments: fragment } }] },
              finish_reason: null,
            },
          ],
        });
      }
    }
  }
  chunk({
    choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
  });
  if (reply.usage) chunk({ choices: [], usage: reply.usage });
  res.end('data: [DONE]\n\n');
}

export async function closeHarnessServer(server: Server): Promise<void> {
  const closed = Promise.withResolvers<void>();
  // Stop accepting connections before draining sockets, including keep-alive.
  server.close((error) => {
    if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING')
      closed.reject(error);
    else closed.resolve();
  });
  server.closeAllConnections();
  await closed.promise;
}

export async function listen(server: Server): Promise<string> {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  return `http://127.0.0.1:${address.port}`;
}

export type ConsumerMode = 'local' | 'http';
export type ModelCase = 'document' | 'reminder' | 'hold' | 'denied';
export interface ConsumerStream {
  context: RunContext | null;
  events: Promise<ThreadEvent[]>;
}
export interface ModelGate {
  started: PromiseWithResolvers<void>;
  closed: PromiseWithResolvers<boolean>;
  release: PromiseWithResolvers<void>;
}

const ModelBody = z.object({
  stream: z.literal(true),
  stream_options: z.object({ include_usage: z.literal(true) }),
  messages: z.array(HarnessModelMessageSchema),
});
const Confirmed = z.object({
  approval_id: z.string().uuid(),
  status: z.literal('consumed'),
  task_id: z.string().uuid(),
  duplicate: z.boolean(),
});
const Rejected = z.object({
  approval_id: z.string().uuid(),
  status: z.literal('rejected'),
  duplicate: z.boolean(),
});
const CancelledTask = z.object({
  task_id: z.string().uuid(),
  state: z.enum(['cancel_pending', 'cancelled']),
  duplicate: z.boolean(),
});
const Conversation = z.object({
  conversation_id: z.string().uuid(),
  events: z.array(ThreadEventSchema),
});
const ProposalObservation = z.object({
  kind: z.literal('document_approval'),
  approval: DocumentApprovalReceiptSchema,
});
// Short-horizon dynamic future target stays both strictly in the future and inside
// fixture-v1 tzdb coverage (through 2028-01-01) across year boundaries (e.g. 2026-12-31 / 2027-01-01).
export const FUTURE_REMINDER_TARGET = futureShanghaiWallTarget(new Date(), 7, 9, 20);
export const FUTURE_REMINDER_WALL_TIME = FUTURE_REMINDER_TARGET.wallTime;
export const FUTURE_REMINDER_UTC = FUTURE_REMINDER_TARGET.fireAtUtcSecond;

const CreatedReminderObservation = z.object({
  kind: z.literal('task_created'),
  task_id: z.string().uuid(),
});

function parseObservations(messages: readonly HarnessModelMessage[]) {
  const result: Array<{
    index: number;
    invocationId: string;
    toolId: string;
    status: string;
    payload: unknown;
  }> = [];
  for (const [index, message] of messages.entries()) {
    for (
      let offset = message.content.indexOf('{');
      offset >= 0;
      offset = message.content.indexOf('{', offset + 1)
    ) {
      try {
        const parsed = HarnessObservationSchema.safeParse(
          JSON.parse(message.content.slice(offset)),
        );
        if (parsed.success && parsed.data.view === 'full') {
          result.push({
            index,
            invocationId: parsed.data.invocation_id,
            toolId: parsed.data.tool_id,
            status: parsed.data.result.status,
            payload:
              parsed.data.result.status === 'ok'
                ? parsed.data.result.result
                : parsed.data.result.error,
          });
          break;
        }
      } catch {
        // Prose may contain braces before the JSON observation.
      }
    }
  }
  return result;
}

function toolReply(name: string, args: unknown): HarnessModelReply {
  return {
    message: {
      content: null,
      tool_calls: [
        {
          id: `provider-${randomUUID()}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    usage: { total_tokens: 5 },
  };
}

async function successful(response: Response): Promise<unknown> {
  if (!response.ok) {
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new Error('prewrite rejection incorrectly opened SSE');
    }
    const envelope = EnvelopeSchema.parse(await response.json());
    if (!envelope.error) throw new Error('missing typed HTTP error');
    if (envelope.error.request_id !== envelope.request_id) {
      throw new Error('HTTP error request identity mismatch');
    }
    throw new ApplicationError(
      envelope.code,
      envelope.error.code,
      envelope.error.message,
      envelope.error.details,
    );
  }
  const envelope = EnvelopeSchema.parse(await response.json());
  if (response.status !== 200 || envelope.code !== 0 || envelope.error !== null) {
    throw new Error('invalid successful HTTP envelope');
  }
  return envelope.data;
}

export class HarnessConsumer {
  readonly transcripts = new Map<string, HarnessModelMessage[][]>();
  readonly providerErrors: unknown[] = [];
  readonly gates = new Map<string, ModelGate>();
  readonly executions = new Set<Promise<unknown>>();
  readonly deps: ConversationDeps;
  model!: HarnessServices['model'];
  private server: Server | undefined;
  private modelServer: Server | undefined;
  private base = '';

  constructor(readonly database: IntegrationDatabase) {
    this.deps = { pool: database.pool, timeContext: loadTimeContext('fixture-v1') };
  }

  async initialize(): Promise<void> {
    if (!process.env.BETTER_AUTH_SECRET) throw new Error('BETTER_AUTH_SECRET is required');
    this.modelServer = createServer((req, res) => {
      void (async () => {
        const body = ModelBody.parse(await jsonBody(req));
        const original = body.messages.find((message) => message.content.includes('nativeCase:'));
        const marker = /nativeCase:([\w-]+):(\w+)/.exec(original?.content ?? '');
        if (!marker) throw new Error('missing fixture marker');
        const id = marker[1]!;
        const kind = marker[2]!;
        const calls = this.transcripts.get(id) ?? [];
        calls.push(body.messages);
        this.transcripts.set(id, calls);
        const gate = this.gates.get(id);
        if (kind === 'hold') {
          if (!gate) throw new Error('missing held provider');
          res.once('close', () => gate.closed.resolve(!res.writableEnded && res.destroyed));
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(': provider waiting\n\n', () => gate.started.resolve());
          return;
        }
        const obs = parseObservations(body.messages);
        if (kind === 'reminder') {
          const created = obs.find(
            (item) =>
              item.toolId === 'create_reminder' &&
              item.status === 'ok' &&
              CreatedReminderObservation.safeParse(item.payload).success,
          );
          if (!created) {
            sendModelSse(
              res,
              toolReply('create_reminder', {
                raw_time_text: FUTURE_REMINDER_WALL_TIME,
                note: `native-${id}`,
                occurrence: 'once',
              }),
            );
            return;
          }
          const task = CreatedReminderObservation.parse(created.payload);
          sendModelSse(
            res,
            toolReply('finish_goal', {
              status: 'completed',
              outcomes: [
                {
                  description: `已记录提醒 task:${task.task_id}`,
                  status: 'achieved',
                  receipt_refs: [created.invocationId],
                },
              ],
              clarification: null,
              answer: `记录结果 task:${task.task_id}`,
            }),
          );
          return;
        }
        if (kind === 'denied') {
          if (calls.length === 1) {
            sendModelSse(res, toolReply('get_user_prefs', { owner_id: randomUUID() }));
            return;
          }
          if (calls.length === 2) {
            // Attempt another business tool after hard denial; runtime must block it.
            sendModelSse(res, toolReply('get_user_prefs', {}));
            return;
          }
          sendModelSse(
            res,
            toolReply('finish_goal', {
              status: 'blocked',
              outcomes: [
                {
                  description: 'Tool invocation was rejected',
                  status: 'blocked',
                  receipt_refs: [],
                },
              ],
              clarification: null,
              answer: '工具调用被拒绝。',
            }),
          );
          return;
        }
        if (kind === 'document') {
          const trusted = findModelObservation(body.messages, TrustedExecutionContextSchema);
          const workspaceId = trusted?.workspaces[0]?.workspace_id;
          if (!workspaceId) throw new Error('missing delegated workspace in trusted context');
          const reads = obs.filter(
            (item) =>
              item.toolId === 'workspace_read' &&
              item.status === 'ok' &&
              workspaceResultSchema.safeParse(item.payload).success &&
              workspaceResultSchema.parse(item.payload).kind === 'read',
          );
          const proposal = obs.find(
            (item) =>
              item.toolId === 'workspace_propose_replace' &&
              item.status === 'ok' &&
              ProposalObservation.safeParse(item.payload).success,
          );
          if (!reads.length) {
            sendModelSse(
              res,
              toolReply('workspace_read', { workspace_id: workspaceId, path: 'brief.md' }),
            );
            return;
          }
          if (!proposal) {
            sendModelSse(
              res,
              toolReply('workspace_propose_replace', {
                read_invocation_id: reads[0]!.invocationId,
                change: {
                  kind: 'literal',
                  old_text: 'PENDING',
                  new_text: `APPROVED-${id}`,
                },
              }),
            );
            return;
          }
          const decision = findModelObservation(body.messages, HarnessApprovalDecisionSchema);
          const applied = obs.find(
            (item) =>
              item.toolId === 'workspace_apply_replace' &&
              item.status === 'ok' &&
              workspaceResultSchema.safeParse(item.payload).success &&
              workspaceResultSchema.parse(item.payload).kind === 'applied',
          );
          // Synchronize on the first resumed request before applying the edit.
          if (gate && !applied) {
            gate.started.resolve();
            await gate.release.promise;
          }
          if (!decision || decision.kind !== 'document' || decision.status !== 'approved') {
            throw new Error('missing approved document decision');
          }
          if (!applied) {
            sendModelSse(
              res,
              toolReply('workspace_apply_replace', { approval_id: decision.approval_id }),
            );
            return;
          }
          const freshRead = reads.find((item) => item.index > applied.index);
          if (!freshRead) {
            sendModelSse(
              res,
              toolReply('workspace_read', { workspace_id: workspaceId, path: 'brief.md' }),
            );
            return;
          }
          const parsedRead = workspaceResultSchema.parse(freshRead.payload);
          if (parsedRead.kind !== 'read') throw new Error('expected read payload');
          sendModelSse(
            res,
            toolReply('finish_goal', {
              status: 'completed',
              outcomes: [
                {
                  description: 'Updated and independently verified brief.md',
                  status: 'achieved',
                  receipt_refs: [applied.invocationId, freshRead.invocationId],
                },
              ],
              clarification: null,
              answer: `已更新并回读 ${parsedRead.version}`,
            }),
          );
          return;
        }
        throw new Error(`unknown fixture kind: ${kind}`);
      })().catch((error: unknown) => {
        this.providerErrors.push(error);
        if (!res.headersSent) res.writeHead(500);
        res.end('fixture provider failed');
      });
    });
    const modelBase = await listen(this.modelServer);
    this.deps.harness = {
      maxIterations: 8,
      maxTokens: 8000,
      contextPolicy: createContextPolicy({ completionCap: 1024, model: 'fixture-transport-only' }),
    };
    this.model = createLocalFixtureModelTransport({
      baseUrl: `${modelBase}/v1`,
      model: 'fixture-transport-only',
    });
    // Test-only controlled provider seam: exercises runtime authority, not SDK
    // encoding, outbound-policy enforcement, or real provider acceptance.
    this.deps.modelTransport = async () => ({
      model: this.model,
      measure: measureSdkContext,
    });
    this.server = createServer((req, res) => {
      void handleRequest(req, res, {
        pool: this.database.pool,
        tzdbVersion: 'fixture-v1',
        harness: this.deps.harness,
        modelTransport: this.deps.modelTransport,
      }).catch(() => res.destroy());
    });
    this.base = await listen(this.server);
  }

  async actor(mode: ConsumerMode): Promise<HarnessActor> {
    const session = await seedSession(this.database.pool, { timezoneId: 'Europe/London' });
    const model = this.deps.harness!.contextPolicy.model_binding.model;
    await configureTestModel(this.database.pool, session.userId, model);
    return new HarnessActor(this, mode, session);
  }

  gate(id: string): ModelGate {
    const gate = {
      started: Promise.withResolvers<void>(),
      closed: Promise.withResolvers<boolean>(),
      release: Promise.withResolvers<void>(),
    };
    this.gates.set(id, gate);
    return gate;
  }

  input(id: string, kind: ModelCase, workspaceIds?: string[]) {
    return {
      execution: 'harness',
      authorization_revision: 'delegation/1',
      raw_text: `nativeCase:${id}:${kind} ${FUTURE_REMINDER_WALL_TIME}`,
      confirmed_timezone: 'Asia/Shanghai',
      ...(workspaceIds ? { workspace_ids: workspaceIds } : {}),
      idempotency_key: randomUUID(),
    } as const;
  }

  request(actor: HarnessActor, path: string, body?: unknown, csrf = true): Promise<Response> {
    return fetch(`${this.base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        cookie: `better-auth.session_token=${actor.session.token}`,
        ...(csrf ? { 'x-csrf-token': actor.session.csrfToken } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.executions.add(work);
    void work.finally(() => this.executions.delete(work)).catch(() => {});
    return work;
  }

  // Full durable rows, not counts: replay cannot replace an ID, advance a
  // checkpoint, append an audit row or mutate a state while preserving totals.
  async facts(ownerId: string): Promise<Record<string, unknown[]>> {
    const facts: Record<string, unknown[]> = {};
    for (const table of [
      'conversations',
      'messages',
      'agent_runs',
      'run_attempts',
      'run_checkpoints',
      'conversation_idempotency',
      'harness_resumes',
      'harness_cancellations',
      'tool_invocations',
      'tool_calls',
      'approvals',
      'document_approvals',
      'document_approval_decisions',
      'tasks',
      'task_events',
      'outbox',
    ]) {
      facts[table] = (
        await this.database.pool.query<{ fact: unknown }>(
          `SELECT to_jsonb(t) AS fact FROM ${table} t WHERE owner_id=$1 ORDER BY to_jsonb(t)::text`,
          [ownerId],
        )
      ).rows.map((row) => row.fact);
    }
    return facts;
  }

  async close(): Promise<void> {
    try {
      const active = await this.database.pool.query<{
        owner_id: string;
        conversation_id: string;
        id: string;
      }>("SELECT owner_id,conversation_id,id FROM agent_runs WHERE status='running'");
      for (const run of active.rows) {
        await cancelConversationRun(
          this.deps,
          run.owner_id,
          run.conversation_id,
          run.id,
          randomUUID(),
          { idempotency_key: randomUUID(), reason: 'fixture_cleanup' },
        );
      }
      for (const gate of this.gates.values()) gate.release.resolve();
      await Promise.allSettled([...this.executions]);
    } finally {
      for (const running of [this.server, this.modelServer]) {
        if (running) await closeHarnessServer(running);
      }
      await this.database.close();
    }
  }
}

export class HarnessActor {
  constructor(
    readonly fixture: HarnessConsumer,
    readonly mode: ConsumerMode,
    readonly session: SeededSession,
  ) {}

  get ownerId(): string {
    return this.session.userId;
  }

  private execute(start: StartResult): ConsumerStream {
    const events: ThreadEvent[] = [];
    const work = start.replay
      ? Promise.resolve(start.replay)
      : (async () => {
          if (!start.context) throw new Error('missing executable context');
          await executeRun(this.fixture.deps, start.context, async (event) => {
            events.push(ThreadEventSchema.parse(event));
            return true;
          });
          return events;
        })();
    return { context: start.context, events: this.fixture.track(work) };
  }

  private async stream(response: Response): Promise<ConsumerStream> {
    if (!response.ok) {
      await successful(response);
      throw new Error('unreachable successful error response');
    }
    if (response.status !== 200) throw new Error('invalid SSE response status');
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new Error('missing SSE response');
    }
    return {
      context: null,
      events: this.fixture.track(response.text().then(frames)),
    };
  }

  createConversation(): Promise<string> {
    return createFixtureConversation(this.fixture.database.pool, this.ownerId);
  }

  async createMessage<T extends object>(body: T): Promise<T & { conversation_id: string }> {
    return { ...body, conversation_id: await this.createConversation() };
  }

  async message(body: unknown): Promise<ConsumerStream> {
    if (this.mode === 'http') {
      return this.stream(await this.fixture.request(this, '/api/v1/conversations/messages', body));
    }
    return this.execute(
      await startConversationRun(this.fixture.deps, this.ownerId, randomUUID(), body, null),
    );
  }

  async resume(cid: string, rid: string, body: unknown): Promise<ConsumerStream> {
    if (this.mode === 'http') {
      return this.stream(
        await this.fixture.request(
          this,
          `/api/v1/conversations/${cid}/runs/${rid}/actions/resume`,
          body,
        ),
      );
    }
    return this.execute(
      await resumeConversationRun(this.fixture.deps, this.ownerId, cid, rid, randomUUID(), body),
    );
  }

  async cancel(cid: string, rid: string, body: unknown): Promise<RunView> {
    if (this.mode === 'local') {
      return cancelConversationRun(this.fixture.deps, this.ownerId, cid, rid, randomUUID(), body);
    }
    return RunViewSchema.parse(
      await successful(
        await this.fixture.request(
          this,
          `/api/v1/conversations/${cid}/runs/${rid}/actions/cancel`,
          body,
        ),
      ),
    );
  }

  async view(cid: string, rid: string): Promise<RunView> {
    if (this.mode === 'local') return getRunView(this.fixture.deps, this.ownerId, cid, rid);
    return RunViewSchema.parse(
      await successful(
        await this.fixture.request(this, `/api/v1/conversations/${cid}/runs/${rid}`),
      ),
    );
  }

  async history(cid: string): Promise<ThreadEvent[]> {
    if (this.mode === 'local') {
      return (await getConversationDetail(this.fixture.deps, this.ownerId, cid, {})).events;
    }
    return Conversation.parse(
      await successful(await this.fixture.request(this, `/api/v1/conversations/${cid}`)),
    ).events;
  }

  async confirm(approvalId: string, idempotencyKey = randomUUID()): Promise<ConfirmResult> {
    const detail = ApprovalDetailSchema.parse(
      this.mode === 'local'
        ? (await getApprovalDetail(this.fixture.deps, this.ownerId, approvalId)).detail
        : await successful(await this.fixture.request(this, `/api/v1/approvals/${approvalId}`)),
    );
    const body = {
      presentation_hash: detail.presentation_hash,
      seen_content: detail.echo_text,
      idempotency_key: idempotencyKey,
    };
    if (this.mode === 'local') {
      return confirmApproval(this.fixture.deps, this.ownerId, approvalId, body);
    }
    return Confirmed.parse(
      await successful(
        await this.fixture.request(this, `/api/v1/approvals/${approvalId}/actions/confirm`, body),
      ),
    );
  }

  async reject(approvalId: string, idempotencyKey = randomUUID()): Promise<RejectResult> {
    const body = { idempotency_key: idempotencyKey, reason: 'do not create' };
    if (this.mode === 'local') {
      return rejectApproval(this.fixture.deps, this.ownerId, approvalId, body);
    }
    return Rejected.parse(
      await successful(
        await this.fixture.request(this, `/api/v1/approvals/${approvalId}/actions/reject`, body),
      ),
    );
  }

  async cancelTask(taskId: string, idempotencyKey = randomUUID()): Promise<CancelResult> {
    const body = { idempotency_key: idempotencyKey };
    if (this.mode === 'local') {
      return requestCancel(this.fixture.deps, this.ownerId, taskId, body);
    }
    return CancelledTask.parse(
      await successful(
        await this.fixture.request(this, `/api/v1/tasks/${taskId}/actions/cancel`, body),
      ),
    );
  }

  async documentDetail(approvalId: string): Promise<DocumentApprovalDetail> {
    if (this.mode === 'local') {
      return DocumentApprovalDetailSchema.parse(
        await getDocumentApprovalDetail(
          this.fixture.database.pool,
          this.ownerId,
          approvalId,
          readRunDocumentEvidence,
        ),
      );
    }
    return DocumentApprovalDetailSchema.parse(
      await successful(
        await this.fixture.request(this, `/api/v1/document-approvals/${approvalId}`),
      ),
    );
  }

  async confirmDocument(
    approvalId: string,
    idempotencyKey = randomUUID(),
  ): Promise<DocumentApprovalActionResult> {
    const detail = await this.documentDetail(approvalId);
    const body = {
      presentation_hash: detail.presentation_hash,
      seen_content: detail.preview.body,
      idempotency_key: idempotencyKey,
    };
    if (this.mode === 'local') {
      return confirmDocumentApproval(this.fixture.deps, this.ownerId, approvalId, body);
    }
    return DocumentApprovalActionResultSchema.parse(
      await successful(
        await this.fixture.request(
          this,
          `/api/v1/document-approvals/${approvalId}/actions/confirm`,
          body,
        ),
      ),
    );
  }

  async rejectDocument(
    approvalId: string,
    idempotencyKey = randomUUID(),
  ): Promise<DocumentApprovalActionResult> {
    const body = { idempotency_key: idempotencyKey, reason: 'do not write' };
    if (this.mode === 'local') {
      return rejectDocumentApproval(this.fixture.deps, this.ownerId, approvalId, body);
    }
    return DocumentApprovalActionResultSchema.parse(
      await successful(
        await this.fixture.request(
          this,
          `/api/v1/document-approvals/${approvalId}/actions/reject`,
          body,
        ),
      ),
    );
  }
}

export async function createHarnessConsumer(): Promise<HarnessConsumer> {
  const consumer = new HarnessConsumer(await createIntegrationDatabase());
  try {
    await consumer.initialize();
    return consumer;
  } catch (error) {
    await consumer.close();
    throw error;
  }
}
