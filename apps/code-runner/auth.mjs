import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.mjs';

const SKEW_MS = 60_000;
const MAX_NONCES = 16_384;
const MIN_SECRET_BYTES = 32;
const unauthorized = () => new HttpError(401, 'unauthorized');

/**
 * Mandatory HMAC-SHA256 verifier for all mutating code-runner endpoints.
 * Unlike browser-runner, Unix sockets NEVER permit unauthenticated requests.
 */
export function createVerifier(secret) {
  if (typeof secret !== 'string' || Buffer.byteLength(secret.trim(), 'utf8') < MIN_SECRET_BYTES) {
    throw new Error('SANDBOX_RUNNER_AUTH_SECRET must be at least 32 bytes');
  }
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
      Math.abs(now - Number(timestamp)) > SKEW_MS ||
      !/^[a-zA-Z0-9_-]{16,128}$/u.test(nonce ?? '') ||
      !/^[a-f0-9]{64}$/u.test(signature ?? '')
    ) {
      throw unauthorized();
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    const expected = createHmac('sha256', secret)
      .update([method, url, timestamp, nonce, ownerId, runId, digest].join('\n'))
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw unauthorized();
    // Never evict an unexpired nonce: saturation must fail closed rather than allow replay.
    for (const [key, expires] of seen) {
      if (expires >= now) break;
      seen.delete(key);
    }
    if (seen.has(nonce) || seen.size >= MAX_NONCES) throw unauthorized();
    seen.set(nonce, now + 2 * SKEW_MS);
    return { ownerId, runId };
  };
}

export function loadRunnerTransport(env) {
  const secret = env.SANDBOX_RUNNER_AUTH_SECRET;
  const authenticate = createVerifier(secret);
  const socketPath = env.SANDBOX_RUNNER_SOCKET?.trim() || '/run/along-sandbox/runner.sock';
  const rawGid = env.SANDBOX_RUNNER_SOCKET_GID?.trim();
  const socketGid = rawGid ? Number(rawGid) : undefined;
  if (
    socketGid !== undefined &&
    (!Number.isInteger(socketGid) || socketGid <= 0 || socketGid === 10003)
  ) {
    throw new Error('Invalid SANDBOX_RUNNER_SOCKET_GID (must be a positive GID != 10003)');
  }
  return { socketPath, socketGid, authenticate };
}
