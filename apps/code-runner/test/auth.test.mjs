import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createVerifier, loadRunnerTransport } from '../auth.mjs';
import { HttpError } from '../http.mjs';

const VALID_SECRET = 'sandbox-test-secret-with-at-least-32-bytes!';

function sign({
  secret,
  method = 'POST',
  url = '/jobs/execute',
  body = '{}',
  ownerId = randomUUID(),
  runId = randomUUID(),
  timestamp = String(Date.now()),
  nonce = randomUUID(),
}) {
  const bytes = Buffer.from(body, 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const sig = createHmac('sha256', secret)
    .update([method, url, timestamp, nonce, ownerId, runId, digest].join('\n'))
    .digest('hex');
  return {
    bytes,
    request: {
      method,
      url,
      headers: {
        'x-along-runner-timestamp': timestamp,
        'x-along-runner-nonce': nonce,
        'x-along-runner-owner': ownerId,
        'x-along-runner-run': runId,
        'x-along-runner-signature': sig,
      },
    },
  };
}

test('loadRunnerTransport refuses missing or short secret on Unix socket', () => {
  assert.throws(() => loadRunnerTransport({}), /at least 32 bytes/u);
  assert.throws(
    () => loadRunnerTransport({ SANDBOX_RUNNER_AUTH_SECRET: 'too-short' }),
    /at least 32 bytes/u,
  );
  assert.throws(
    () =>
      loadRunnerTransport({
        SANDBOX_RUNNER_AUTH_SECRET: VALID_SECRET,
        SANDBOX_RUNNER_SOCKET_GID: '10003',
      }),
    /Invalid SANDBOX_RUNNER_SOCKET_GID/u,
  );
});

test('verifier accepts valid signature and rejects replay, expiry, and bad HMAC', () => {
  const verify = createVerifier(VALID_SECRET);
  const valid = sign({ secret: VALID_SECRET });
  const scope = verify(valid.request, valid.bytes);
  assert.ok(scope.ownerId);
  assert.ok(scope.runId);

  // Replay with same nonce must return 401.
  assert.throws(
    () => verify(valid.request, valid.bytes),
    (err) => err instanceof HttpError && err.status === 401,
  );

  // Expired timestamp (> 60s) must return 401.
  const expired = sign({
    secret: VALID_SECRET,
    timestamp: String(Date.now() - 120_000),
  });
  assert.throws(
    () => verify(expired.request, expired.bytes),
    (err) => err instanceof HttpError && err.status === 401,
  );

  // Wrong body bytes must return 401.
  const tampered = sign({ secret: VALID_SECRET, body: '{"a":1}' });
  assert.throws(
    () => verify(tampered.request, Buffer.from('{"a":2}', 'utf8')),
    (err) => err instanceof HttpError && err.status === 401,
  );

  // Unsigned request must return 401.
  assert.throws(
    () => verify({ method: 'POST', url: '/jobs/execute', headers: {} }, Buffer.from('{}')),
    (err) => err instanceof HttpError && err.status === 401,
  );
});
