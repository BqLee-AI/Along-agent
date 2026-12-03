import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FollowupPageSchema, FollowupViewSchema } from '@along/contracts';
import type { Subprocess } from 'bun';
import { createRunDriver } from '../../apps/api/src/agent/execution/driver/driver.js';
import { loadHarnessServices } from '../../apps/api/src/bootstrap/harness-services.js';
import { getApprovalDetail } from '../../apps/api/src/features/approvals/reminder/service.js';
import {
  addModel,
  createProvider,
  createUserModelTransport,
  setDefault,
  updateProvider,
} from '../../apps/api/src/features/model-providers/public.js';
import { loadTimeContext } from '../../apps/api/src/features/time/public.js';
import { loadWorkspaceRegistry } from '../../apps/api/src/features/workspaces/public.js';
import { runFollowupTick } from '../../apps/api/src/worker/followups.js';
import { fixtureBotConfig } from '../../apps/api/test/helpers/bot-conversation.js';
import {
  frames,
  jsonBody,
  listen,
  pending,
  sendModelSse,
  started,
} from '../../apps/api/test/helpers/harness-consumer.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
} from '../../apps/api/test/integration/setup.js';

const db = await createIntegrationDatabase();
const workspaceId = randomUUID();
const path = 'waiting-approval.txt';
const condition = '验收签名缺失';
const rawTime = '8秒后';
const registrationText = `请在${rawTime}复查${path}，只在${condition}时通知我。`;
const reminderTime = new Date(Date.now() + 48 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 16)
  .replace('T', ' ');
const approvalText = `${reminderTime} 提醒我检查报告`;
let workspace: string | undefined;
let host: Subprocess | undefined;
let registrationCalls = 0;
let approvalCalls = 0;
const modelErrors: unknown[] = [];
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
    let name = '';
    let args: unknown;
    let content: string | null = null;
    if (user === registrationText) {
      if (++registrationCalls === 1) {
        name = 'register_followup';
        args = { workspace_id: workspaceId, path, condition, raw_time_text: rawTime };
      } else {
        assert.equal(registrationCalls, 2);
        const receipt = messages
          .flatMap(({ content }) => {
            const start = content?.indexOf('{') ?? -1;
            if (content == null || start < 0) return [];
            try {
              return [JSON.parse(content.slice(start))];
            } catch {
              return [];
            }
          })
          .find(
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
      if (++approvalCalls === 1) {
        name = 'propose_task';
        args = {
          raw_time_text: reminderTime,
          timezone_hint: 'Asia/Shanghai',
          note: '检查报告',
          occurrence: 'once',
        };
      } else {
        assert.equal(approvalCalls, 2);
        content = 'Reminder decision observed';
      }
    }
    sendModelSse(res, {
      message: {
        content,
        tool_calls: name
          ? [
              {
                id: randomUUID(),
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
              },
            ]
          : [],
      },
      usage: { total_tokens: 12 },
    });
  } catch (error) {
    modelErrors.push(error);
    res.destroy();
  }
});

try {
  const session = await seedAdmittedSession(db.pool);
  workspace = await mkdtemp(join(tmpdir(), 'along-waiting-followup-'));
  await writeFile(join(workspace, path), '验收签名缺失\n');
  const registry = join(workspace, 'registry.json');
  await writeFile(
    registry,
    JSON.stringify([
      {
        owner_id: session.userId,
        workspace_id: workspaceId,
        label: '验收资料',
        root: workspace,
        readable_paths: [path],
        writable_paths: [],
      },
    ]),
  );
  assert.equal((await loadWorkspaceRegistry(registry)).state, 'loaded');
  const origin = await listen(upstream);
  process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = origin;
  process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
  const provider = await createProvider(db.pool, session.userId, 'Native waiting follow-up proof');
  await updateProvider(db.pool, session.userId, provider.id, {
    base_url: `${origin}/v1`,
    credential: { action: 'replace', api_key: 'fixture-only' },
  });
  await addModel(db.pool, session.userId, provider.id, 'native-waiting-followup');
  await setDefault(db.pool, session.userId, {
    provider_id: provider.id,
    model_id: 'native-waiting-followup',
  });
  const apiOrigin = 'http://localhost:3000';
  const hostEnv = {
    ...process.env,
    ROLE: 'api',
    DATABASE_URL: db.connectionString,
    TZDB_VERSION: 'fixture-v1',
    APP_ORIGIN: apiOrigin,
    WORKSPACE_REGISTRY_FILE: registry,
    HARNESS_COMPLETION_CAP: '1024',
    ALONG_HOST_TLS_CERT: undefined,
    ALONG_HOST_TLS_KEY: undefined,
  };
  host = Bun.spawn(['/app/host/bin/along-host', '3003'], {
    env: hostEnv,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const base = 'http://127.0.0.1:3003';
  const headers = {
    cookie: `better-auth.session_token=${session.token}`,
    'x-csrf-token': session.csrfToken,
    origin: apiOrigin,
  };
  const request = (url: string, body?: unknown) =>
    fetch(base + url, {
      headers:
        body === undefined
          ? headers
          : { ...headers, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(12_000),
    });
  async function json(url: string, body?: unknown) {
    const response = await request(url, body);
    const text = await response.text();
    assert.equal(response.status, 200, `${url}: ${text}`);
    return JSON.parse(text).data;
  }
  async function stream(url: string, body: unknown) {
    const response = await request(url, body);
    const text = await response.text();
    assert.deepEqual(modelErrors, []);
    assert.equal(response.status, 200, text);
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    return frames(text);
  }
  const deadline = Date.now() + 10_000;
  while (
    !(await request('/readyz').then(
      (r) => r.ok,
      () => false,
    ))
  ) {
    assert.ok(Date.now() < deadline && host.exitCode === null, 'native API did not become ready');
    await Bun.sleep(100);
  }
  const fixture = fixtureBotConfig(session.userId);
  const { id: botId } = await json('/api/v1/bots', {
    ...fixture,
    tool_ids: [...fixture.tool_ids, 'register_followup'],
  });
  const { conversation_id: conversationId } = await json(`/api/v1/bots/${botId}/conversations`, {});
  const root = '/api/v1/conversations';
  const send = (text: string, delegated = false) =>
    stream(`${root}/messages`, {
      raw_text: text,
      execution: 'harness',
      confirmed_timezone: 'Asia/Shanghai',
      conversation_id: conversationId,
      ...(delegated
        ? { authorization_revision: 'delegation/1', workspace_ids: [workspaceId] }
        : {}),
    });
  const source = await send(registrationText, true);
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
  const deps = {
    pool: db.pool,
    timeContext: loadTimeContext(hostEnv.TZDB_VERSION),
    harness,
    runDriver: createRunDriver(db.pool),
    modelTransport: createUserModelTransport,
  };
  const {
    rows: [clock],
  } = await db.pool.query<{ remaining_ms: number }>(
    `SELECT ceil(extract(epoch FROM ($1::timestamptz - clock_timestamp())) * 1000)::int
       AS remaining_ms`,
    [scheduled.due_at],
  );
  assert.ok(clock);
  await Bun.sleep(Math.max(0, clock.remaining_ms));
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
  assert.equal((await request(`${runUrl}/actions/resume`, resume)).status, 409);
  const { detail } = await getApprovalDetail(db, session.userId, approvalId);
  await json(`/api/v1/approvals/${approvalId}/actions/confirm`, {
    presentation_hash: detail.presentation_hash,
    seen_content: detail.echo_text,
    idempotency_key: randomUUID(),
  });
  const resumed = await stream(`${runUrl}/actions/resume`, resume);
  assert.equal(resumed.at(-1)?.type, 'thread.completed', JSON.stringify(resumed));
  assert.equal((await json(runUrl)).status, 'done');
  assert.equal(approvalCalls, 2);

  await runFollowupTick(deps);
  assert.deepEqual(modelErrors, []);
  assert.deepEqual(await getPlan(), cancelled);
  const facts = await db.pool.query(
    `SELECT
       ARRAY(SELECT id FROM agent_runs WHERE conversation_id=$1 ORDER BY id) AS runs,
       (SELECT count(*)::int FROM tool_invocations t JOIN agent_runs r ON r.id=t.run_id
         WHERE r.conversation_id=$1 AND t.tool_id='workspace_read') AS reads,
       ARRAY(SELECT run_id FROM agent_event_inbox WHERE conversation_id=$1
         AND source='followup' AND source_key=$2) AS handoffs`,
    [conversationId, queued.followup_id],
  );
  assert.deepEqual(facts.rows, [
    { runs: [sourceRunId, waitingRunId].sort(), reads: 0, handoffs: [null] },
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
  await db.close();
}
