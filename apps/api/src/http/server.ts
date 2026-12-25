import { createServer, type RequestListener, type Server } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { createDesktopAgentHub, handleDesktopAgentWsUpgrade } from '../features/desktop/public.js';
import { createRequestHandler } from './transport/handler.js';
import type { AppDeps } from './contracts.js';
export interface ServeOptions {
  port?: number;
  tls?: { cert: string | Buffer; key: string | Buffer };
  deps: AppDeps;
}
export function serve({ port = 3000, tls, deps }: ServeOptions): Server {
  const desktopHub = deps.desktopHub ?? createDesktopAgentHub();
  const effectiveDeps: AppDeps = deps.desktopHub ? deps : { ...deps, desktopHub };
  const handler = createRequestHandler(effectiveDeps);
  const request: RequestListener = (req, res) => {
    void handler(req, res);
  };
  const server = tls ? createTlsServer(tls, request) : createServer(request);
  server.on('checkContinue', (req, res) => {
    void handler(req, res, () => res.writeContinue());
  });
  server.on('upgrade', (req, socket, head) => {
    void handleDesktopAgentWsUpgrade(req, socket, head, {
      pool: effectiveDeps.pool,
      desktopHub,
      authenticate: effectiveDeps.authenticateDesktopToken,
      signalHub: effectiveDeps.desktopSignalHub,
      verifyDeviceActive: effectiveDeps.verifyDesktopDeviceActive,
    })
      .then((handled) => {
        if (!handled) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
        }
      })
      .catch(() => {
        try {
          socket.write('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write errors on torn-down sockets.
        }
        socket.destroy();
      });
  });
  server.listen(port);
  return server;
}
