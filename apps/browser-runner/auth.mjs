import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.mjs';

const skewMs = 60_000;
const maxNonces = 16_384;
const unauthorized = () => new HttpError(401, 'unauthorized');

function verifier(secret) {
  const seen = new Map();
  return ({ method, url, headers }, bytes) => {
    const timestamp = headers['x-along-runner-timestamp'];
    const nonce = headers['x-along-runner-nonce'];
    const ownerId = headers['x-along-runner-owner'] ?? '';
    const runId = headers['x-along-runner-run'] ?? '';
    const signature = headers['x-along-runner-signature'];
    const now = Date.now();
    if (
      !/^\d{13}$/u.test(timestamp ?? '') ||
      Math.abs(now - Number(timestamp)) > skewMs ||
      !/^[a-zA-Z0-9_-]{16,128}$/u.test(nonce ?? '') ||
      !/^[a-f0-9]{64}$/u.test(signature ?? '')
    )
      throw unauthorized();
    const digest = createHash('sha256').update(bytes).digest('hex');
    const expected = createHmac('sha256', secret)
      .update([method, url, timestamp, nonce, ownerId, runId, digest].join('\n'))
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw unauthorized();
    // A future-dated request can remain valid for twice the skew. Never evict
    // a live nonce to make room: saturation must not permit a second dispatch.
    for (const [key, expires] of seen) {
      if (expires >= now) break;
      seen.delete(key);
    }
    if (seen.has(nonce) || seen.size >= maxNonces) throw unauthorized();
    seen.set(nonce, now + 2 * skewMs);
    return { ownerId, runId };
  };
}

export function runnerTransport(env) {
  const addr = env.BROWSER_RUNNER_LISTEN_ADDR?.trim();
  const secret = env.BROWSER_RUNNER_AUTH_SECRET;
  if (addr && !secret?.trim()) throw new Error('BROWSER_RUNNER_AUTH_SECRET is required for TCP');
  let endpoint = env.BROWSER_RUNNER_SOCKET || '/run/along-browser/runner.sock';
  if (addr) {
    const match = /^(\[[0-9a-f:]+\]|[\w.-]+):(\d{1,5})$/iu.exec(addr);
    const port = Number(match?.[2]);
    if (!match || port < 1 || port > 65535)
      throw new Error('Invalid BROWSER_RUNNER_LISTEN_ADDR (host:port)');
    endpoint = { host: match[1].replace(/^\[|\]$/gu, ''), port };
  }
  return { endpoint, authenticate: secret ? verifier(secret) : undefined };
}
