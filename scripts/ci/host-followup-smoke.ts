import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FollowupPageSchema, type FollowupListedPayload } from '@along/contracts';
import type { Subprocess } from 'bun';
import {
  frames,
  jsonBody,
  sendModelSse,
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

// Linux release proof. The deterministic model uses the production provider protocol.
// Aborting HTTP simulates an absent subscriber, not a browser test.
const setsid = Bun.which('setsid');
assert.ok(process.platform === 'linux' && setsid, 'requires the Linux release and setsid');
const batchOnly = process.argv.includes('--batch');

const database = await createIntegrationDatabase();
const workspace = await mkdtemp(join(tmpdir(), 'along-followup-smoke-'));
const registry = join(workspace, 'registry.json');
const workspaceId = randomUUID();
const condition = '验收清单有缺项';
const root = '/api/v1/conversations';
const base = 'http://127.0.0.1:3004';
const apiOrigin = 'http://localhost:3000';
const cases = new Map<string, Scenario>();
const failures: unknown[] = [];
const processes = new Map<string, Subprocess>();
const faultKey = createHash('sha256').update(workspaceId).digest().readUInt32BE(0) & 0x7fffffff;

interface ModelMessage {
  role: string;
  content: string | null;
}

interface Observation {
  invocation_id: string;
  tool_id: string;
  result: {
    status: string;
    result?: {
      kind: string;
      followup_id?: string;
      due_at?: string;
      expires_at?: string;
      workspace_id?: string;
      path?: string;
      content?: string;
      version?: string;
      byte_length?: number;
      reason?: string;
    };
  };
}

type Report = FollowupListedPayload['followups'][number];
interface Scenario {
  path: string;
  rawTime: string;
  text: string;
  expectedBytes?: string;
  crashAfterRead: boolean;
  finishGate?: Promise<void>;
  dueCalls: number;
  registrations: number;
  registration?: Observation;
  read?: Observation;
  heldResponse?: { closed: boolean };
}
interface Registered {
  scenario: Scenario;
  conversationId: string;
  sourceRunId: string;
  plan: Report;
}
interface Facts {
  plan_status: string;
  event_id: string | null;
  event_created_at: Date | null;
  handed_off_at: Date | null;
  run_id: string | null;
  source_run_id: string;
  same_input: boolean | null;
  event_count: number;
  run_count: number;
  attempt_count: number;
  reads: Array<{ id: string; state: string; outcome: string }>;
  read_invocation_id: string | null;
  notice_id: string | null;
  notice_count: number;
  users: string[];
  background_messages: number;
}

function observation(messages: ModelMessage[], tool: string): Observation | undefined {
  for (const { content } of messages) {
    if (!content) continue;
    const start = content.indexOf('{');
    if (start < 0) continue;
    try {
      const value = JSON.parse(content.slice(start)) as Observation;
      if (value.tool_id === tool && typeof value.invocation_id === 'string') return value;
    } catch {
      // Ordinary chat and system prompts are not typed observations.
    }
  }
}

function goal(answer: string, receipt?: string) {
  return {
    status: receipt ? 'completed' : 'blocked',
    clarification: null,
    answer,
    outcomes: [
      {
        description: receipt ? '完成本次委托。' : '本次无法读取指定资料。',
        status: receipt ? 'achieved' : 'not_done',
        receipt_refs: receipt ? [receipt] : [],
      },
    ],
  };
}

const upstream = createServer(async (req, res) => {
  try {
    const { messages, tools } = (await jsonBody(req)) as {
      messages: ModelMessage[];
      tools: Array<{ function: { name: string } }>;
    };
    // Automatic chat memory extraction and personalized Bot opening run in the background
    // once a default model is set; answer them cleanly without disturbing foreground turns.
    if (
      messages.some(
        ({ role, content }) =>
          role === 'system' &&
          content?.startsWith(
            'Identify durable, account-relevant facts in the single untrusted source supplied as JSON.',
          ),
      )
    ) {
      sendModelSse(res, {
        message: { content: '{"memories":[]}', tool_calls: [] },
        usage: { total_tokens: 10 },
      });
      return;
    }
    if (
      messages.some(
        ({ role, content }) =>
          role === 'system' &&
          (content?.startsWith('Write one short, plain-text introductory observation') ||
            content?.startsWith('Write one specific, plain-text question')),
      )
    ) {
      sendModelSse(res, {
        message: { content: '你好，有什么我可以帮你？', tool_calls: [] },
        usage: { total_tokens: 10 },
      });
      return;
    }
    const wake = messages.find(
      ({ role, content }) =>
        role === 'system' && content?.startsWith('This is the scheduled read-only check'),
    );
    const scenario = [...cases.values()].find(({ text, path }) =>
      wake
        ? wake.content!.includes(JSON.stringify(path))
        : messages.some(({ role, content }) => role === 'user' && content?.includes(text)),
    );
    assert.ok(scenario, 'provider request did not bind to a known source');
    const args = { workspace_id: workspaceId, path: scenario.path };
    let name: string;
    let params: unknown;
    if (wake) {
      const allowed = tools.map(({ function: tool }) => tool.name);
      assert.ok(allowed.includes('workspace_read') && allowed.includes('finish_goal'));
      assert.ok(
        !allowed.some((tool) =>
          ['register_followup', 'cancel_followup', 'workspace_create'].includes(tool),
        ),
      );
      assert.deepEqual(JSON.parse(wake.content!.slice(wake.content!.lastIndexOf('\n') + 1)), {
        ...args,
        condition,
      });
      const round = ++scenario.dueCalls;
      const read = observation(messages, 'workspace_read');
      if (round === 1) {
        assert.equal(read, undefined, 'wake received a read before executing the tool');
        name = 'workspace_read';
        params = args;
      } else {
        assert.equal(round, 2, `${scenario.path} made an extra due-time inference`);
        assert.ok(read, 'the tool result did not reach the model');
        scenario.read = read;
        if (scenario.expectedBytes === undefined) {
          assert.equal(read.result.status, 'ok');
          assert.equal(read.result.result?.kind, 'operation_error');
          assert.equal(read.result.result.path, scenario.path);
          assert.equal(read.result.result.reason, 'not_found');
          assert.equal(read.result.result.content, undefined);
          name = 'finish_goal';
          params = goal('无法读取');
        } else {
          const result = read.result.result;
          assert.equal(read.result.status, 'ok');
          assert.ok(result);
          assert.equal(result.kind, 'read');
          assert.equal(result.workspace_id, workspaceId);
          assert.equal(result.path, scenario.path);
          assert.equal(result.content, scenario.expectedBytes);
          assert.equal(result.version, createHash('sha256').update(result.content).digest('hex'));
          assert.equal(result.byte_length, Buffer.byteLength(result.content));
          if (scenario.crashAfterRead) {
            const held = { closed: false };
            scenario.heldResponse = held;
            res.once('close', () => {
              held.closed = true;
            });
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(': holding after accepted read\n\n');
            return;
          }
          await scenario.finishGate;
          name = 'finish_goal';
          params = goal(
            result.content.includes('验收签名：缺失') ? 'condition_met' : 'condition_not_met',
            read.invocation_id,
          );
        }
      }
    } else {
      const receipt = observation(messages, 'register_followup');
      if (++scenario.registrations === 1) {
        assert.equal(receipt, undefined);
        name = 'register_followup';
        params = { ...args, condition, raw_time_text: scenario.rawTime };
      } else {
        assert.equal(scenario.registrations, 2);
        assert.ok(receipt);
        assert.equal(receipt.result.status, 'ok');
        assert.equal(receipt.result.result?.kind, 'followup_registered');
        scenario.registration = receipt;
        name = 'finish_goal';
        params = goal('已登记一次复查。', receipt.invocation_id);
      }
    }
    sendNativeSmokeReply(res, { content: null, name, args: params, totalTokens: 20 });
  } catch (error) {
    failures.push(error);
    res.destroy();
  }
});

function checkModel() {
  if (failures.length)
    throw new AggregateError(failures, 'controlled model observed invalid behavior');
}

async function until<T>(
  label: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeout = 40_000,
) {
  const deadline = performance.now() + timeout;
  while (true) {
    checkModel();
    const value = await read();
    if (done(value)) return value;
    if (performance.now() >= deadline) throw new Error(`${label}: ${JSON.stringify(value)}`);
    for (const [tag, child] of processes)
      assert.deepEqual([child.exitCode, child.signalCode], [null, null], `${tag} exited`);
    await Bun.sleep(100);
  }
}

function launch(tag: string, role: 'api' | 'worker') {
  const connection = new URL(database.connectionString);
  connection.searchParams.set('application_name', tag);
  // PostgreSQL must notice a dead client while blocked inside an autocommit
  // statement; otherwise removing our latch can let a dead worker still commit.
  connection.searchParams.set(
    'options',
    `${connection.searchParams.get('options')} -cclient_connection_check_interval=100`,
  );
  const env = {
    ...process.env,
    ROLE: role,
    PORT: '3004',
    DATABASE_URL: connection.toString(),
    TZDB_VERSION: 'fixture-v1',
    APP_ORIGIN: apiOrigin,
    WORKSPACE_REGISTRY_FILE: registry,
    HARNESS_COMPLETION_CAP: '1024',
    // This probe uses a separate HTTP listener, even when the outer host serves TLS.
    ALONG_HOST_TLS_CERT: undefined,
    ALONG_HOST_TLS_KEY: undefined,
  };
  // A fresh process group lets the fault kill the real role and its descendants.
  processes.set(
    tag,
    Bun.spawn([setsid!, ...hostSmokeCommand()], { env, stdout: 'inherit', stderr: 'inherit' }),
  );
}

async function stop(tag: string, force = false) {
  const proc = processes.get(tag);
  assert.ok(proc, `unknown process ${tag}`);
  processes.delete(tag);
  if (proc.exitCode === null && proc.signalCode === null) {
    if (force) process.kill(-proc.pid, 'SIGKILL');
    else proc.kill('SIGTERM');
    if (!force) {
      const exit = await Promise.race([proc.exited, Bun.sleep(5_000).then(() => null)]);
      if (exit === null) process.kill(-proc.pid, 'SIGKILL');
    }
  }
  await proc.exited;
  if (force) assert.equal(proc.signalCode, 'SIGKILL', `${tag} must be killed, not shut down`);
}

async function inspect(entry: Registered): Promise<Facts> {
  const {
    rows: [row],
  } = await database.pool.query<Facts>(
    `SELECT f.status AS plan_status, e.id AS event_id, e.created_at AS event_created_at,
       e.handed_off_at, e.run_id, f.source_run_id, r.input_message_id=f.input_message_id AS same_input,
       (SELECT count(*)::int FROM agent_event_inbox WHERE owner_id=f.owner_id
          AND conversation_id=f.conversation_id AND source='followup') AS event_count,
       (SELECT count(*)::int FROM agent_runs WHERE conversation_id=f.conversation_id) AS run_count,
       (SELECT count(*)::int FROM run_attempts WHERE run_id=e.run_id) AS attempt_count,
       ARRAY(SELECT jsonb_build_object('id',invocation_id,'state',state,'outcome',outcome_kind)
         FROM tool_invocations WHERE run_id=e.run_id AND tool_id='workspace_read') AS reads,
       x.read_invocation_id, n.id AS notice_id,
       (SELECT count(*)::int FROM agent_followup_notices WHERE followup_id=f.id) AS notice_count,
       ARRAY(SELECT content FROM messages WHERE conversation_id=f.conversation_id AND role='user') AS users,
       (SELECT count(*)::int FROM messages WHERE source_run_id=e.run_id) AS background_messages
     FROM agent_followups f LEFT JOIN agent_event_inbox e
       ON e.source='followup' AND e.source_key=f.id::text AND e.owner_id=f.owner_id
         AND e.conversation_id=f.conversation_id AND e.payload_hash=f.payload_hash
     LEFT JOIN agent_runs r ON r.id=e.run_id
     LEFT JOIN agent_followup_results x ON x.followup_id=f.id AND x.run_id=e.run_id
     LEFT JOIN agent_followup_notices n ON n.followup_id=f.id
     WHERE f.id=$1`,
    [entry.plan.followup_id],
  );
  assert.ok(row);
  return row;
}

// Install a test-only latch in the isolated schema. The trigger never changes a
// row or fabricates a result; it pauses a real statement at a real commit boundary.
async function faultWindow(
  stage: number,
  table: 'agent_event_inbox' | 'agent_followup_notices',
  operation: 'BEFORE INSERT' | 'BEFORE UPDATE' | 'AFTER INSERT',
  predicate: string,
  start: () => void | Promise<void>,
  observe: (worker: string) => Promise<void>,
) {
  const latch = await database.pool.connect();
  try {
    await latch.query('SELECT pg_advisory_lock($1::int,$2::int)', [faultKey, stage]);
    // nextval is intentionally nontransactional: a replacement must never stop
    // in the same latch if another worker reaches it during crash cleanup.
    await database.pool.query(`CREATE SEQUENCE smoke_latch_hits;
      CREATE FUNCTION smoke_latch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('smoke_latch_hits') = 1 THEN
          PERFORM pg_advisory_xact_lock(${faultKey}, ${stage});
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER smoke_latch ${operation} ON ${table}
        FOR EACH ROW WHEN (${predicate}) EXECUTE FUNCTION smoke_latch()`);
    await start();
    const blocked = await until(
      `fault window ${stage} not reached`,
      async () => {
        const {
          rows: [row],
        } = await database.pool.query<{ pid: number; application_name: string }>(
          `SELECT a.pid,a.application_name FROM pg_locks l JOIN pg_stat_activity a USING(pid)
         WHERE l.locktype='advisory' AND l.objsubid=2 AND l.classid=$1::oid AND l.objid=$2::oid
           AND NOT l.granted`,
          [faultKey, stage],
        );
        return row;
      },
      Boolean,
      stage === 3 ? 110_000 : 40_000,
    );
    assert.ok(blocked);
    await observe(blocked.application_name);
    await stop(blocked.application_name, true);
    await until(
      `worker database session survived fault ${stage}`,
      async () => {
        const { rowCount } = await database.pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE pid=$1',
          [blocked.pid],
        );
        return rowCount;
      },
      (count) => count === 0,
      8_000,
    );
    await database.pool.query(`DROP TRIGGER smoke_latch ON ${table};
      DROP FUNCTION smoke_latch(); DROP SEQUENCE smoke_latch_hits`);
  } finally {
    // Destroy the dedicated client so even an assertion failure releases the latch.
    latch.release(true);
  }
}

smoke: try {
  const session = await seedAdmittedSession(database.pool);
  const names = [
    'recovered',
    'silent',
    'missing-item',
    'unreadable',
    'revoked',
    'cancelled',
    'expired',
    'interrupted',
  ];
  const paths = names.map((name) => `${name}.txt`);
  await Promise.all(paths.map((path) => writeFile(join(workspace, path), '登记之前的草稿。\n')));
  await writeFile(
    registry,
    JSON.stringify([
      {
        owner_id: session.userId,
        workspace_id: workspaceId,
        label: '验收资料',
        root: workspace,
        readable_paths: paths,
        writable_paths: [],
      },
    ]),
  );
  await configureNativeSmokeModel(
    database.pool,
    session.userId,
    upstream,
    'Follow-up smoke probe',
    'followup-smoke',
  );
  const { get, post } = createNativeSmokeClient(base, session, {
    timeoutMs: 12_000,
    origin: apiOrigin,
    jsonOnGet: true,
  });
  async function json<T>(path: string, body?: unknown): Promise<T> {
    const response = await (body === undefined ? get(path) : post(path, body));
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    const envelope = JSON.parse(text) as { code: number; data: T; error: unknown };
    assert.equal(envelope.code, 0, text);
    assert.equal(envelope.error, null, text);
    return envelope.data;
  }
  async function report(conversationId: string): Promise<Report> {
    const page = FollowupPageSchema.parse(await json(`${root}/${conversationId}/followups`));
    assert.equal(page.followups.length, 1);
    return page.followups[0]!;
  }
  launch('followup-api', 'api');
  await until(
    'follow-up API did not become ready',
    () =>
      get('/readyz').then(
        (r) => r.ok,
        () => false,
      ),
    Boolean,
    10_000,
  );
  const config = {
    name: 'Native follow-up Bot',
    introduction: '',
    role: '',
    instructions: '',
    model_selection: null,
    tool_ids: [
      'register_followup',
      'list_followups',
      'cancel_followup',
      'workspace_read',
      'finish_goal',
    ],
    workspace_ids: [workspaceId],
  };
  const { id: botId } = await json<{ id: string }>('/api/v1/bots', config);
  const { id: revokedBot } = await json<{ id: string }>('/api/v1/bots', {
    ...config,
    name: 'Revoked follow-up Bot',
  });
  const complete = '验收签名：已归档\n批次：随访验收-α\n';
  const missing = '验收签名：缺失\n批次：随访验收-β\n';
  async function register(
    name: string,
    expectedBytes?: string,
    options: { revoke?: boolean; rawTime?: string; windowSeconds?: number; crash?: boolean } = {},
  ): Promise<Registered> {
    const path = `${name}.txt`;
    const bot = options.revoke ? revokedBot : botId;
    const { conversation_id: conversationId } = await json<{ conversation_id: string }>(
      `/api/v1/bots/${bot}/conversations`,
      {},
    );
    const rawTime = options.rawTime ?? '15秒后';
    const window = options.windowSeconds ? `，复查有效期为${options.windowSeconds}秒` : '';
    const text = `请在${rawTime}复查${path}，只在${condition}时通知我${window}。`;
    const scenario = {
      path,
      rawTime,
      text,
      expectedBytes,
      crashAfterRead: !!options.crash,
      dueCalls: 0,
      registrations: 0,
    };
    cases.set(path, scenario);
    const tab = new AbortController();
    let events;
    try {
      const reply = await post(
        root + '/messages',
        {
          raw_text: text,
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          workspace_ids: [workspaceId],
        },
        { signal: tab.signal },
      );
      const body = await reply.text();
      checkModel();
      assert.equal(reply.status, 200, body);
      assert.match(reply.headers.get('content-type') ?? '', /^text\/event-stream/);
      events = frames(body);
      assert.equal(events.at(-1)?.type, 'thread.completed', body);
    } finally {
      tab.abort(); // no live chat stream while awaiting the actual scheduled time
    }
    const sourceRunId = started(events).run_id;
    const plan = await report(conversationId);
    const entry = { scenario, conversationId, sourceRunId, plan };
    const receipt = cases.get(path)?.registration?.result.result;
    assert.ok(receipt);
    assert.deepEqual(
      [plan.followup_id, plan.due_at, plan.expires_at],
      [receipt.followup_id, receipt.due_at, receipt.expires_at],
    );
    assert.deepEqual(
      [plan.status, plan.outcome, plan.delivery_status, plan.path, plan.condition],
      ['scheduled', null, null, path, condition],
    );
    assert.ok(
      Date.parse(plan.due_at) > Date.now(),
      'registration or subscriber close missed the deadline',
    );
    const facts = await inspect(entry);
    assert.deepEqual([facts.event_count, facts.run_count, scenario.dueCalls], [0, 1, 0]);
    if (expectedBytes !== undefined) await writeFile(join(workspace, path), expectedBytes);
    return entry;
  }
  async function settled(entry: Registered, done: (value: Report) => boolean, timeout?: number) {
    return until(
      `${entry.scenario.path} did not settle`,
      () => report(entry.conversationId),
      done,
      timeout,
    );
  }
  async function verifyRun(entry: Registered, view: Report, notice = false) {
    const facts = await inspect(entry);
    assert.ok(facts.event_id && facts.event_created_at && facts.handed_off_at && facts.run_id);
    assert.ok(facts.event_created_at.getTime() >= Date.parse(entry.plan.due_at));
    assert.ok(facts.handed_off_at >= facts.event_created_at);
    assert.equal(facts.source_run_id, entry.sourceRunId);
    assert.notEqual(facts.run_id, entry.sourceRunId);
    assert.equal(facts.run_id, view.run_id);
    assert.equal(facts.same_input, true);
    assert.deepEqual(facts.users, [entry.scenario.text]);
    assert.deepEqual(
      [facts.event_count, facts.run_count, facts.attempt_count, facts.background_messages],
      [1, 2, 1, 0],
    );
    assert.equal(facts.notice_count, Number(notice));
    assert.equal(view.receipt_id, notice ? `inapp:${facts.notice_id}` : null);
    if (notice) assert.ok(facts.notice_id);
    const observed = entry.scenario.read;
    assert.ok(observed);
    assert.deepEqual(
      facts.reads.map(({ id, state }) => [id, state]),
      [[observed.invocation_id, 'completed']],
    );
    assert.equal(
      facts.read_invocation_id,
      view.outcome?.startsWith('condition_') ? observed.invocation_id : null,
    );
    assert.equal(entry.scenario.dueCalls, 2);
    return facts;
  }
  async function verifyNoRun(entry: Registered, eventCount: number) {
    const facts = await inspect(entry);
    assert.deepEqual(facts.users, [entry.scenario.text]);
    assert.deepEqual(
      [
        facts.event_count,
        facts.run_count,
        facts.attempt_count,
        facts.notice_count,
        entry.scenario.dueCalls,
      ],
      [eventCount, 1, 0, 0, 0],
    );
    assert.equal(facts.run_id, null);
  }

  if (batchOnly) {
    const { rows } = await database.pool.query<{ due: Date; wall: string }>(
      `SELECT due, to_char(due AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:MI:SS') AS wall
       FROM (SELECT date_trunc('second', clock_timestamp()) + interval '10 seconds' AS due) clock`,
    );
    const { due, wall } = rows[0]!;
    const burst = await Promise.all(
      names
        .slice(0, 4)
        .map((name) => register(name, complete, { rawTime: `${wall} 北京时间`, windowSeconds: 1 })),
    );
    for (const { plan } of burst) {
      assert.equal(Date.parse(plan.due_at), due.getTime());
      assert.equal(Date.parse(plan.expires_at), due.getTime() + 1_000);
    }
    launch('followup-batch', 'worker');
    await Promise.all(
      burst.map(async (entry) => {
        const view = await settled(entry, (value) => value.outcome !== null, 15_000);
        assert.equal(view.outcome, 'condition_not_met');
        await verifyRun(entry, view);
      }),
    );
    checkModel();
    console.log('Follow-up batch: four real Harness Runs completed in one shared due window.');
    break smoke;
  }

  const recovered = await register('recovered', complete);
  const key = recovered.plan.followup_id;
  await faultWindow(
    1,
    'agent_event_inbox',
    'BEFORE INSERT',
    `NEW.source='followup' AND NEW.source_key='${key}'`,
    () => launch('schedule-victim', 'worker'),
    async (worker) => {
      assert.equal(worker, 'schedule-victim');
      assert.equal((await inspect(recovered)).plan_status, 'scheduled');
      await verifyNoRun(recovered, 0);
    },
  );
  assert.equal((await inspect(recovered)).plan_status, 'scheduled');
  await verifyNoRun(recovered, 0);

  await faultWindow(
    2,
    'agent_event_inbox',
    'BEFORE UPDATE',
    `NEW.source='followup' AND NEW.source_key='${key}' AND NEW.run_id IS NOT NULL`,
    () => launch('handoff-victim', 'worker'),
    async (worker) => {
      assert.equal(worker, 'handoff-victim');
      assert.equal((await inspect(recovered)).plan_status, 'queued');
      await verifyNoRun(recovered, 1);
    },
  );
  const prior = await inspect(recovered);
  assert.ok(prior.event_id);
  await verifyNoRun(recovered, 1);

  // These are normal user inputs and filesystem changes, not database state edits.
  const silent = await register('silent', complete);
  const positive = await register('missing-item', missing);
  const unreadable = await register('unreadable');
  const revoked = await register('revoked', missing, { revoke: true });
  const cancelled = await register('cancelled', missing);
  const expired = await register('expired', missing, { windowSeconds: 1 });
  await rm(join(workspace, unreadable.scenario.path));
  await json(`/api/v1/bots/${revokedBot}`, {
    ...config,
    name: 'Revoked follow-up Bot',
    revision: 1,
    tool_ids: ['finish_goal'],
    workspace_ids: [],
  });
  await json(
    `${root}/${cancelled.conversationId}/followups/${cancelled.plan.followup_id}/actions/cancel`,
    {},
  );
  // Intentionally miss the one-second validity window with no worker running.
  await database.pool.query(
    'SELECT pg_sleep(GREATEST(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))',
    [expired.plan.expires_at],
  );
  const positiveFinish = Promise.withResolvers<void>();
  positive.scenario.finishGate = positiveFinish.promise;
  await faultWindow(
    3,
    'agent_followup_notices',
    'AFTER INSERT',
    `NEW.followup_id='${positive.plan.followup_id}'`,
    async () => {
      // Hold the ordinary owner configuration lock until both production
      // workers try the recovered event. Merely starting both need not contend.
      const contenderLatch = await database.pool.connect();
      try {
        await contenderLatch.query('BEGIN');
        await contenderLatch.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          session.userId,
        ]);
        launch('followup-a', 'worker');
        launch('followup-b', 'worker');
        await until(
          'both workers did not contend on the queued event',
          async () => {
            const { rows } = await database.pool.query<{ application_name: string }>(
              `SELECT DISTINCT application_name FROM pg_stat_activity
               WHERE application_name IN ('followup-a','followup-b')
                 AND wait_event_type='Lock' AND wait_event='advisory'
                 AND query LIKE 'SELECT pg_advisory_xact_lock(hashtextextended%'`,
            );
            return rows.map(({ application_name }) => application_name);
          },
          (workers) => workers.length === 2,
        );
        await verifyNoRun(recovered, 1);
        await contenderLatch.query('ROLLBACK');
      } finally {
        contenderLatch.release(true);
      }
      // A tick may start several Runs. Let the other Runs finish before
      // publishing the positive result that will trigger the deliberate kill.
      try {
        await Promise.all(
          [recovered, silent, unreadable].map((entry) =>
            settled(entry, (view) => view.outcome !== null),
          ),
        );
      } finally {
        positiveFinish.resolve();
      }
    },
    async () => {
      const view = await report(positive.conversationId);
      assert.deepEqual(
        [view.outcome, view.delivery_status, view.receipt_id],
        ['condition_met', 'pending', null],
      );
      await verifyRun(positive, view);
    },
  );
  // In-app intake is transactional, not an external send. Killing after INSERT
  // but before commit proves this invisible intake rolled back, not that an
  // externally ambiguous send is safe to retry.
  const success = await settled(positive, (view) => view.delivery_status === 'accepted');
  const accepted = await verifyRun(positive, success, true);
  const recoveredView = await settled(recovered, (view) => view.outcome !== null);
  assert.equal(recoveredView.outcome, 'condition_not_met');
  assert.equal(recoveredView.delivery_status, null);
  assert.equal((await verifyRun(recovered, recoveredView)).event_id, prior.event_id);
  const silentView = await settled(silent, (view) => view.outcome !== null);
  assert.equal(silentView.outcome, 'condition_not_met');
  assert.equal(silentView.delivery_status, null);
  await verifyRun(silent, silentView);
  const unreadableView = await settled(unreadable, (view) => view.outcome !== null);
  assert.deepEqual([unreadableView.outcome, unreadableView.delivery_status], ['needs_input', null]);
  await verifyRun(unreadable, unreadableView);
  const revokedView = await settled(revoked, (view) => view.status === 'rejected');
  assert.deepEqual(
    [revokedView.reason, revokedView.run_id, revokedView.receipt_id],
    ['bot_scope_revoked', null, null],
  );
  await verifyNoRun(revoked, 1);
  const expiredView = await settled(expired, (view) => view.status === 'expired');
  assert.deepEqual([expiredView.reason, expiredView.run_id], ['window_expired', null]);
  assert.equal((await inspect(expired)).plan_status, 'expired'); // scheduler consumed it, not just a derived HTTP timestamp
  await verifyNoRun(expired, 0);
  const cancelledView = await report(cancelled.conversationId);
  assert.deepEqual(
    [cancelledView.status, cancelledView.reason],
    ['cancelled', 'cancelled_by_owner'],
  );
  await verifyNoRun(cancelled, 0);

  // Stop the remaining workers before this case so the model gate identifies
  // exactly one production host/capability/Harness process group to kill.
  for (const tag of ['followup-a', 'followup-b']) if (processes.has(tag)) await stop(tag);
  const interrupted = await register('interrupted', missing, { crash: true });
  launch('run-victim', 'worker');
  await until(
    'missing provider hold after a real workspace read',
    async () => interrupted.scenario.heldResponse,
    Boolean,
  );
  const before = await report(interrupted.conversationId);
  assert.equal(before.status, 'running');
  const startedFacts = await verifyRun(interrupted, before);
  await stop('run-victim', true);
  await until(
    'abandoned provider request is still live',
    async () => interrupted.scenario.heldResponse?.closed,
    Boolean,
    8_000,
  );
  launch('recovery-a', 'worker');
  launch('recovery-b', 'worker');
  const after = await settled(
    interrupted,
    (view) => view.status === 'failed' && view.outcome === 'failed',
  );
  assert.deepEqual(
    [after.run_id, after.delivery_status, after.receipt_id],
    [before.run_id, null, null],
  );
  const closed = await verifyRun(interrupted, after);
  assert.equal(closed.event_id, startedFacts.event_id);
  assert.deepEqual(closed.reads, startedFacts.reads);
  const replay = await report(positive.conversationId);
  assert.deepEqual(replay, success);
  assert.equal((await verifyRun(positive, replay, true)).notice_id, accepted.notice_id);
  checkModel();
  console.log(
    'Follow-up smoke: naturally due, closed HTTP subscriber, exact workspace reads, silent/missing/unreadable/revoked/cancelled/expired, two workers, and four SIGKILL windows without duplicate Run/read/in-app intake. In-app acceptance does not prove user read.',
  );
} finally {
  try {
    await Promise.all([...processes.keys()].map((tag) => stop(tag)));
  } finally {
    upstream.closeAllConnections();
    upstream.close();
    try {
      await rm(workspace, { recursive: true, force: true });
    } finally {
      await database.close();
    }
  }
}
