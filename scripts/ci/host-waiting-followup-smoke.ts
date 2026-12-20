import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FollowupPageSchema, FollowupViewSchema } from '@along/contracts';
import type { Subprocess } from 'bun';
import {
  createRunDriver,
  type RunDriver,
} from '../../apps/api/src/agent/execution/driver/driver.js';
import { loadHarnessServices } from '../../apps/api/src/bootstrap/harness-services.js';
import { createUserModelTransport } from '../../apps/api/src/features/model-providers/public.js';
import { loadTimeContext } from '../../apps/api/src/features/time/public.js';
import { loadWorkspaceRegistry } from '../../apps/api/src/features/workspaces/public.js';
import { runFollowupTick } from '../../apps/api/src/worker/followups.js';
import { fixtureBotConfig } from '../../apps/api/test/helpers/bot-conversation.js';
import {
  frames,
  jsonBody,
  pending,
  started,
} from '../../apps/api/test/helpers/harness-consumer.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
} from '../../apps/api/test/integration/setup.js';
import {
  configureNativeSmokeModel,
  createNativeSmokeClient,
  hostSmokeCommand,
  sendNativeSmokeReply,
} from './host-smoke-fixtures.js';

const db = await createIntegrationDatabase();
const workspaceId = randomUUID();
const path = 'waiting-approval.txt';
const approvalPath = 'approval-doc.txt';
const initialApprovalDoc = 'Header\nPENDING\nFooter\n';
const condition = '验收签名缺失';
const rawTime = '8秒后';
const registrationText = `请在${rawTime}复查${path}，只在${condition}时通知我。`;
const approvalText = `更新 ${approvalPath} 中的待定状态，并在批准后保存和回读。`;
let workspace: string | undefined;
let host: Subprocess | undefined;
let runDriver: RunDriver | undefined;
let registrationCalls = 0;
let approvalCalls = 0;
const modelErrors: unknown[] = [];

function parsePayloads(messages: Array<{ role: string; content: string | null }>) {
  return messages.flatMap(({ content }) => {
    if (content == null) return [];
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
      messages: Array<{ role: string; content: string | null }>;
    };
    assert.ok(
      !messages.some(
        ({ role, content }) =>
          role === 'system' && content?.startsWith('This is the scheduled read-only check'),
      ),
      'the cancelled follow-up reached the model',
    );
    // Approval resume can append immutable observations with the user role.
    const user = messages.findLast(
      ({ role, content }) =>
        role === 'user' && (content === registrationText || content === approvalText),
    )?.content;
    const payloads = parsePayloads(messages);
    let name = '';
    let args: unknown;
    const content: string | null = null;
    if (user === registrationText) {
      if (++registrationCalls === 1) {
        name = 'register_followup';
        args = { workspace_id: workspaceId, path, condition, raw_time_text: rawTime };
      } else {
        assert.equal(registrationCalls, 2);
        const receipt = payloads.find(
          ({ tool_id, result }) =>
            tool_id === 'register_followup' && result?.result?.kind === 'followup_registered',
        );
        assert.ok(receipt, 'registration receipt is missing');
        name = 'finish_goal';
        args = {
          status: 'completed',
          outcomes: [
            { description: '登记复查', status: 'achieved', receipt_refs: [receipt.invocation_id] },
          ],
          clarification: null,
          answer: '已登记复查。',
        };
      }
    } else {
      assert.equal(user, approvalText);
      const step = ++approvalCalls;
      if (step === 1) {
        name = 'workspace_read';
        args = { workspace_id: workspaceId, path: approvalPath };
      } else if (step === 2) {
        const readObs = payloads.find(
          (item) => item?.tool_id === 'workspace_read' && item?.result?.status === 'ok',
        );
        assert.ok(readObs?.invocation_id, 'missing initial workspace_read receipt');
        name = 'workspace_propose_replace';
        args = {
          read_invocation_id: readObs.invocation_id,
          change: { kind: 'literal', old_text: 'PENDING', new_text: 'APPROVED' },
        };
      } else if (step === 3) {
        const decision = payloads.find(
          (item) => item?.kind === 'document' && item?.status === 'approved',
        );
        assert.ok(decision?.approval_id, 'missing approved document decision');
        name = 'workspace_apply_replace';
        args = { approval_id: decision.approval_id };
      } else if (step === 4) {
        name = 'workspace_read';
        args = { workspace_id: workspaceId, path: approvalPath };
      } else {
        assert.equal(step, 5);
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
    }
    sendNativeSmokeReply(res, { content, name, args, totalTokens: 12 });
  } catch (error) {
    modelErrors.push(error);
    res.destroy();
  }
});

try {
  const session = await seedAdmittedSession(db.pool);
  workspace = await mkdtemp(join(tmpdir(), 'along-waiting-followup-'));
  await writeFile(join(workspace, path), '验收签名缺失\n');
  await writeFile(join(workspace, approvalPath), initialApprovalDoc, { mode: 0o600 });
  const registry = join(workspace, 'registry.json');
  await writeFile(
    registry,
    JSON.stringify([
      {
        owner_id: session.userId,
        workspace_id: workspaceId,
        label: '验收资料',
        root: workspace,
        readable_paths: [path, approvalPath],
        writable_paths: [approvalPath],
      },
    ]),
  );
  assert.equal((await loadWorkspaceRegistry(registry)).state, 'loaded');
  await configureNativeSmokeModel(
    db.pool,
    session.userId,
    upstream,
    'Native waiting follow-up proof',
    'native-waiting-followup',
  );
  const apiOrigin = 'http://localhost:3000';
  const hostEnv = {
    ...process.env,
    ROLE: 'api',
    PORT: '3003',
    DATABASE_URL: db.connectionString,
    TZDB_VERSION: 'fixture-v1',
    APP_ORIGIN: apiOrigin,
    WORKSPACE_REGISTRY_FILE: registry,
    HARNESS_COMPLETION_CAP: '1024',
    ALONG_HOST_TLS_CERT: undefined,
    ALONG_HOST_TLS_KEY: undefined,
  };
  host = Bun.spawn(hostSmokeCommand(), {
    env: hostEnv,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const { get, post } = createNativeSmokeClient('http://127.0.0.1:3003', session, {
    timeoutMs: 12_000,
    origin: apiOrigin,
  });
  async function json(url: string, body?: unknown) {
    const response = await (body === undefined ? get(url) : post(url, body));
    const text = await response.text();
    assert.equal(response.status, 200, `${url}: ${text}`);
    return JSON.parse(text).data;
  }
  async function stream(url: string, body: unknown) {
    const response = await post(url, body);
    const text = await response.text();
    assert.deepEqual(modelErrors, []);
    assert.equal(response.status, 200, text);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    return frames(text);
  }
  const deadline = Date.now() + 10_000;
  while (
    !(await get('/readyz').then(
      (r) => r.ok,
      () => false,
    ))
  ) {
    assert.ok(Date.now() < deadline && host.exitCode === null, 'API did not become ready');
    await Bun.sleep(100);
  }
  const fixture = fixtureBotConfig(session.userId);
  const { id: botId } = await json('/api/v1/bots', {
    ...fixture,
    tool_ids: [...fixture.tool_ids, 'register_followup'],
  });
  const { conversation_id: conversationId } = await json(`/api/v1/bots/${botId}/conversations`, {});
  const root = '/api/v1/conversations';
  const send = (text: string) =>
    stream(`${root}/messages`, {
      raw_text: text,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      confirmed_timezone: 'Asia/Shanghai',
      conversation_id: conversationId,
      workspace_ids: [workspaceId],
    });
  const source = await send(registrationText);
  assert.equal(source.at(-1)?.type, 'thread.completed', JSON.stringify(source));
  const sourceRunId = started(source).run_id;
  const followups = `${root}/${conversationId}/followups`;
  async function getPlan() {
    const page = FollowupPageSchema.parse(await json(followups));
    assert.equal(page.followups.length, 1);
    return page.followups[0]!;
  }
  const scheduled = await getPlan();
  assert.deepEqual(
    [scheduled.status, scheduled.path, scheduled.condition, scheduled.run_id],
    ['scheduled', path, condition, null],
  );

  const waitingEvents = await send(approvalText);
  const approvalId = pending(waitingEvents);
  const waitingRunId = started(waitingEvents).run_id;
  const runUrl = `${root}/${conversationId}/runs/${waitingRunId}`;
  const waiting = await json(runUrl);
  assert.equal(waiting.status, 'suspended_approval');
  assert.equal(waiting.waiting.approval_id, approvalId);
  assert.ok(waiting.waiting.checkpoint_id);
  const resume = { checkpoint_id: waiting.waiting.checkpoint_id, idempotency_key: randomUUID() };
  async function assertStillWaiting() {
    const current = await json(runUrl);
    assert.equal(current.status, 'suspended_approval');
    assert.deepEqual(current.waiting, waiting.waiting);
  }

  // Execute the production Worker tick directly at the real due time. Its cadence
  // is independent of the wait and cancellation behavior exercised here.
  const harness = loadHarnessServices(hostEnv);
  assert.ok(harness);
  runDriver = createRunDriver(db.pool);
  const deps = {
    pool: db.pool,
    timeContext: loadTimeContext(hostEnv.TZDB_VERSION),
    harness,
    runDriver,
    modelTransport: createUserModelTransport,
  };
  // The public view has second precision. Wait on the stored deadline using
  // the same database clock that the Worker uses to decide eligibility.
  await db.pool.query(
    `SELECT pg_sleep(GREATEST(0, EXTRACT(epoch FROM due_at - clock_timestamp())))
       FROM agent_followups WHERE id = $1`,
    [scheduled.followup_id],
  );
  await runFollowupTick(deps);
  const queued = await getPlan();
  assert.deepEqual(queued, { ...scheduled, status: 'queued' });
  await assertStillWaiting();
  const cancelled = FollowupViewSchema.parse(
    await json(`${followups}/${queued.followup_id}/actions/cancel`, {}),
  );
  assert.deepEqual(cancelled, { ...queued, status: 'cancelled', reason: 'cancelled_by_owner' });
  assert.deepEqual(await getPlan(), cancelled);
  await assertStillWaiting();
  assert.equal((await post(`${runUrl}/actions/resume`, resume)).status, 409);
  const detail = await json(`/api/v1/document-approvals/${approvalId}`);
  await json(`/api/v1/document-approvals/${approvalId}/actions/confirm`, {
    presentation_hash: detail.presentation_hash,
    seen_content: detail.preview.body,
    idempotency_key: randomUUID(),
  });
  const resumed = await stream(`${runUrl}/actions/resume`, resume);
  assert.equal(resumed.at(-1)?.type, 'thread.completed', JSON.stringify(resumed));
  assert.equal((await json(runUrl)).status, 'done');
  assert.equal(
    await readFile(join(workspace, approvalPath), 'utf8'),
    initialApprovalDoc.replace('PENDING', 'APPROVED'),
  );
  assert.equal(approvalCalls, 5);

  await runFollowupTick(deps);
  assert.deepEqual(modelErrors, []);
  assert.deepEqual(await getPlan(), cancelled);
  const facts = await db.pool.query(
    `SELECT
       ARRAY(SELECT id FROM agent_runs WHERE conversation_id=$1 ORDER BY id) AS runs,
       (SELECT count(*)::int FROM tool_invocations t JOIN agent_runs r ON r.id=t.run_id
         WHERE r.conversation_id=$1 AND t.tool_id='workspace_read'
           AND t.accepted_result->'result'->>'path'=$3) AS followup_target_reads,
       ARRAY(SELECT run_id FROM agent_event_inbox WHERE conversation_id=$1
         AND source='followup' AND source_key=$2) AS handoffs`,
    [conversationId, queued.followup_id, path],
  );
  assert.deepEqual(facts.rows, [
    { runs: [sourceRunId, waitingRunId].sort(), followup_target_reads: 0, handoffs: [null] },
  ]);
  console.log(
    'native approval wait verified queued follow-up listing and cancellation, original checkpoint resume, and no follow-up Run or read',
  );
} finally {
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
  // The orphan scanner owns a separate pool and can keep querying after schema teardown.
  await runDriver?.shutdown();
  await db.close();
}
