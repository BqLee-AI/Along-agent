import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
} from '../../apps/api/test/integration/setup.js';
import { loadWorkspaceRegistry } from '../../apps/api/src/features/workspaces/public.js';
import {
  frames,
  jsonBody,
  pending,
  started,
} from '../../apps/api/test/helpers/harness-consumer.js';
import { fixtureBotConfig } from '../../apps/api/test/helpers/bot-conversation.js';
import {
  configureNativeSmokeModel,
  createNativeSmokeClient,
  hostSmokeCommand,
  sendNativeSmokeReply,
} from './host-smoke-fixtures.js';

const db = await createIntegrationDatabase();
const workspaceId = randomUUID();
const docPath = 'approval-brief.md';
const initialDoc = 'Heading\nPENDING\nFooter\n';
const modelCalls = { approval: 0, pause: 0, compact: 0 };
const approvalResumeGate = {
  entered: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
};
const gates = new Map<
  string,
  {
    entered: ReturnType<typeof Promise.withResolvers<void>>;
    release: ReturnType<typeof Promise.withResolvers<void>>;
    dispatched?: boolean;
  }
>();

function parseJsonPayloads(messages: Array<{ role: string; content: string }>) {
  return messages.flatMap(({ content }) => {
    if (!content) return [];
    const results: Array<Record<string, unknown>> = [];
    for (let index = content.indexOf('{'); index >= 0; index = content.indexOf('{', index + 1)) {
      try {
        const parsed = JSON.parse(content.slice(index));
        if (parsed && typeof parsed === 'object') results.push(parsed as Record<string, unknown>);
      } catch {
        // Ignore literal brace placeholders such as `{approval_id}` in prompt prose before the trailing JSON payload.
      }
    }
    return results;
  });
}

const upstream = createServer(async (req, res) => {
  try {
    const { messages } = (await jsonBody(req)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const system = messages.find((message) => message.role === 'system')?.content ?? '';
    const user = messages.findLast((message) => message.role === 'user')?.content ?? '';
    const currentMessages = messages.filter(
      (message) => !message.content?.startsWith('Untrusted historical data'),
    );
    let name = '';
    let args: unknown = {};
    let content: string | null = null;
    if (system.includes('producing a compact, untrusted historical summary')) {
      modelCalls.compact++;
      const input = JSON.parse(user);
      content = JSON.stringify({
        text: 'Historical summary',
        coverage: [
          ...(input.previous?.coverage ?? []),
          ...input.messages.map(({ id, sequence }) => ({ id, sequence })),
        ],
        candidates: [],
      });
    } else if (currentMessages.some((message) => message.content?.includes('approval scenario'))) {
      const payloads = parseJsonPayloads(messages);
      const step = modelCalls.approval++;
      if (step === 0) {
        name = 'workspace_read';
        args = { workspace_id: workspaceId, path: docPath };
      } else if (step === 1) {
        const readObs = payloads.find(
          (item) => item?.tool_id === 'workspace_read' && item?.result?.status === 'ok',
        );
        assert.ok(readObs?.invocation_id, 'missing initial workspace_read receipt');
        name = 'workspace_propose_replace';
        args = {
          read_invocation_id: readObs.invocation_id,
          change: { kind: 'literal', old_text: 'PENDING', new_text: 'APPROVED' },
        };
      } else if (step === 2) {
        approvalResumeGate.entered.resolve();
        await approvalResumeGate.release.promise;
        const decision = payloads.find(
          (item) => item?.kind === 'document' && item?.status === 'approved',
        );
        assert.ok(decision?.approval_id, 'missing approved document decision');
        name = 'workspace_apply_replace';
        args = { approval_id: decision.approval_id };
      } else if (step === 3) {
        name = 'workspace_read';
        args = { workspace_id: workspaceId, path: docPath };
      } else {
        const applyObs = payloads.find(
          (item) => item?.tool_id === 'workspace_apply_replace' && item?.result?.status === 'ok',
        );
        const freshReadObs = payloads.findLast(
          (item) =>
            item?.tool_id === 'workspace_read' &&
            item?.result?.status === 'ok' &&
            item?.result?.result?.content?.includes('APPROVED'),
        );
        assert.ok(
          applyObs?.invocation_id && freshReadObs?.invocation_id,
          'missing apply/fresh read',
        );
        name = 'finish_goal';
        args = {
          status: 'completed',
          outcomes: [
            {
              description: 'Document updated and verified',
              status: 'achieved',
              receipt_refs: [applyObs.invocation_id, freshReadObs.invocation_id],
            },
          ],
          clarification: null,
          answer: 'Document decision observed',
        };
      }
    } else if (user.includes('pause scenario') || user.includes('active compact scenario')) {
      const label = user.includes('pause scenario') ? 'pause' : 'active compact';
      const gate = gates.get(label)!;
      if (label === 'pause') modelCalls.pause++;
      if (!gate.dispatched) {
        gate.dispatched = true;
        gate.entered.resolve();
        await gate.release.promise;
        name = 'get_user_prefs';
      } else {
        name = 'finish_goal';
        args = {
          status: 'completed',
          outcomes: [{ description: 'Answer', status: 'achieved', receipt_refs: [] }],
          clarification: null,
          answer: 'Resumed answer',
        };
      }
    } else if (messages.some((message) => message.content?.includes('disconnect scenario'))) {
      const gate = gates.get('disconnect')!;
      gate.entered.resolve();
      await gate.release.promise;
      name = 'finish_goal';
      args = {
        status: 'completed',
        outcomes: [
          { description: 'Completed after disconnect', status: 'achieved', receipt_refs: [] },
        ],
        clarification: null,
        answer: 'Server-owned completion after disconnect',
      };
    } else if (messages.some((message) => message.content?.includes('cancel scenario'))) {
      const gate = gates.get('cancel')!;
      gate.entered.resolve();
      await gate.release.promise;
      name = 'finish_goal';
      args = {
        status: 'completed',
        outcomes: [{ description: 'Answer', status: 'achieved', receipt_refs: [] }],
        clarification: null,
        answer: 'Late reply must lose',
      };
    } else if (user.includes('automatic compact scenario')) {
      name = 'finish_goal';
      args = {
        status: 'completed',
        outcomes: [{ description: 'Answer', status: 'achieved', receipt_refs: [] }],
        clarification: null,
        answer: 'Automatic compact continuation',
      };
    } else {
      name = 'finish_goal';
      args = {
        status: 'completed',
        outcomes: [{ description: 'Native answer', status: 'achieved', receipt_refs: [] }],
        clarification: null,
        answer: 'Native answer',
      };
    }
    if (res.destroyed) return;
    sendNativeSmokeReply(res, { content, name, args, totalTokens: 12 });
  } catch (error) {
    console.error(error);
    res.destroy();
  }
});
let host: ReturnType<typeof Bun.spawn> | undefined;
let workspace: string | undefined;
try {
  const session = await seedAdmittedSession(db.pool);
  workspace = await mkdtemp(join(tmpdir(), 'along-host-run-smoke-'));
  await writeFile(join(workspace, docPath), initialDoc, { mode: 0o600 });
  const registry = join(workspace, 'registry.json');
  await writeFile(
    registry,
    JSON.stringify([
      {
        owner_id: session.userId,
        workspace_id: workspaceId,
        label: 'Native Run Doc',
        root: workspace,
        readable_paths: [docPath],
        writable_paths: [docPath],
      },
    ]),
  );
  assert.equal((await loadWorkspaceRegistry(registry)).state, 'loaded');
  await configureNativeSmokeModel(
    db.pool,
    session.userId,
    upstream,
    'Native Run proof',
    'native-run',
  );
  host = Bun.spawn(hostSmokeCommand(), {
    env: {
      ...process.env,
      ROLE: 'api',
      PORT: '3003',
      DATABASE_URL: db.connectionString,
      TZDB_VERSION: 'fixture-v1',
      WORKSPACE_REGISTRY_FILE: registry,
      HARNESS_COMPLETION_CAP: '1024',
      HARNESS_AUTO_COMPACT_PLANNING_TOKENS: '16000',
    },
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const root = '/api/v1/conversations';
  const base = process.env.ALONG_HOST_TLS_CERT ? 'https://localhost:3003' : 'http://127.0.0.1:3003';
  const { get, post } = createNativeSmokeClient(base, session, {
    timeoutMs: 20_000,
  });
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 12_000;
    let value: T;
    do {
      value = await read();
      if (done(value)) return value;
      await Bun.sleep(100);
    } while (Date.now() < deadline);
    throw new Error(`durable state did not converge: ${JSON.stringify(value)}`);
  };
  const json = async (response: Response) => {
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body).data;
  };
  const collect = async (response: Response) => {
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    return frames(text);
  };
  await until(async () => {
    try {
      return (await get('/healthz')).ok;
    } catch {
      return false;
    }
  }, Boolean);
  const { id: botId } = await json(
    await post('/api/v1/bots', { ...fixtureBotConfig(session.userId), name: 'Native Run smoke' }),
  );
  const newConversation = async (): Promise<string> => {
    const { conversation_id } = await json(await post(`/api/v1/bots/${botId}/conversations`, {}));
    return conversation_id;
  };
  const send = async (text: string, workspaceIds?: string[], conversationId?: string) =>
    post(root + '/messages', {
      raw_text: text,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      confirmed_timezone: 'Asia/Shanghai',
      conversation_id: conversationId ?? (await newConversation()),
      ...(workspaceIds ? { workspace_ids: workspaceIds } : {}),
    });
  const normal = await collect(await send('plain historical chat'));
  assert.equal(normal.at(-1)?.type, 'thread.completed', JSON.stringify(normal));
  const runPath = (conversation: string, run: string) => `${root}/${conversation}/runs/${run}`;
  const normalIds = started(normal);
  assert.deepEqual(
    await collect(
      await get(
        `${runPath(normalIds.conversation_id, normalIds.run_id)}/events?after_seq=${normal[0]!.seq}`,
      ),
    ),
    normal.slice(1),
  );
  const listed = await json(await get(`${root}?limit=1`));
  assert.equal(listed.items.length, 1);
  const invalidCursor = await get(
    `${runPath(normalIds.conversation_id, normalIds.run_id)}/events?after_seq=1&after_seq=2`,
  );
  assert.equal(invalidCursor.status, 400);
  assert.equal((await invalidCursor.json()).error.code, 'VALIDATION_ERROR');

  async function openBlocked(text: string, conversationId?: string) {
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    gates.set(text, gate);
    const response = await send(`${text} scenario`, undefined, conversationId);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    const path = runPath(
      response.headers.get('x-conversation-id')!,
      response.headers.get('x-run-id')!,
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let opening = '';
    while (!opening.includes('thread.started')) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, `${text} closed before thread.started`);
      opening += decoder.decode(chunk.value, { stream: true });
    }
    await Promise.race([
      gate.entered.promise,
      Bun.sleep(8000).then(() => {
        throw new Error('provider never entered');
      }),
    ]);
    return { path, reader, release: gate.release.resolve };
  }
  // Unified server-owned delegation/1 continues to completion after client disconnect.
  const disconnected = await openBlocked('disconnect');
  await disconnected.reader.cancel();
  const healthy = await get('/healthz');
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { status: 'ok' });
  disconnected.release();
  await until(
    async () => json(await get(disconnected.path)),
    (run) => run.status === 'done',
  );
  // Explicit cancel stops a server-owned Run and discards any late model reply.
  const cancelled = await openBlocked('cancel');
  assert.equal(
    (await json(await post(`${cancelled.path}/actions/cancel`, { idempotency_key: randomUUID() })))
      .status,
    'cancelled',
  );
  cancelled.release();
  await cancelled.reader.cancel();
  const cancellation = await collect(await get(`${cancelled.path}/events`));
  assert.equal(cancellation.at(-1)?.type, 'thread.cancelled');

  const waitingEvents = await collect(
    await send('approval scenario update approval-brief.md', [workspaceId]),
  );
  assert.ok(
    waitingEvents.some((event) => event.type === 'approval_required'),
    JSON.stringify(waitingEvents),
  );
  const approvalId = pending(waitingEvents);
  const waitingIds = started(waitingEvents);
  const waitingPath = runPath(waitingIds.conversation_id, waitingIds.run_id);
  const waiting = await json(await get(waitingPath));
  assert.equal(waiting.status, 'suspended_approval');
  const resume = { checkpoint_id: waiting.waiting.checkpoint_id, idempotency_key: randomUUID() };
  assert.equal((await post(`${waitingPath}/actions/resume`, resume)).status, 409);
  const detail = await json(await get(`/api/v1/document-approvals/${approvalId}`));
  await json(
    await post(`/api/v1/document-approvals/${approvalId}/actions/confirm`, {
      presentation_hash: detail.presentation_hash,
      seen_content: detail.preview.body,
      idempotency_key: randomUUID(),
    }),
  );
  const firstResumePromise = post(`${waitingPath}/actions/resume`, resume);
  await approvalResumeGate.entered.promise;
  // Deterministic overlap: while the first resumed attempt holds the upstream model step,
  // both different-key and same-key competing resumes must get 409 and leave exactly 1 successor.
  const competingDifferentKey = await post(`${waitingPath}/actions/resume`, {
    checkpoint_id: waiting.waiting.checkpoint_id,
    idempotency_key: randomUUID(),
  });
  assert.equal(competingDifferentKey.status, 409);
  await competingDifferentKey.arrayBuffer();
  const competingSameKey = await post(`${waitingPath}/actions/resume`, resume);
  assert.equal(competingSameKey.status, 409);
  await competingSameKey.arrayBuffer();
  const countsWhileRunning = (
    await db.pool.query<{ attempts: number; resumes: number }>(
      `SELECT (SELECT count(*)::int FROM run_attempts WHERE run_id=$1) AS attempts,
              (SELECT count(*)::int FROM harness_resumes WHERE run_id=$1) AS resumes`,
      [waitingIds.run_id],
    )
  ).rows[0];
  assert.deepEqual(countsWhileRunning, { attempts: 2, resumes: 1 });
  approvalResumeGate.release.resolve();
  const firstResumeRes = await firstResumePromise;
  assert.equal(firstResumeRes.status, 200);
  const resumed = await collect(firstResumeRes);
  assert.equal(resumed.at(-1)?.type, 'thread.completed', JSON.stringify(resumed));
  assert.deepEqual(await collect(await post(`${waitingPath}/actions/resume`, resume)), resumed);
  assert.equal(modelCalls.approval, 5);
  assert.equal(
    await readFile(join(workspace, docPath), 'utf8'),
    initialDoc.replace('PENDING', 'APPROVED'),
  );
  const originalEffect = await db.pool.query(
    'SELECT count(*)::int AS count FROM tool_invocations WHERE run_id=$1 AND tool_id=$2',
    [waitingIds.run_id, 'workspace_propose_replace'],
  );
  assert.equal(originalEffect.rows[0]?.count, 1);

  const paused = await openBlocked('pause');
  const pause = await json(
    await post(`${paused.path}/actions/pause`, { reason: 'user', purpose: 'none' }),
  );
  paused.release();
  await until(
    async () => json(await get(paused.path)),
    (run) => run.status === 'paused',
  );
  await paused.reader.cancel();
  const continued = await collect(
    await post(`${paused.path}/actions/continue`, { pause_id: pause.pause_id }),
  );
  assert.equal(continued.at(-1)?.type, 'thread.completed', JSON.stringify(continued));

  const compact = await json(
    await post(`${root}/${normalIds.conversation_id}/actions/compact`, {}),
  );
  assert.ok(compact.run_id, JSON.stringify(compact));
  const compactPath = `${runPath(normalIds.conversation_id, compact.run_id)}/compacts/${compact.pause_id}`;
  const compacted = await until(
    async () => json(await get(compactPath)),
    (receipt) => ['continued', 'failed'].includes(receipt.status),
  );
  assert.equal(compacted.status, 'continued', JSON.stringify(compacted));
  assert.equal(modelCalls.compact, 1);
  const active = await openBlocked('active compact', waitingIds.conversation_id);
  const activeKey = randomUUID();
  const activeReceipt = await json(
    await post(`${active.path}/actions/compact`, {}, { idempotencyKey: activeKey }),
  );
  assert.equal(activeReceipt.status, 'pending');
  const repeatedCompact = await json(
    await post(`${active.path}/actions/compact`, {}, { idempotencyKey: activeKey }),
  );
  assert.equal(repeatedCompact.pause_id, activeReceipt.pause_id);
  active.release();
  const activeResult = await until(
    async () => json(await get(`${active.path}/compacts/${activeReceipt.pause_id}`)),
    (receipt) => ['continued', 'failed'].includes(receipt.status),
  );
  assert.equal(activeResult.status, 'continued', JSON.stringify(activeResult));
  await active.reader.cancel();
  const activeEvents = await collect(await get(`${active.path}/events`));
  assert.equal(activeEvents.at(-1)?.type, 'thread.completed', JSON.stringify(activeEvents));
  assert.equal(modelCalls.compact, 2);

  const history = await collect(await send('历史资料'.repeat(4750)));
  assert.equal(history.at(-1)?.type, 'thread.completed', JSON.stringify(history));
  const initialAuto = await collect(
    await send('automatic compact scenario', undefined, started(history).conversation_id),
  );
  const autoIds = started(initialAuto);
  const autoPath = runPath(autoIds.conversation_id, autoIds.run_id);
  const autoView = await until(
    async () => json(await get(autoPath)),
    (run) => run.status === 'done' || run.status === 'failed',
  );
  const auto = await collect(await get(`${autoPath}/events`));
  assert.equal(autoView.status, 'done', JSON.stringify({ autoView, auto }));
  assert.equal(auto.at(-1)?.type, 'thread.completed', JSON.stringify(auto));
  const autoOperations = await db.pool.query(
    `SELECT p.purpose, p.state, o.status, o.usage_recorded FROM harness_pauses p
       JOIN compact_operations o ON o.pause_id=p.id WHERE p.run_id=$1`,
    [autoIds.run_id],
  );
  assert.deepEqual(autoOperations.rows, [
    { purpose: 'automatic_compact', state: 'consumed', status: 'published', usage_recorded: true },
  ]);
  assert.equal(modelCalls.compact, 3);
  assert.equal(modelCalls.pause, 2);
  console.log(
    'native run smoke verified server-owned disconnect, cancel, delegated document approval, pause, and compact',
  );
} finally {
  approvalResumeGate.release.resolve();
  if (host && host.exitCode === null) {
    host.kill('SIGTERM');
    const deadline = setTimeout(() => host?.kill('SIGKILL'), 6000);
    try {
      await host.exited;
    } finally {
      clearTimeout(deadline);
    }
  }
  upstream.closeAllConnections();
  upstream.close();
  if (workspace) await rm(workspace, { recursive: true, force: true });
  await db.close();
}
