import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { allowsParallelReads } from '../../src/agent/tools/parallel-reads.js';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { DocumentApprovalReceiptSchema, workspaceResultSchema } from '@along/contracts';
import {
  HarnessModelMessageSchema,
  HarnessObservationSchema,
} from '../../src/platform/harness-contracts';
import type { WorkspaceResult } from '@along/contracts';
import type { HarnessModelReply } from '../../src/platform/harness-contracts';
import { createLocalFixtureModelTransport } from '../helpers/local-fixture-model.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import type { WorkspaceRegistration } from '../../src/features/workspaces/public.js';
import {
  closeHarnessServer,
  createHarnessConsumer,
  jsonBody,
  listen,
  started,
  sendModelSse,
} from '../helpers/harness-consumer.js';
import type { ConsumerMode, HarnessConsumer } from '../helpers/harness-consumer.js';

type ModelMessage = z.infer<typeof HarnessModelMessageSchema>;
type Proposal = {
  kind: 'document_approval';
  approval: z.infer<typeof DocumentApprovalReceiptSchema>;
};
interface Observation {
  invocationId: string;
  result: WorkspaceResult | Proposal;
  index: number;
}
interface Scenario {
  id: string;
  workspaceId: string;
  root: string;
  source: string;
  initial: string;
  requests: ModelMessage[][];
  omitReadBack: boolean;
  delegated?: boolean;
  create?: boolean;
  noWorkspace?: boolean;
  conflict?: boolean;
  conflictInjected?: boolean;
  fullRewrite?: boolean;
  invalidLiteral?: boolean;
  omitGoalReadRefOnce?: boolean;
  splitGoalReadRef?: boolean;
  offeredTools?: string[][];
  parallelReads?: string[];
}
const ModelBody = z.object({
  messages: z.array(HarnessModelMessageSchema),
  stream: z.literal(true),
  stream_options: z.object({ include_usage: z.literal(true) }),
  parallel_tool_calls: z.boolean(),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
});
const ToolObservation = z.object({
  invocation_id: z.string().uuid(),
  result: z.object({ status: z.literal('ok'), result: z.unknown() }),
});
const LiveOutcome = z.object({
  invocationId: z.string().uuid(),
  status: z.literal('ok'),
  result: z.unknown(),
});
const ProposalSchema = z.object({
  kind: z.literal('document_approval'),
  approval: DocumentApprovalReceiptSchema,
});
const ModelObservation = ToolObservation.or(LiveOutcome);
const WorkspaceObservationPayload = workspaceResultSchema.or(ProposalSchema);
const scenarios = new Map<string, Scenario>();
const registrations: WorkspaceRegistration[] = [];
const modelErrors: unknown[] = [];
let fixture: HarnessConsumer;
let modelServer: Server;

function values(messages: readonly ModelMessage[]): unknown[] {
  const result: unknown[] = [];
  for (const message of messages) {
    for (
      let offset = message.content.indexOf('{');
      offset >= 0;
      offset = message.content.indexOf('{', offset + 1)
    ) {
      try {
        result.push(JSON.parse(message.content.slice(offset)));
        break;
      } catch {
        // Prose may contain brace examples before the actual JSON observation.
      }
    }
  }
  return result;
}

function latest<T>(items: readonly T[], predicate: (value: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const value = items[index]!;
    if (predicate(value)) return value;
  }
  return undefined;
}

function observations(data: readonly unknown[]): Observation[] {
  const result: Observation[] = [];
  for (const [index, value] of data.entries()) {
    const envelope = ModelObservation.safeParse(value);
    if (!envelope.success) continue;
    const current = envelope.data;
    let invocationId: string;
    let raw: unknown;
    if ('invocation_id' in current) {
      invocationId = current.invocation_id;
      raw = current.result.result;
    } else {
      invocationId = current.invocationId;
      raw = current.result;
    }
    const payload = WorkspaceObservationPayload.safeParse(raw);
    if (payload.success) result.push({ invocationId, result: payload.data, index });
  }
  return result;
}

function tool(name: string, args: Record<string, unknown>): HarnessModelReply {
  return {
    message: {
      content: '正在依据已读取资料核对文档；保存前会请求批准。',
      tool_calls: [
        {
          id: randomUUID(),
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    usage: { total_tokens: 5 },
  };
}

async function delegatedReply(
  messages: ModelMessage[],
  scenario: Scenario,
): Promise<HarnessModelReply> {
  const accepted = observations(values(messages));
  if (scenario.noWorkspace) {
    return tool('finish_goal', {
      status: 'completed',
      outcomes: [
        { description: 'No workspace was available', status: 'achieved', receipt_refs: [] },
      ],
      clarification: null,
      answer: 'No managed workspace is available.',
    });
  }
  const workspace_id = scenario.workspaceId;
  if (scenario.create) {
    const created = latest(accepted, (value) => value.result.kind === 'create_applied');
    if (!created)
      return tool('workspace_create', {
        workspace_id,
        output_directory: '',
        filename: 'created.txt',
        content: 'Created through native and MCP.\n',
      });
    const fresh = latest(
      accepted,
      (value) => value.index > created.index && value.result.kind === 'read',
    );
    if (!fresh) return tool('workspace_read', { workspace_id, path: 'created.txt' });
    return tool('finish_goal', {
      status: 'completed',
      outcomes: [
        {
          description: 'Created and independently verified the file',
          status: 'achieved',
          receipt_refs: [created.invocationId, fresh.invocationId],
        },
      ],
      clarification: null,
      answer: 'Created and verified the file.',
    });
  }
  if (!latest(accepted, (value) => value.result.kind === 'list')) {
    return tool('workspace_list', { workspace_id, path: '' });
  }
  const search = latest(accepted, (value) => value.result.kind === 'search');
  if (!search || search.result.kind !== 'search') {
    return tool('workspace_grep', { workspace_id, path: 'sources', literal: 'Decision' });
  }
  const sourcePath = search.result.matches[0]?.path;
  if (!sourcePath) throw new Error('real MCP search did not expose the authorized source');
  const source = latest(
    accepted,
    (value) => value.result.kind === 'read' && value.result.path === sourcePath,
  );
  if (!source || source.result.kind !== 'read')
    return tool('workspace_read', { workspace_id, path: sourcePath });
  const target = latest(
    accepted,
    (value) => value.result.kind === 'read' && value.result.path === 'brief.md',
  );
  if (!target || target.result.kind !== 'read')
    return tool('workspace_read', { workspace_id, path: 'brief.md' });
  const operationError = latest(accepted, (value) => value.result.kind === 'operation_error');
  if (operationError) {
    return tool('finish_goal', {
      status: 'blocked',
      outcomes: [
        {
          description: 'The requested edit could not be compiled',
          status: 'blocked',
          receipt_refs: [],
        },
      ],
      clarification: null,
      answer: 'The file was not changed.',
    });
  }
  const edit = latest(
    accepted,
    (value) => value.result.kind === 'edit_applied' || value.result.kind === 'edit_conflict',
  );
  if (edit?.result.kind === 'edit_conflict' && target.index < edit.index) {
    return tool('workspace_read', { workspace_id, path: 'brief.md' });
  }
  if (!edit || edit.result.kind === 'edit_conflict') {
    if (scenario.conflict && !scenario.conflictInjected) {
      scenario.conflictInjected = true;
      await writeFile(join(scenario.root, 'brief.md'), `External header\r\n${scenario.initial}`);
    }
    return tool('workspace_replace', {
      read_invocation_id: target.invocationId,
      change: scenario.fullRewrite
        ? { kind: 'full', new_content: `Rewritten: ${source.result.content.trim()}\r\n` }
        : {
            kind: 'literal',
            old_text: scenario.invalidLiteral ? 'ABSENT' : 'PENDING',
            new_text: `Summary: ${source.result.content.trim()}`,
          },
    });
  }
  if (edit.result.kind !== 'edit_applied') throw new Error('unexpected delegated edit');
  if (!scenario.omitReadBack && target.index < edit.index) {
    return tool('workspace_read', { workspace_id, path: 'brief.md' });
  }
  if (scenario.splitGoalReadRef) {
    return tool('finish_goal', {
      status: 'completed',
      outcomes: [
        {
          description: 'The document was saved',
          status: 'achieved',
          receipt_refs: [edit.invocationId],
        },
        {
          description: 'The saved document was independently verified',
          status: 'achieved',
          receipt_refs: [target.invocationId],
        },
      ],
      clarification: null,
      answer: 'Saved and verified the document.',
    });
  }
  return tool('finish_goal', {
    status: 'completed',
    outcomes: [
      {
        description: 'The document was saved and independently verified',
        status: 'achieved',
        receipt_refs:
          scenario.omitReadBack ||
          (scenario.omitGoalReadRefOnce &&
            !messages.some((message) =>
              message.content.includes('goal omits the fresh document read'),
            ))
            ? [edit.invocationId]
            : [edit.invocationId, target.invocationId],
      },
    ],
    clarification: null,
    answer: 'Saved the document.',
  });
}

beforeAll(async () => {
  fixture = await createHarnessConsumer();
  modelServer = createServer((req, res) => {
    void (async () => {
      const body = ModelBody.parse(await jsonBody(req));
      const original = body.messages.find((value) => value.content.includes('workspaceCase:'));
      const marker = /workspaceCase:([\w-]+)/.exec(original?.content ?? '');
      const scenario = marker ? scenarios.get(marker[1]!) : undefined;
      if (!scenario) throw new Error('missing workspace fixture identity');
      scenario.requests.push(body.messages);
      scenario.offeredTools ??= [];
      const names = body.tools.map((entry) => entry.function.name);
      scenario.offeredTools.push(names);
      expect(body.parallel_tool_calls).toBe(allowsParallelReads(names));
      if (scenario.parallelReads) {
        if (scenario.requests.length === 1) {
          expect(body.parallel_tool_calls).toBe(true);
          const batch = tool('workspace_read', {
            workspace_id: scenario.workspaceId,
            path: 'sources/deadline.md',
          });
          batch.message.content = null;
          batch.message.tool_calls.push(
            ...tool('workspace_grep', {
              workspace_id: scenario.workspaceId,
              path: 'sources',
              literal: 'Decision',
            }).message.tool_calls,
            ...tool('list_tasks', {}).message.tool_calls,
            ...tool('list_recurring_reminders', {}).message.tool_calls,
          );
          scenario.parallelReads.push(...batch.message.tool_calls.map(({ id }) => id));
          sendModelSse(res, batch);
          return;
        }
        expect(scenario.requests).toHaveLength(2);
        const assistant = body.messages.findIndex((message) => 'tool_calls' in message);
        expect(assistant).toBeGreaterThanOrEqual(0);
        expect(body.messages[assistant]).toMatchObject({
          tool_calls: scenario.parallelReads.map((id) => expect.objectContaining({ id })),
        });
        const observations = body.messages.slice(assistant + 1, assistant + 5).map((message, i) => {
          if (message.role !== 'tool') throw new Error('missing batch result');
          expect(message.tool_call_id).toBe(scenario.parallelReads![i]);
          const result = HarnessObservationSchema.parse(JSON.parse(message.content));
          if (result.view !== 'full' || result.result.status !== 'ok')
            throw new Error('missing successful full observation');
          return result;
        });
        expect(observations.map(({ tool_id }) => tool_id)).toEqual([
          'workspace_read',
          'workspace_grep',
          'list_tasks',
          'list_recurring_reminders',
        ]);
        expect(observations[3]!.result).toMatchObject({
          result: { kind: 'recurring_reminders_listed', items: [] },
        });
        expect(observations[0]!.result).toMatchObject({
          result: { kind: 'read', content: scenario.source },
        });
        expect(observations[1]!.result).toMatchObject({
          result: {
            kind: 'search',
            matches: [expect.objectContaining({ path: 'sources/deadline.md' })],
          },
        });
        sendModelSse(
          res,
          tool('finish_goal', {
            status: 'completed',
            outcomes: [
              {
                description: 'Read the source and task list',
                status: 'achieved',
                receipt_refs: observations.map(({ invocation_id }) => invocation_id),
              },
            ],
            clarification: null,
            answer: 'Read the source and task list.',
          }),
        );
        return;
      }
      sendModelSse(res, await delegatedReply(body.messages, scenario));
    })().catch((error: unknown) => {
      modelErrors.push(error);
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { message: 'workspace fixture rejected invalid observation' } }),
      );
    });
  });
  const base = await listen(modelServer);
  if (!fixture.deps.harness) throw new Error('production native fixture unavailable');
  fixture.deps.harness = {
    ...fixture.deps.harness,
    maxIterations: 24,
    maxTokens: 64000,
    contextPolicy: createContextPolicy({
      completionCap: 1024,
      model: 'controlled-workspace-consumer',
    }),
  };
  fixture.model = createLocalFixtureModelTransport({
    baseUrl: `${base}/v1`,
    model: 'controlled-workspace-consumer',
  });
}, 30_000);

afterAll(async () => {
  try {
    await fixture?.close();
  } finally {
    if (modelServer) await closeHarnessServer(modelServer);
    await configureWorkspaceRegistry([]);
    await Promise.all(
      [...scenarios.values()].map((value) => rm(value.root, { recursive: true, force: true })),
    );
  }
  expect(modelErrors).toEqual([]);
  expect(fixture?.providerErrors ?? []).toEqual([]);
}, 30_000);

async function setup(mode: ConsumerMode, conflict: boolean) {
  const actor = await fixture.actor(mode);
  const root = await mkdtemp(join(tmpdir(), 'along-d8-workspace-'));
  await mkdir(join(root, 'sources'), { mode: 0o700 });
  const scenario: Scenario = {
    id: randomUUID(),
    workspaceId: randomUUID(),
    root,
    source: conflict
      ? 'Decision 2027-06-19: use revision C.\r\n'
      : 'Decision 2027-06-18: use revision B.\r\n',
    initial: '\uFEFFHeading\r\nPENDING\r\n  Untouched  \r\n',
    requests: [],
    omitReadBack: false,
  };
  scenarios.set(scenario.id, scenario);
  await writeFile(join(root, 'sources/deadline.md'), scenario.source, { mode: 0o600 });
  await writeFile(join(root, 'brief.md'), scenario.initial, { mode: 0o600 });
  registrations.push({
    workspace_id: scenario.workspaceId,
    label: 'Managed brief',
    owner_id: actor.ownerId,
    root,
    readable_paths: ['brief.md', 'sources/deadline.md'],
    writable_paths: ['brief.md'],
    output_directories: [''],
  });
  await configureWorkspaceRegistry(registrations);
  const body = {
    conversation_id: await actor.createConversation(),
    execution: 'harness',
    authorization_revision: 'delegation/1',
    raw_text: `workspaceCase:${scenario.id} Find the decision and update the existing brief, preserving other bytes; independently read it back.`,
    idempotency_key: randomUUID(),
  };
  return { actor, scenario, body };
}

async function documentFacts(ownerId: string) {
  const facts = await fixture.facts(ownerId);
  for (const table of ['document_approvals', 'document_approval_decisions']) {
    facts[table] = (
      await fixture.database.pool.query<{ fact: unknown }>(
        `SELECT to_jsonb(t) AS fact FROM ${table} t WHERE owner_id=$1 ORDER BY to_jsonb(t)::text`,
        [ownerId],
      )
    ).rows.map((row) => row.fact);
  }
  return facts;
}

async function setupDelegated(mode: ConsumerMode) {
  const { actor, scenario, body } = await setup(mode, false);
  scenario.delegated = true;
  return { actor, scenario, body };
}

for (const mode of ['local', 'http'] as const) {
  test(`D8.parallel-read.${mode}`, async () => {
    const { actor, scenario, body } = await setupDelegated(mode);
    scenario.parallelReads = [];
    body.raw_text = `workspaceCase:${scenario.id} Read the dated source, find Decision in the sources directory, and list my tasks and recurring reminders.`;
    const events = await (await actor.message(body)).events;
    expect(events.filter((event) => event.type === 'thread.failed')).toEqual([]);
    const completed = events.filter((event) => event.type === 'thread.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]!.payload).toMatchObject({ usage: { iterations: 2, tokens: 10 } });
    const run = started(events);
    const { rows } = await fixture.database.pool.query(
      `SELECT call_key, tool_id, state, outcome_kind FROM tool_invocations
       WHERE run_id=$1 ORDER BY call_key`,
      [run.run_id],
    );
    expect(rows).toEqual(
      ['workspace_read', 'workspace_grep', 'list_tasks', 'list_recurring_reminders'].map(
        (tool_id, index) => ({
          call_key: `harness/${index + 1}`,
          tool_id,
          state: 'completed',
          outcome_kind: 'success',
        }),
      ),
    );
    expect(scenario.requests).toHaveLength(2);
  }, 30_000);
  test(`D8.delegated-create.${mode}`, async () => {
    const { actor, scenario, body } = await setupDelegated(mode);
    scenario.create = true;
    const events = await (await actor.message(body)).events;
    expect(events.some((event) => event.type === 'thread.failed')).toBe(false);
    expect(events.filter((event) => event.type === 'thread.completed')).toHaveLength(1);
    expect(await readFile(join(scenario.root, 'created.txt'), 'utf8')).toBe(
      'Created through native and MCP.\n',
    );
    const accepted = observations(values(scenario.requests.at(-1) ?? []));
    const created = accepted.find((value) => value.result.kind === 'create_applied');
    const fresh = accepted.find(
      (value) => created && value.index > created.index && value.result.kind === 'read',
    );
    expect(created).toBeDefined();
    expect(fresh?.result).toMatchObject({
      kind: 'read',
      path: 'created.txt',
      content: 'Created through native and MCP.\n',
    });
    expect(fresh?.invocationId).not.toBe(created?.invocationId);
    const run = started(events);
    expect(await actor.view(run.conversation_id, run.run_id)).toMatchObject({
      status: 'done',
      document_effects: expect.arrayContaining([
        expect.objectContaining({
          operation: 'create',
          path: 'created.txt',
          invocation_id: created?.invocationId,
          read_invocation_id: fresh?.invocationId,
          status: 'verified',
        }),
      ]),
    });
    expect((await documentFacts(actor.ownerId)).document_approvals).toEqual([]);
  }, 30_000);
}

async function delegatedSave(mode: ConsumerMode, conflict: boolean, fullRewrite = false) {
  const { actor, scenario, body } = await setupDelegated(mode);
  scenario.conflict = conflict;
  scenario.fullRewrite = fullRewrite;
  if (fullRewrite)
    body.raw_text = `workspaceCase:${scenario.id} Fully rewrite brief.md using the decision, then independently read it back.`;
  const events = await (await actor.message(body)).events;
  const run = started(events);
  expect(events.some((event) => event.type === 'thread.failed')).toBe(false);
  expect(events.filter((event) => event.type === 'thread.completed')).toHaveLength(1);
  const expected = fullRewrite
    ? `Rewritten: ${scenario.source.trim()}\r\n`
    : `${conflict ? 'External header\r\n' : ''}${scenario.initial}`.replace(
        'PENDING',
        `Summary: ${scenario.source.trim()}`,
      );
  expect(await readFile(join(scenario.root, 'brief.md'))).toEqual(Buffer.from(expected));
  expect(await readFile(join(scenario.root, 'sources/deadline.md'), 'utf8')).toBe(scenario.source);
  const accepted = observations(values(scenario.requests.at(-1) ?? []));
  for (const kind of ['list', 'search', 'read'] as const) {
    expect(
      accepted.some(
        (value) => value.result.kind === kind && value.result.workspace_id === scenario.workspaceId,
      ),
    ).toBe(true);
  }
  const applied = accepted.filter((value) => value.result.kind === 'edit_applied');
  const conflicts = accepted.filter((value) => value.result.kind === 'edit_conflict');
  expect(applied).toHaveLength(1);
  expect(conflicts).toHaveLength(conflict ? 1 : 0);
  if (conflict)
    expect(conflicts[0]!.result).toMatchObject({ reason: 'version_changed', zero_write: true });
  const fresh = latest(
    accepted,
    (value) =>
      value.index > applied[0]!.index &&
      value.result.kind === 'read' &&
      value.result.path === 'brief.md',
  );
  expect(fresh?.result).toMatchObject({ workspace_id: scenario.workspaceId, content: expected });
  expect(fresh?.invocationId).not.toBe(applied[0]!.invocationId);
  if (applied[0]!.result.kind !== 'edit_applied' || fresh?.result.kind !== 'read') {
    throw new Error('missing accepted edit or independent read');
  }
  expect(fresh.result.version).toBe(applied[0]!.result.version);
  expect(fresh.result.byte_length).toBe(Buffer.byteLength(expected));
  const view = await actor.view(run.conversation_id, run.run_id);
  expect(view).toMatchObject({
    status: 'done',
    workspaces: [expect.objectContaining({ workspace_id: scenario.workspaceId })],
    document_effects: expect.arrayContaining([
      expect.objectContaining({
        workspace_id: scenario.workspaceId,
        path: 'brief.md',
        invocation_id: applied[0]!.invocationId,
        read_invocation_id: fresh!.invocationId,
        status: 'verified',
      }),
    ]),
  });
  expect(scenario.offeredTools?.[0]).toContain('workspace_replace');
  const facts = await documentFacts(actor.ownerId);
  expect(facts.document_approvals).toEqual([]);
  expect(facts.document_approval_decisions).toEqual([]);
  const requests = scenario.requests.length;
  await (
    await actor.message(body)
  ).events;
  expect(await documentFacts(actor.ownerId)).toEqual(facts);
  expect(scenario.requests).toHaveLength(requests);
  expect(await readFile(join(scenario.root, 'brief.md'))).toEqual(Buffer.from(expected));
}

for (const mode of ['local', 'http'] as const) {
  test(`D8.delegated-workspace.${mode}`, () => delegatedSave(mode, false), 60_000);
  test(`D8.delegated-workspace-conflict.${mode}`, () => delegatedSave(mode, true), 60_000);
  test(`D8.delegated-workspace-full.${mode}`, () => delegatedSave(mode, false, true), 60_000);
  test(`D8.delegated-workspace-goal-correction.${mode}`, async () => {
    const { actor, scenario, body } = await setupDelegated(mode);
    scenario.omitGoalReadRefOnce = true;
    const events = await (await actor.message(body)).events;
    const run = started(events);
    expect(events.some((event) => event.type === 'thread.completed')).toBe(true);
    expect(
      scenario.requests
        .at(-1)
        ?.some((message) => message.content.includes('goal omits the fresh document read')),
    ).toBe(true);
    const accepted = observations(values(scenario.requests.at(-1) ?? []));
    expect(accepted.filter((value) => value.result.kind === 'edit_applied')).toHaveLength(1);
    expect(await actor.view(run.conversation_id, run.run_id)).toMatchObject({
      status: 'done',
      document_effects: expect.arrayContaining([
        expect.objectContaining({ path: 'brief.md', status: 'verified' }),
      ]),
    });
    expect(await readFile(join(scenario.root, 'brief.md'), 'utf8')).toBe(
      scenario.initial.replace('PENDING', `Summary: ${scenario.source.trim()}`),
    );
  }, 60_000);
  test(`D8.delegated-workspace-split-read-evidence.${mode}`, async () => {
    const { actor, scenario, body } = await setupDelegated(mode);
    scenario.splitGoalReadRef = true;
    const events = await (await actor.message(body)).events;
    const run = started(events);
    expect(events.some((event) => event.type === 'thread.completed')).toBe(true);
    const view = await actor.view(run.conversation_id, run.run_id);
    expect(view).toMatchObject({
      status: 'done',
      goal_result: { status: 'completed' },
      document_effects: expect.arrayContaining([
        expect.objectContaining({ path: 'brief.md', status: 'verified' }),
      ]),
    });
    const accepted = observations(values(scenario.requests.at(-1) ?? []));
    expect(accepted.filter((value) => value.result.kind === 'edit_applied')).toHaveLength(1);
    expect(await readFile(join(scenario.root, 'brief.md'), 'utf8')).toBe(
      scenario.initial.replace('PENDING', `Summary: ${scenario.source.trim()}`),
    );
  }, 60_000);
  test(`D8.delegated-workspace-invalid-literal.${mode}`, async () => {
    const { actor, scenario, body } = await setupDelegated(mode);
    scenario.invalidLiteral = true;
    const events = await (await actor.message(body)).events;
    const run = started(events);
    const accepted = observations(values(scenario.requests.at(-1) ?? []));
    expect(
      accepted.some(
        (value) =>
          value.result.kind === 'operation_error' && value.result.reason === 'literal_not_found',
      ),
    ).toBe(true);
    expect(await readFile(join(scenario.root, 'brief.md'), 'utf8')).toBe(scenario.initial);
    expect((await actor.view(run.conversation_id, run.run_id)).goal_result?.status).toBe('blocked');
    expect((await documentFacts(actor.ownerId)).document_approvals).toEqual([]);
  }, 60_000);
  test(`D8.delegated-workspace-empty.${mode}`, async () => {
    const { actor, scenario, body } = await setupDelegated(mode);
    scenario.noWorkspace = true;
    await configureWorkspaceRegistry(
      registrations.filter((item) => item.workspace_id !== scenario.workspaceId),
    );
    const events = await (await actor.message(body)).events;
    const run = started(events);
    expect(events.some((event) => event.type === 'thread.completed')).toBe(true);
    expect(await actor.view(run.conversation_id, run.run_id)).toMatchObject({
      status: 'done',
      workspaces: [],
    });
    expect(scenario.offeredTools?.[0]?.some((name) => name.startsWith('workspace_'))).toBe(false);
    expect(await readFile(join(scenario.root, 'brief.md'), 'utf8')).toBe(scenario.initial);
  }, 60_000);
}

test('D8.delegated-workspace-no-reread.http', async () => {
  const { actor, scenario, body } = await setupDelegated('http');
  scenario.omitReadBack = true;
  const events = await (await actor.message(body)).events;
  const run = started(events);
  expect(events.some((event) => event.type === 'thread.completed')).toBe(false);
  const view = await actor.view(run.conversation_id, run.run_id);
  expect(view.document_effects).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'brief.md', status: 'applied', read_invocation_id: null }),
    ]),
  );
  expect(await readFile(join(scenario.root, 'brief.md'), 'utf8')).toBe(
    scenario.initial.replace('PENDING', `Summary: ${scenario.source.trim()}`),
  );
  const accepted = observations(values(scenario.requests.at(-1) ?? []));
  const applied = latest(accepted, (value) => value.result.kind === 'edit_applied');
  expect(applied).toBeDefined();
  expect(
    accepted.some(
      (value) =>
        value.index > applied!.index &&
        value.result.kind === 'read' &&
        value.result.path === 'brief.md',
    ),
  ).toBe(false);
}, 60_000);

test('D8.delegated-workspace-unknown.http', async () => {
  const { actor, scenario, body } = await setupDelegated('http');
  const name = `delegated_unknown_${randomUUID().replaceAll('-', '')}`;
  await fixture.database.pool
    .query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.owner_id='${actor.ownerId}'::uuid AND NEW.tool_id='workspace_replace' AND NEW.state='completed' THEN
        RAISE EXCEPTION 'fixture_reject_acceptance';
      END IF;
      RETURN NEW;
    END; $$;
    CREATE TRIGGER ${name} BEFORE UPDATE ON tool_invocations FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    const events = await (await actor.message(body)).events;
    const run = started(events);
    expect(events.find((event) => event.type === 'thread.failed')).toMatchObject({
      payload: { error: { code: 'TOOL_EFFECT_UNKNOWN' } },
    });
    expect(events.some((event) => event.type === 'thread.completed')).toBe(false);
    expect(await readFile(join(scenario.root, 'brief.md'), 'utf8')).toBe(
      scenario.initial.replace('PENDING', `Summary: ${scenario.source.trim()}`),
    );
    const rows = (
      await fixture.database.pool.query(
        `SELECT state,accepted_result FROM tool_invocations WHERE owner_id=$1 AND tool_id='workspace_replace'`,
        [actor.ownerId],
      )
    ).rows;
    expect(rows).toEqual([{ state: 'unknown', accepted_result: null }]);
    const view = await actor.view(run.conversation_id, run.run_id);
    expect(view.can_resume).toBe(false);
    expect(view.document_effects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspace_id: scenario.workspaceId,
          path: 'brief.md',
          status: 'unknown',
        }),
      ]),
    );
    const facts = await documentFacts(actor.ownerId);
    expect(facts.document_approvals).toEqual([]);
    const requests = scenario.requests.length;
    await (
      await actor.message(body)
    ).events;
    expect(await documentFacts(actor.ownerId)).toEqual(facts);
    expect(scenario.requests).toHaveLength(requests);
  } finally {
    await fixture.database.pool.query(
      `DROP TRIGGER ${name} ON tool_invocations; DROP FUNCTION ${name}()`,
    );
  }
}, 60_000);
