import { loadRunnerTransport } from './auth.mjs';
import { listenSandboxServer } from './http.mjs';
import { SandboxExecutor } from './sandbox.mjs';

// Validate and bind HMAC verifier immediately, then wipe the secret from the process environment.
const { socketPath, socketGid, authenticate } = loadRunnerTransport(process.env);
delete process.env.SANDBOX_RUNNER_AUTH_SECRET;

let server;
let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  if (server) {
    server.close();
    server.closeAllConnections?.();
  }
  setTimeout(() => process.exit(code || 1), 3_000).unref();
  process.exit(code);
}

const executor = new SandboxExecutor({
  onFatal: (reason) => {
    console.error(`[code-runner] restarting after fatal error: ${reason}`);
    shutdown(1);
  },
});

process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));

server = await listenSandboxServer({
  socketPath,
  socketGid,
  authenticate,
  executeJob: (body, signal, scope) => executor.executeJob(body, signal, scope),
  killJob: (jobId, scope) => executor.killJob(jobId, scope),
});
