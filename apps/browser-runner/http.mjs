import { chmod, unlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';

export const MAX_URL_BYTES = 2048;
export const MAX_PAGE_BYTES = 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 1024 * 1024;
export const FETCH_MS = 8_000;
export const RUNNER_MS = 15_000;
export const DOWNLOAD_MS = 25_000;

export class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export function readBytes(stream, limit, signal, overflow) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const abort = () => finish(signal.reason);
    const data = (chunk) => {
      size += chunk.length;
      if (size > limit) finish(overflow);
      else chunks.push(chunk);
    };
    const end = () => finish();
    const close = () => finish(new Error('incomplete message'));
    const finish = (error) => {
      stream.off('data', data);
      stream.off('end', end);
      stream.off('close', close);
      stream.off('error', finish);
      signal.removeEventListener('abort', abort);
      if (error) {
        // The caller closes the connection; a socket error can arrive afterward.
        stream.once('error', () => {});
        stream.pause();
        reject(error);
      } else resolve(Buffer.concat(chunks, size));
    };
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    stream.on('data', data).once('end', end).once('close', close).once('error', finish);
  });
}

export async function listen(
  endpoint,
  { budget, concurrency, handle, download, interactive, authenticate },
) {
  const unix = typeof endpoint === 'string';
  if (!unix && !authenticate) throw new Error('TCP requires runner authentication');
  let active = 0;
  let activeInteractive = 0;
  const server = createServer(
    {
      headersTimeout: 2_000,
      requestTimeout: 2_000,
      connectionsCheckingInterval: 500,
      maxHeaderSize: 4096,
    },
    async (incoming, outgoing) => {
      const downloadAction = incoming.url === '/download' ? download : undefined;
      const interactiveAction = incoming.url === '/interactive' ? interactive : undefined;
      try {
        if (
          incoming.method !== 'POST' ||
          (incoming.url !== '/read' && !downloadAction && !interactiveAction)
        )
          throw new HttpError(404, 'not_found');
        if (interactiveAction) {
          if (activeInteractive >= interactiveAction.concurrency) throw new HttpError(503, 'busy');
          activeInteractive++;
        } else {
          if (active >= concurrency) throw new HttpError(503, 'busy');
          active++;
        }
        const disconnected = new AbortController();
        outgoing.once('close', () => disconnected.abort());
        const signal = AbortSignal.any([
          disconnected.signal,
          AbortSignal.timeout(interactiveAction?.budget ?? downloadAction?.budget ?? budget),
        ]);
        try {
          const bytes = await readBytes(
            incoming,
            interactiveAction?.limit ?? (downloadAction ? 2 * MAX_URL_BYTES + 128 : 4096),
            signal,
            new HttpError(413, 'request_too_large'),
          );
          const scope = authenticate?.(incoming, bytes);
          let body;
          try {
            body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          } catch {
            throw new HttpError(400, 'invalid_request');
          }
          if (interactiveAction) {
            const operationBudget = interactiveAction.operationBudget?.(body);
            const operationSignal = operationBudget
              ? AbortSignal.any([disconnected.signal, AbortSignal.timeout(operationBudget)])
              : signal;
            if (
              scope &&
              body?.op !== 'qualify' &&
              (!scope.ownerId || !scope.runId || scope.runId !== body?.sessionId)
            )
              throw new HttpError(401, 'unauthorized');
            const result = await interactiveAction.handle(body, operationSignal, scope?.ownerId);
            operationSignal.throwIfAborted();
            json(outgoing, 200, result);
            return;
          }
          const argument = downloadAction ? body?.[downloadAction.field] : undefined;
          if (
            !body ||
            typeof body !== 'object' ||
            Object.keys(body).length !== (downloadAction ? 2 : 1) ||
            typeof body.url !== 'string' ||
            (downloadAction && typeof argument !== 'string')
          ) {
            throw new HttpError(400, 'invalid_request');
          }
          const { headers, payload } = downloadAction
            ? await downloadAction.handle(body.url, argument, signal)
            : await handle(body.url, signal);
          signal.throwIfAborted();
          outgoing.writeHead(200, {
            ...headers,
            connection: 'close',
            'content-length': payload.length,
          });
          outgoing.end(payload);
        } catch (error) {
          if (!interactiveAction) signal.throwIfAborted();
          throw error;
        } finally {
          if (interactiveAction) activeInteractive--;
          else active--;
        }
      } catch (error) {
        if (outgoing.destroyed) return;
        const status =
          error instanceof HttpError ? error.status : error?.name === 'TimeoutError' ? 504 : 502;
        const code =
          error instanceof HttpError
            ? error.message
            : status === 504
              ? 'timed_out'
              : interactiveAction
                ? 'browser_failed'
                : downloadAction
                  ? 'download_failed'
                  : 'read_failed';
        json(outgoing, status, { error: code });
      }
    },
  );
  server.maxConnections = 24;
  server.maxRequestsPerSocket = 1;
  server.on('clientError', (_error, socket) =>
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'),
  );
  if (unix)
    await unlink(endpoint).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, resolve);
  });
  if (unix) await chmod(endpoint, 0o666); // Only containers with the named volume can see this socket.
  return server;
}

function json(outgoing, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  outgoing.writeHead(status, {
    'content-type': 'application/json',
    'content-length': payload.length,
    connection: 'close',
  });
  outgoing.end(payload);
}

export function postRead(socketPath, url, signal) {
  return post(socketPath, '/read', { url }, signal);
}

export function postDownload(socketPath, url, pageUrl, signal) {
  return post(socketPath, '/download', { url, pageUrl }, signal);
}

export function postInteractive(socketPath, body, signal) {
  return post(socketPath, '/interactive', body, signal);
}

function post(socketPath, path, body, signal) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method: 'POST',
        agent: false,
        signal,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      resolve,
    );
    req.once('error', reject);
    req.end(payload);
  });
}
