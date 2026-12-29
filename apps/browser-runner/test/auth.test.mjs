import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runnerTransport } from '../src/shared/auth.mjs';
import { listen } from '../src/shared/http.mjs';

const secret = randomUUID();
const owner = randomUUID();
const run = randomUUID();
const payload = JSON.stringify({ op: 'state', sessionId: run });
function signed(body = payload, time = Date.now(), nonce = randomUUID(), runId = run) {
  const digest = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', secret)
    .update(['POST', '/interactive', time, nonce, owner, runId, digest].join('\n'))
    .digest('hex');
  return {
    'x-along-runner-timestamp': String(time),
    'x-along-runner-nonce': nonce,
    'x-along-runner-owner': owner,
    'x-along-runner-run': runId,
    'x-along-runner-signature': signature,
  };
}

test('TCP refuses to start without a secret, before Chromium is launched', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../src/runner/index.mjs', import.meta.url))],
    {
      env: {
        ...process.env,
        BROWSER_RUNNER_LISTEN_ADDR: '127.0.0.1:8622',
        BROWSER_RUNNER_AUTH_SECRET: '',
      },
      encoding: 'utf8',
      timeout: 3000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /BROWSER_RUNNER_AUTH_SECRET is required for TCP/u);
  assert.deepEqual(runnerTransport({}), {
    endpoint: '/run/along-browser/runner.sock',
    authenticate: undefined,
  });
});

test('nonce saturation never evicts a live signature, even on a signed Unix socket', () => {
  const { authenticate } = runnerTransport({ BROWSER_RUNNER_AUTH_SECRET: secret });
  const bytes = Buffer.from(payload);
  const verify = (headers) => authenticate({ method: 'POST', url: '/interactive', headers }, bytes);
  const first = signed(payload, Date.now() + 30000);
  verify(first);
  for (let i = 1; i < 16384; i++) verify(signed());
  assert.throws(() => verify(signed()), { status: 401 });
  assert.throws(() => verify(first), { status: 401 });
});

test('signed requests bind the exact wire bytes, route, owner and Run, and can dispatch only once', async () => {
  const { endpoint, authenticate } = runnerTransport({
    BROWSER_RUNNER_LISTEN_ADDR: '127.0.0.1:8622',
    BROWSER_RUNNER_AUTH_SECRET: secret,
  });
  assert.deepEqual(endpoint, { host: '127.0.0.1', port: 8622 });
  const dispatched = [];
  const server = await listen(
    { ...endpoint, port: 0 },
    {
      authenticate,
      budget: 3000,
      concurrency: 1,
      interactive: {
        budget: 3000,
        concurrency: 2,
        limit: 4096,
        handle(input, _signal, ownerId) {
          dispatched.push([input, ownerId]);
          return { state: 'model' };
        },
      },
    },
  );
  const post = async (headers, body = payload, path = '/interactive') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST',
      headers,
      body,
    });
    await response.text();
    return response.status;
  };
  try {
    const headers = signed();
    assert.equal(await post({}), 401);
    assert.equal(await post(headers, `${payload} `), 401);
    assert.equal(await post(headers, payload, '/read'), 401);
    assert.equal(await post({ ...headers, 'x-along-runner-owner': randomUUID() }), 401);
    assert.equal(await post({ ...headers, 'x-along-runner-signature': '0' }), 401);
    assert.equal(await post(signed(payload, Date.now() - 61000)), 401);
    assert.equal(await post(signed(payload, Date.now() + 65000)), 401);
    assert.equal(await post(signed(payload, Date.now(), randomUUID(), randomUUID())), 401);
    assert.equal(await post({ ...headers, 'x-along-runner-run': randomUUID() }), 401);
    assert.equal(await post({ ...headers, 'x-along-runner-signature': '0'.repeat(64) }), 401);
    assert.equal(await post(headers), 200);
    assert.equal(await post(headers), 401);
    assert.deepEqual(dispatched, [[JSON.parse(payload), owner]]);
  } finally {
    server.close();
  }
});
