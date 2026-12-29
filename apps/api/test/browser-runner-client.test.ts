import { afterEach, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  browserRunnerConfigured,
  postBrowserRunner,
} from '../src/platform/browser-runner-client.js';
import { interactiveBrowserQualified } from '../src/platform/browser-qualification.js';
import { callBrowserRunner, claimBrowserAction } from '../src/features/conversations/public.js';

const keys = [
  'BROWSER_RUNNER_SOCKET',
  'BROWSER_RUNNER_URL',
  'BROWSER_RUNNER_INSTANCES',
  'BROWSER_RUNNER_AUTH_SECRET',
  'BROWSER_MAX_SESSIONS_PER_OWNER',
];
const saved = new Map(keys.map((key) => [key, process.env[key]]));
beforeEach(() => {
  for (const key of keys) delete process.env[key];
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('HTTP read, download, qualification and interactive operations verify against the runner and stay on the same pod', async () => {
  const secret = randomUUID();
  process.env.BROWSER_RUNNER_AUTH_SECRET = secret;
  // Exercise the deployment boundary: the Node-only runner is not a TypeScript
  // workspace dependency and must not be linked into the API build.
  const { runnerTransport } = await import(
    new URL('../../browser-runner/src/shared/auth.mjs', import.meta.url).href
  );
  const ownerId = randomUUID();
  const routed = new Map<string, Set<string>>();
  function pod(id: string) {
    const { authenticate } = runnerTransport({ BROWSER_RUNNER_AUTH_SECRET: secret });
    return Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const bytes = Buffer.from(await req.arrayBuffer());
        const scope = authenticate(
          { method: req.method, url: path, headers: Object.fromEntries(req.headers) },
          bytes,
        );
        if (scope.ownerId !== ownerId || !scope.runId) return new Response(null, { status: 401 });
        const body = JSON.parse(bytes.toString());
        if (body.sessionId && body.sessionId !== scope.runId)
          return new Response(null, { status: 401 });
        if (!routed.has(scope.runId)) routed.set(scope.runId, new Set());
        routed.get(scope.runId)!.add(id);
        return Response.json(
          body.op === 'qualify' ? { qualified: true } : { state: 'model', origin: null },
        );
      },
    });
  }
  const a = pod('a');
  const b = pod('b');
  try {
    process.env.BROWSER_RUNNER_URL = a.url.origin;
    const binding = { ownerId, runId: randomUUID() };
    for (const path of ['/read', '/download'] as const) {
      const response = await postBrowserRunner(
        path,
        { url: 'https://example.org/资料' },
        AbortSignal.timeout(2000),
        binding,
      );
      expect(response.status).toBe(200);
      await response.text();
    }
    expect([...routed.get(binding.runId)!]).toEqual(['a']);
    delete process.env.BROWSER_RUNNER_URL;
    routed.clear();
    const endpoints = [`a=${a.url.origin}`, `b=${b.url.origin}`];
    for (let i = 0; i < 10; i++) {
      const run = { ownerId, runId: `00000000-0000-4000-a000-00000000000${i}` };
      process.env.BROWSER_RUNNER_INSTANCES = endpoints.join(',');
      expect(await interactiveBrowserQualified(run)).toBe(true);
      expect(
        await callBrowserRunner(run, { op: 'start', url: 'https://example.org/' }),
      ).toMatchObject({ state: 'model' });
      process.env.BROWSER_RUNNER_INSTANCES = endpoints.toReversed().join(',');
      for (const op of ['state', 'retire', 'close'] as const)
        expect(await callBrowserRunner(run, { op })).toMatchObject({ state: 'model' });
      expect(routed.get(run.runId)?.size).toBe(1);
    }
    expect(new Set([...routed.values()].flatMap((pods) => [...pods]))).toEqual(new Set(['a', 'b']));
  } finally {
    await Promise.all([a.stop(true), b.stop(true)]);
  }
});

test('callBrowserRunner validates blockedResources replies and forwards batch resource grants', async () => {
  const secret = randomUUID();
  process.env.BROWSER_RUNNER_AUTH_SECRET = secret;
  const ownerId = randomUUID();
  const runId = randomUUID();
  const received: unknown[] = [];
  let reply: unknown = {
    state: 'model',
    origin: 'https://site.example',
    blockedResources: [
      { origin: 'https://cdn.example', url: 'https://cdn.example/app.js', type: 'Script' },
      { origin: 'https://cdn.example', url: 'https://cdn.example/app.css', type: 'Stylesheet' },
    ],
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      received.push(JSON.parse(await req.text()));
      return Response.json(reply);
    },
  });
  try {
    process.env.BROWSER_RUNNER_URL = server.url.origin;
    const state = await callBrowserRunner({ ownerId, runId }, { op: 'state' });
    expect(state).toEqual(reply as never);

    reply = { state: 'model', origin: 'https://site.example' };
    const granted = await callBrowserRunner(
      { ownerId, runId },
      {
        op: 'grant',
        scope: 'resources',
        resources: [
          { origin: 'https://cdn.example', url: 'https://cdn.example/app.js' },
          { origin: 'https://cdn.example', url: 'https://cdn.example/app.css' },
        ],
      },
    );
    expect(granted).toEqual(reply as never);
    expect(received[1]).toEqual({
      sessionId: runId,
      op: 'grant',
      scope: 'resources',
      resources: [
        { origin: 'https://cdn.example', url: 'https://cdn.example/app.js' },
        { origin: 'https://cdn.example', url: 'https://cdn.example/app.css' },
      ],
    });

    // Rejects mismatched origin/url in runner reply.
    reply = {
      state: 'model',
      origin: 'https://site.example',
      blockedResources: [
        { origin: 'https://cdn.example', url: 'https://evil.example/app.js', type: 'Script' },
      ],
    };
    expect(await callBrowserRunner({ ownerId, runId }, { op: 'state' })).toEqual({
      error: 'browser_runner_invalid_response',
    });
  } finally {
    await server.stop(true);
  }
});

test('invalid or unsigned network routes never fall back to the configured Unix socket', () => {
  expect(browserRunnerConfigured()).toBe(false);
  process.env.BROWSER_RUNNER_SOCKET = '/run/along-browser/runner.sock';
  expect(browserRunnerConfigured()).toBe(true);
  process.env.BROWSER_RUNNER_URL = 'https://runner.example';
  expect(browserRunnerConfigured()).toBe(false);
  process.env.BROWSER_RUNNER_AUTH_SECRET = randomUUID();
  expect(browserRunnerConfigured()).toBe(true);
  delete process.env.BROWSER_RUNNER_URL;
  for (const invalid of [
    'a=http://runner.example,a=https://other.example',
    'a=file:///tmp/socket',
    'a=https://user@runner.example',
    'a=http://runner.example/path',
  ]) {
    process.env.BROWSER_RUNNER_INSTANCES = invalid;
    expect(browserRunnerConfigured()).toBe(false);
  }
});

// Independent transactions exercise the actual PostgreSQL advisory lock and
// snapshot boundary. Keep the fixture schema private even on shared CI databases.
test.skipIf(!process.env.DATABASE_URL)(
  'concurrent starts share one owner slot across workers; other owners, controls and terminal runs do not consume it',
  async () => {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    const schema = `runner_${randomUUID().replaceAll('-', '')}`;
    const a = await pool.connect();
    const b = await pool.connect();
    const run = (ownerId: string) => ({
      ownerId,
      runId: randomUUID(),
      invocationId: randomUUID(),
      conversationId: randomUUID(),
    });
    const first = run(randomUUID());
    const second = run(first.ownerId);
    const other = run(randomUUID());
    try {
      await a.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema};
      CREATE TABLE agent_runs(id uuid PRIMARY KEY, owner_id uuid, status text);
      CREATE TABLE tool_invocations(invocation_id uuid, run_id uuid, owner_id uuid, conversation_id uuid, tool_id text, state text);
      CREATE TABLE browser_use_actions(invocation_id uuid PRIMARY KEY, run_id uuid, starts_session boolean);
      CREATE UNIQUE INDEX one_start ON browser_use_actions(run_id) WHERE starts_session`);
      await b.query(`SET search_path TO ${schema}`);
      for (const item of [first, second, other]) {
        await a.query(`INSERT INTO agent_runs VALUES($1,$2,'running')`, [item.runId, item.ownerId]);
        await a.query(`INSERT INTO tool_invocations VALUES($1,$2,$3,$4,'browser_use','reserved')`, [
          item.invocationId,
          item.runId,
          item.ownerId,
          item.conversationId,
        ]);
      }
      await a.query('BEGIN');
      await b.query('BEGIN');
      expect(await claimBrowserAction(a, first, true)).toBe('claimed');
      const pending = claimBrowserAction(b, second, true);
      await a.query('COMMIT');
      expect(await pending).toBe('busy');
      await b.query('COMMIT');
      await a.query('BEGIN');
      expect(await claimBrowserAction(a, other, true)).toBe('claimed');
      await a.query(`UPDATE agent_runs SET status='suspended_approval' WHERE id=$1`, [first.runId]);
      expect(await claimBrowserAction(a, second, true)).toBe('busy');
      process.env.BROWSER_MAX_SESSIONS_PER_OWNER = '2';
      expect(await claimBrowserAction(a, second, true)).toBe('claimed');
      await a.query('ROLLBACK');
      delete process.env.BROWSER_MAX_SESSIONS_PER_OWNER;
      await a.query('BEGIN');
      expect(await claimBrowserAction(a, second, false)).toBe('claimed');
      await a.query('ROLLBACK');
      await a.query('BEGIN');
      await a.query(`UPDATE agent_runs SET status='completed' WHERE id=$1`, [first.runId]);
      expect(await claimBrowserAction(a, second, true)).toBe('claimed');
      await a.query('COMMIT');
    } finally {
      await Promise.all([a.query('ROLLBACK'), b.query('ROLLBACK')]);
      a.release();
      b.release();
      try {
        await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await pool.end();
      }
    }
  },
);
