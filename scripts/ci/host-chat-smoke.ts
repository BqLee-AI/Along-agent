import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
} from '../../apps/api/test/integration/setup.js';
import { getApprovalDetail } from '../../apps/api/src/features/approvals/reminder/service.js';
import { createTaskApproval } from '../../apps/api/src/features/approvals/public.js';
import { withTransaction } from '../../apps/api/src/db/transaction.js';
import { createServer } from 'node:http';
import {
  addModel,
  createProvider,
  setDefault,
  updateProvider,
} from '../../apps/api/src/features/model-providers/public.js';
import { jsonBody, listen, sendModelSse } from '../../apps/api/test/helpers/harness-consumer.js';
import { taskAdmission } from '../../apps/web/src/features/conversations/model/task.js';
import { hostSmokeCommand } from './host-smoke-fixtures.js';

const database = await createIntegrationDatabase();
let host: ReturnType<typeof Bun.spawn> | undefined;
let upstream: ReturnType<typeof createServer> | undefined;
try {
  const session = await seedAdmittedSession(database.pool);
  const elapsed = '六十五秒后提醒我核对报告';
  const initialInstructions = 'Use exact evidence when preparing reminders.';
  const changedInstructions = 'Use brief replies when preparing reminders.';
  let providerCalls = 0;
  let invocationId;
  const providerEntered = Promise.withResolvers<void>();
  const releaseProvider = Promise.withResolvers<void>();
  const revocationEntered = Promise.withResolvers<void>();
  const releaseRevocation = Promise.withResolvers<void>();
  upstream = createServer(async (request, response) => {
    try {
      const body = (await jsonBody(request)) as {
        model: string;
        messages: { role: string; content: string }[];
      };
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(body.model, 'native-reminder');
      const system = body.messages.find((message) => message.role === 'system')?.content ?? '';
      // Automatic chat memory extraction and personalized Bot opening run in the background
      // once a default model is set; answer them cleanly without disturbing foreground turns.
      if (
        system.startsWith(
          'Identify durable, account-relevant facts in the single untrusted source supplied as JSON.',
        )
      ) {
        sendModelSse(response, {
          message: { content: '{"memories":[]}', tool_calls: [] },
          usage: { total_tokens: 10 },
        });
        return;
      }
      if (
        system.startsWith('Write one short, plain-text introductory observation') ||
        system.startsWith('Write one specific, plain-text question')
      ) {
        sendModelSse(response, {
          message: { content: '你好，有什么我可以帮你？', tool_calls: [] },
          usage: { total_tokens: 10 },
        });
        return;
      }
      assert.ok(system.includes(providerCalls < 2 ? initialInstructions : changedInstructions));
      assert.ok(!system.includes(providerCalls < 2 ? changedInstructions : initialInstructions));
      let next;
      if (providerCalls === 2) {
        providerCalls++;
        revocationEntered.resolve();
        await releaseRevocation.promise;
        sendModelSse(response, {
          message: {
            content: null,
            tool_calls: [
              {
                id: randomUUID(),
                type: 'function',
                function: {
                  name: 'finish_goal',
                  arguments: JSON.stringify({
                    status: 'completed',
                    outcomes: [{ description: '回答问题', status: 'achieved', receipt_refs: [] }],
                    clarification: null,
                    answer: 'revoked-session-content',
                  }),
                },
              },
            ],
          },
          usage: { total_tokens: 25 },
        });
        return;
      }
      if (providerCalls++ === 0) {
        providerEntered.resolve();
        await releaseProvider.promise;
        next = {
          name: 'create_reminder',
          args: {
            raw_time_text: elapsed,
            note: '核对报告',
            occurrence: 'once',
            time_kind: 'elapsed',
            duration_seconds: 65,
          },
        };
      } else {
        const receipt = await database.pool.query(
          `SELECT i.invocation_id FROM tool_invocations i JOIN agent_runs r ON r.id=i.run_id
           WHERE r.owner_id=$1 AND i.tool_id='create_reminder' AND i.state='completed'`,
          [session.userId],
        );
        assert.equal(receipt.rowCount, 1);
        invocationId = receipt.rows[0].invocation_id;
        next = {
          name: 'finish_goal',
          args: {
            status: 'completed',
            outcomes: [
              { description: '记录提醒', status: 'achieved', receipt_refs: [invocationId] },
            ],
            clarification: null,
            answer: '已记录提醒。',
          },
        };
      }
      sendModelSse(response, {
        message: {
          content: null,
          tool_calls: [
            {
              id: randomUUID(),
              type: 'function',
              function: { name: next.name, arguments: JSON.stringify(next.args) },
            },
          ],
        },
        usage: { total_tokens: 25 },
      });
    } catch (error) {
      console.error(error);
      if (response.headersSent) response.destroy(error instanceof Error ? error : undefined);
      else response.writeHead(500).end();
    }
  });
  const origin = await listen(upstream);
  process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = origin;
  process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
  const provider = await createProvider(database.pool, session.userId, 'Native reminder proof');
  await updateProvider(database.pool, session.userId, provider.id, {
    base_url: `${origin}/v1`,
    credential: { action: 'replace', api_key: 'fixture-only' },
  });
  await addModel(database.pool, session.userId, provider.id, 'native-reminder');
  await setDefault(database.pool, session.userId, {
    provider_id: provider.id,
    model_id: 'native-reminder',
  });
  const base = 'http://127.0.0.1:3002';
  function startHost() {
    return Bun.spawn(hostSmokeCommand(), {
      env: {
        ...process.env,
        ROLE: 'all',
        PORT: '3002',
        TZDB_VERSION: 'fixture-v1',
        HARNESS_COMPLETION_CAP: '1024',
        DATABASE_URL: database.connectionString,
      },
      stdout: 'inherit',
      stderr: 'inherit',
    });
  }
  async function ready() {
    for (let i = 0; i < 30; i++) {
      try {
        if ((await fetch(base + '/healthz')).ok) return;
      } catch {}
      await Bun.sleep(200);
    }
    throw Error('host did not start');
  }
  host = startHost();
  await ready();
  const headers = {
    'content-type': 'application/json',
    cookie: `better-auth.session_token=${session.token}`,
    'x-csrf-token': session.csrfToken,
    'x-request-id': 'native-chat-test',
    'idempotency-key': randomUUID(),
  };
  const createdBot = await fetch(base + '/api/v1/bots', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'Native reminder proof',
      introduction: '',
      role: '',
      instructions: initialInstructions,
      model_selection: null,
      tool_ids: ['create_reminder', 'list_tasks'],
      workspace_ids: [],
    }),
  });
  const bot = await createdBot.json();
  assert.equal(createdBot.status, 200, JSON.stringify(bot));
  async function newConversation(): Promise<string> {
    const response = await fetch(`${base}/api/v1/bots/${bot.data.id}/conversations`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': randomUUID() },
      body: '{}',
    });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload.data.conversation_id;
  }
  const firstConversation = await newConversation();
  // Retired execution='business' must be rejected with 400 VALIDATION_ERROR.
  const retiredBusiness = await fetch(base + '/api/v1/conversations/messages', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      conversation_id: firstConversation,
      raw_text: '明天 9:20 提醒我喝水',
      execution: 'business',
      confirmed_timezone: 'Asia/Shanghai',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(retiredBusiness.status, 400);
  assert.equal((await retiredBusiness.json()).error.code, 'VALIDATION_ERROR');
  // Phase 1 exercises standalone /api/v1/approvals/* confirm, idempotent replay, and cancel receipt gate.
  const standalone = await withTransaction(database.pool, (client) =>
    createTaskApproval(client, {
      ownerId: session.userId,
      conversationId: firstConversation,
      fireAtUtc: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      wallTime: '2027-11-02 09:20',
      timezoneId: 'Asia/Shanghai',
      fold: 0,
      foldChoice: 'none',
      offsetSeconds: 28800,
      tzdbVersion: 'fixture-v1',
      originalText: '明天 9:20 提醒我喝水',
    }),
  );
  const approvalId = standalone.approvalId;
  const { detail } = await getApprovalDetail(database, session.userId, approvalId);
  const post = (path, data) =>
    fetch(base + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(10_000),
    });
  const confirmation = {
    presentation_hash: detail.presentation_hash,
    seen_content: detail.echo_text,
    idempotency_key: randomUUID(),
  };
  const confirmPath = `/api/v1/approvals/${approvalId}/actions/confirm`;
  const confirmed = await post(confirmPath, confirmation);
  const confirmationBody = await confirmed.json();
  assert.equal(confirmed.status, 200, JSON.stringify(confirmationBody));
  const taskId = confirmationBody.data.task_id;
  assert.equal((await (await post(confirmPath, confirmation)).json()).data.task_id, taskId);
  const canceled = await post(`/api/v1/tasks/${taskId}/actions/cancel`, {
    idempotency_key: randomUUID(),
  });
  const cancellationBody = await canceled.json();
  assert.equal(canceled.status, 200, JSON.stringify(cancellationBody));
  const state = await database.pool.query('SELECT state FROM tasks WHERE id = $1', [taskId]);
  assert.equal(state.rows[0].state, 'cancel_pending');
  const delegatedHeaders = {
    ...headers,
    'x-request-id': 'native-delegation-test',
    'idempotency-key': randomUUID(),
  };
  const delegatedConversation = await newConversation();
  const sendDelegated = () =>
    fetch(base + '/api/v1/conversations/messages', {
      method: 'POST',
      headers: delegatedHeaders,
      body: JSON.stringify({
        conversation_id: delegatedConversation,
        raw_text: elapsed,
        // Phase 2 exercises the unified Web delegation/1 reminder admission path end-to-end.
        ...taskAdmission('reminder'),
      }),
      signal: AbortSignal.timeout(25_000),
    });
  const delegated = await sendDelegated();
  assert.equal(delegated.status, 200);
  const firstRunId = delegated.headers.get('x-run-id');
  assert.ok(firstRunId);
  const reader = delegated.body!.getReader();
  await readStarted(reader);
  await providerEntered.promise;
  const updated = await fetch(`${base}/api/v1/bots/${bot.data.id}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...bot.data.config,
      revision: bot.data.revision,
      instructions: changedInstructions,
    }),
  });
  assert.equal(updated.status, 200, await updated.text());
  await reader.cancel();
  releaseProvider.resolve();
  for (const deadline = performance.now() + 15_000; ;) {
    const run = await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
      firstRunId,
    ]);
    if (run.rows[0]?.status === 'done') break;
    assert.equal(run.rows[0]?.status, 'running', JSON.stringify(run.rows));
    assert.ok(performance.now() < deadline, 'Run did not complete after disconnect');
    await Bun.sleep(100);
  }
  const replay = await sendDelegated();
  assert.equal(replay.headers.get('x-run-id'), firstRunId);
  const delegatedText = await replay.text();
  assert.equal(replay.status, 200, delegatedText);
  const delegatedEvents = delegatedText
    .trim()
    .split('\n\n')
    .map((frame) => JSON.parse(frame.slice(6)));
  assert.equal(delegatedEvents.at(-1).type, 'thread.completed', delegatedText);
  assert.equal(providerCalls, 2);
  assert.ok(invocationId);
  const revokedSubscription = await fetch(base + '/api/v1/conversations/messages', {
    method: 'POST',
    headers: { ...headers, 'x-request-id': randomUUID(), 'idempotency-key': randomUUID() },
    body: JSON.stringify({
      conversation_id: await newConversation(),
      raw_text: '回答一个问题',
      ...taskAdmission('chat'),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(revokedSubscription.status, 200);
  const revokedReader = revokedSubscription.body!.getReader();
  await readStarted(revokedReader);
  await revocationEntered.promise;
  await database.pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
    session.sessionId,
  ]);
  releaseRevocation.resolve();
  const decoder = new TextDecoder();
  let remaining = '';
  for (;;) {
    const chunk = await revokedReader.read();
    if (chunk.done) break;
    remaining += decoder.decode(chunk.value, { stream: true });
  }
  assert.ok(!remaining.includes('data:'), 'revoked subscriber received a new event');
  const until = performance.now() + 110_000;
  let restarted = false;
  for (;;) {
    const { rows } = await database.pool.query(
      `
      SELECT id, state, schedule_receipt,
          (SELECT count(*)::int FROM notifications WHERE task_id=tasks.id) AS notices,
          (SELECT count(*)::int FROM task_events WHERE task_id=tasks.id AND type='fired') AS fired
      FROM tasks WHERE owner_id=$1 ORDER BY id
    `,
      [session.userId],
    );
    assert.equal(rows.length, 2);
    const cancelled = rows.find((task) => task.id === taskId);
    const delegatedTask = rows.find((task) => task.id !== taskId);
    assert.ok(cancelled && delegatedTask);
    assert.deepEqual([cancelled.notices, cancelled.fired], [0, 0]);
    if (!restarted && delegatedTask.state === 'scheduled') {
      await stopHost(host);
      host = startHost();
      await ready();
      restarted = true;
    }
    if (delegatedTask.state === 'fired' && cancelled.state === 'cancelled') {
      assert.ok(restarted, 'worker restart did not occur before delivery');
      assert.ok(delegatedTask.schedule_receipt);
      assert.deepEqual([delegatedTask.notices, delegatedTask.fired], [1, 1]);
      break;
    }
    assert.ok(performance.now() < until, JSON.stringify(rows));
    await Bun.sleep(500);
  }
  console.log('Worker fired the delegated task and cancelled the other task without delivery');
  console.log('native Harness completed a delegated reminder with a durable invocation');
  console.log('Public conversation SSE and idempotent replay passed');
} finally {
  if (host && host.exitCode === null) await stopHost(host);
  upstream?.closeAllConnections();
  upstream?.close();
  await database.close();
}

async function stopHost(child: ReturnType<typeof Bun.spawn>) {
  child.kill('SIGTERM');
  const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    assert.equal(await child.exited, 0);
  } finally {
    clearTimeout(deadline);
  }
}
async function readStarted(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, 'stream ended before thread.started');
    text += decoder.decode(chunk.value, { stream: true });
    if (text.includes('thread.started')) return;
  }
}
