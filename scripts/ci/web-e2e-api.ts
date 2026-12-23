// Isolated browser fixture; the production entry point never supplies this policy.
import { startApplication } from '../../apps/api/src/bootstrap/application.js';

const origin = new URL(process.argv[2] ?? '');
if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port) {
  throw new Error('E2E MCP fixture must use its own IPv4 loopback origin');
}
const application = await startApplication({
  remoteMcpOptions: {
    outboundPolicy: {
      allowHttpOrigin: (url) => url.origin === origin.origin && url.pathname === '/mcp',
      allowNonPublicAddress: (url, ip) =>
        url.origin === origin.origin && url.pathname === '/mcp' && ip === '127.0.0.1',
    },
  },
});
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 5000).unref();
  void application.stop().finally(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
