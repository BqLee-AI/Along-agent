import { chmod, chown, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname } from 'node:path';

export const MAX_REQUEST_BYTES = 48 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_KILL_REQUEST_BYTES = 4096;
export const JOB_HEADERS_TIMEOUT_MS = 5_000;
export const JOB_REQUEST_TIMEOUT_MS = 70_000;

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export function readBoundedBytes(stream, limit, signal, overflowError) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const abort = () => finish(signal.reason);
    const data = (chunk) => {
      size += chunk.length;
      if (size > limit) finish(overflowError);
      else chunks.push(chunk);
    };
    const end = () => finish();
    const close = () => finish(new Error('incomplete request'));
    const finish = (error) => {
      stream.off('data', data);
      stream.off('end', end);
      stream.off('close', close);
      stream.off('error', finish);
      signal.removeEventListener('abort', abort);
      if (error) {
        stream.once('error', () => {});
        stream.pause();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, size));
      }
    };
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    stream.on('data', data).once('end', end).once('close', close).once('error', finish);
  });
}

function sendJson(outgoing, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  if (payload.length > MAX_RESPONSE_BYTES) {
    const fallback = Buffer.from(JSON.stringify({ error: 'response_too_large' }));
    outgoing.writeHead(413, {
      'content-type': 'application/json',
      'content-length': fallback.length,
      connection: 'close',
    });
    outgoing.end(fallback);
    return;
  }
  outgoing.writeHead(status, {
    'content-type': 'application/json',
    'content-length': payload.length,
    connection: 'close',
  });
  outgoing.end(payload);
}

const KILL_ROUTE_RE =
  /^\/jobs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/kill$/iu;

export async function listenSandboxServer({
  socketPath,
  socketGid,
  authenticate,
  executeJob,
  killJob,
}) {
  if (typeof authenticate !== 'function') {
    throw new Error('authenticate verifier is required');
  }
  let activeJobs = 0;

  const server = createServer(
    {
      headersTimeout: JOB_HEADERS_TIMEOUT_MS,
      requestTimeout: JOB_REQUEST_TIMEOUT_MS,
      connectionsCheckingInterval: 500,
      maxHeaderSize: 8192,
    },
    async (incoming, outgoing) => {
      try {
        if (incoming.method === 'GET' && incoming.url === '/healthz') {
          sendJson(outgoing, 200, { status: 'ok' });
          return;
        }
        const killMatch =
          incoming.method === 'POST' ? KILL_ROUTE_RE.exec(incoming.url ?? '') : null;
        const isExecute = incoming.method === 'POST' && incoming.url === '/jobs/execute';
        if (!isExecute && !killMatch) {
          throw new HttpError(404, 'not_found');
        }

        const disconnected = new AbortController();
        outgoing.once('close', () => disconnected.abort());
        const signal = AbortSignal.any([
          disconnected.signal,
          AbortSignal.timeout(killMatch ? 5_000 : JOB_REQUEST_TIMEOUT_MS),
        ]);

        const bytes = await readBoundedBytes(
          incoming,
          killMatch ? MAX_KILL_REQUEST_BYTES : MAX_REQUEST_BYTES,
          signal,
          new HttpError(413, 'request_too_large'),
        );
        const scope = authenticate(incoming, bytes);

        if (killMatch) {
          const jobId = killMatch[1].toLowerCase();
          const result = await killJob(jobId, scope);
          sendJson(outgoing, 200, result);
          return;
        }

        // Single-job concurrency guarantees zero cross-job visibility inside the container.
        if (activeJobs >= 1) {
          throw new HttpError(503, 'busy');
        }
        activeJobs++;
        try {
          let body;
          try {
            body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          } catch {
            throw new HttpError(400, 'invalid_request');
          }
          if (!scope.ownerId || !scope.runId) {
            throw new HttpError(401, 'unauthorized');
          }
          const result = await executeJob(body, signal, scope);
          sendJson(outgoing, 200, result);
        } finally {
          activeJobs--;
        }
      } catch (error) {
        if (outgoing.destroyed) return;
        const status =
          error instanceof HttpError ? error.status : error?.name === 'TimeoutError' ? 504 : 500;
        const code =
          error instanceof HttpError
            ? error.message
            : status === 504
              ? 'timed_out'
              : 'runner_failed';
        sendJson(outgoing, status, { error: code });
      }
    },
  );
  server.maxConnections = 8;
  server.maxRequestsPerSocket = 1;
  server.on('clientError', (_error, socket) =>
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'),
  );

  await unlink(socketPath).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  // Share the Unix socket only with the configured API group; job UID 10003 is never in it.
  if (socketGid !== undefined && typeof process.getuid === 'function' && process.getuid() === 0) {
    await chown(dirname(socketPath), 0, socketGid);
    await chmod(dirname(socketPath), 0o750);
    await chown(socketPath, 0, socketGid);
  }
  await chmod(socketPath, 0o660);
  return server;
}
