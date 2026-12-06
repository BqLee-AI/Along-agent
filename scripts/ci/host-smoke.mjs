import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const [base, mode = 'http'] = process.argv.slice(2);
const ok = [200, { status: 'ok' }];
const notReady = [503, { status: 'not_ready', reason: 'NOT_READY' }];

async function probe(path, requestId, timeoutMs = 5_000) {
  const response = await fetch(`${base}${path}`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: requestId ? { 'x-request-id': requestId } : {},
  });
  const returnedId = response.headers.get('x-request-id');
  if (requestId) assert.equal(returnedId, requestId);
  else assert.match(returnedId ?? '', /^[\da-f-]{36}$/i);
  return [response.status, await response.json()];
}

async function waitForReady() {
  for (let attempt = 0; ; attempt++) {
    try {
      assert.deepEqual(await probe('/readyz'), ok);
      break;
    } catch (error) {
      if (attempt === 30) throw error;
      await Bun.sleep(200);
    }
  }
}

if (mode === 'database-paused') {
  const started = performance.now();
  const [elapsed] = await Promise.all([
    (async () => {
      assert.deepEqual(await probe('/readyz', 'paused-postgres'), notReady);
      return performance.now() - started;
    })(),
    (async () => {
      await Bun.sleep(200);
      assert.deepEqual(await probe('/healthz', 'health-during-timeout', 1_000), ok);
    })(),
  ]);
  assert.ok(elapsed >= 1_000, `readiness failed before the PostgreSQL timeout: ${elapsed} ms`);
  console.log(
    `Paused PostgreSQL returned typed 503 in ${Math.round(elapsed)} ms; health stayed up.`,
  );
} else if (mode === 'database-stopped') {
  assert.deepEqual(await probe('/readyz', 'stopped-postgres'), notReady);
  assert.deepEqual(await probe('/healthz'), ok);
} else if (mode === 'ready') {
  await waitForReady();
} else {
  assert.equal(mode, 'http');
  await waitForReady();
  const checks = await Promise.all(
    Array.from({ length: 4 }, (_, i) => probe('/readyz', `ready-${i}`)),
  );
  for (const check of checks) assert.deepEqual(check, ok);
  assert.deepEqual(await probe('/healthz'), ok);
  for (const continuous of [false, true]) {
    await rejectUnfinishedUpload(
      '/api/v1/approvals/00000000-0000-4000-8000-000000000001/actions/confirm',
      401,
      'UNAUTHENTICATED',
      continuous,
    );
    await rejectUnfinishedUpload(
      '/api/v1/conversations/messages',
      401,
      'UNAUTHENTICATED',
      continuous,
    );
    await rejectUnfinishedUpload('/missing', 404, 'NOT_FOUND', continuous);
  }
  console.log(
    `${base}: health, concurrent readiness, request IDs and unfinished upload closure passed.`,
  );
}

// Keep the upload open until the server sends the complete rejection and closes.
async function rejectUnfinishedUpload(path, status, code, continuous) {
  const url = new URL(base);
  const options = { host: url.hostname, port: Number(url.port) };
  const tls = url.protocol === 'https:';
  const socket = tls
    ? tlsConnect({
        ...options,
        servername: url.hostname,
        ca: readFileSync(process.env.NODE_EXTRA_CA_CERTS),
        ALPNProtocols: ['http/1.1'],
      })
    : tcpConnect(options);
  const chunks = [];
  let pump;
  const deadline = setTimeout(
    () => socket.destroy(new Error(`unfinished upload timed out: ${path}`)),
    3_000,
  );
  try {
    await new Promise((resolve, reject) => {
      socket.once(tls ? 'secureConnect' : 'connect', () => {
        socket.write(
          `POST ${path} HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\n` +
            'Content-Length: 131072\r\nX-Request-Id: incomplete-upload\r\n\r\n{',
        );
        if (continuous) pump = setInterval(() => socket.write(' '.repeat(64)), 10);
      });
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.once('close', resolve);
      socket.once('error', (error) => {
        if (error.code !== 'ECONNRESET' || !chunks.length) reject(error);
      });
    });
  } finally {
    clearTimeout(deadline);
    clearInterval(pump);
    socket.destroy();
  }
  const wire = Buffer.concat(chunks).toString();
  const split = wire.indexOf('\r\n\r\n');
  assert.ok(split > 0);
  const head = wire.slice(0, split);
  assert.match(head, new RegExp(`^HTTP/1\\.1 ${status}\\b`));
  assert.match(head, /^connection: close$/im);
  const result = JSON.parse(wire.slice(split + 4));
  assert.equal(result.error.code, code);
  assert.equal(result.request_id, 'incomplete-upload');
}
