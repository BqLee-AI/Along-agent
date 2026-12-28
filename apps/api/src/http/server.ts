import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { createRequestHandler } from './transport/handler.js';
import type { AppDeps } from './contracts.js';

export interface ServeOptions {
  port?: number;
  tls?: { cert: string | Buffer; key: string | Buffer };
  deps: AppDeps;
}

export function serve({ port = 3000, tls, deps }: ServeOptions): Server {
  const handler = createRequestHandler(deps);
  const request: RequestListener = (req, res) => {
    void handler(req, res);
  };
  const server = tls ? createTlsServer(tls, request) : createServer(request);
  server.on('checkContinue', (req, res) => {
    void handler(req, res, () => res.writeContinue());
  });
  server.listen(port);
  return server;
}
