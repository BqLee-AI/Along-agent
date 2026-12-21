import { describe, expect, test } from 'bun:test';
import * as http from 'node:http';
import type { LookupFunction } from 'node:net';
import { once } from 'node:events';
import {
  OutboundError,
  outboundFetch,
  outboundFetchWithOptions,
  type OutboundAddressPolicy,
  type OutboundTransport,
} from '../src/platform/net/outbound-fetch.js';

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number; origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing server address');
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      // Initiate server.close() before closeAllConnections() so Bun on Linux does not report ERR_SERVER_NOT_RUNNING.
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
            ? reject(error)
            : resolve(),
        ),
      );
      server.closeAllConnections();
      await closed;
    },
  };
}

describe('platform/net/outbound-fetch strict public HTTPS defaults', () => {
  test('rejects plain HTTP, userinfo, empty userinfo, private, loopback, link-local and metadata targets with zero connections', async () => {
    let hits = 0;
    const srv = await startServer((_req, res) => {
      hits++;
      res.end('should-not-connect');
    });
    const prevLocal = process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS;
    const prevFake = process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS;
    try {
      // Even when model-provider env exceptions are set, platform outboundFetch must ignore them.
      process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = srv.origin;
      process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS = 'https://fake-only.example';

      await expect(outboundFetch(`${srv.origin}/mcp`)).rejects.toMatchObject({
        category: 'blocked_address',
      });
      await expect(outboundFetch('http://example.com/mcp')).rejects.toMatchObject({
        category: 'blocked_address',
      });
      await expect(outboundFetch('https://user:pass@example.com/mcp')).rejects.toMatchObject({
        category: 'invalid_endpoint',
      });
      await expect(outboundFetch('https://@example.com/mcp')).rejects.toMatchObject({
        category: 'invalid_endpoint',
      });
      for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.5', '[::1]']) {
        await expect(outboundFetch(`https://${ip}/mcp`)).rejects.toMatchObject({
          category: 'blocked_address',
        });
      }
      expect(hits).toBe(0);
    } finally {
      if (prevLocal === undefined) delete process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS;
      else process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = prevLocal;
      if (prevFake === undefined) delete process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS;
      else process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS = prevFake;
      await srv.close();
    }
  });

  test('rejects fake-DNS, private, and mixed DNS answers and pins verified public IP on connect', async () => {
    let targetHits = 0;
    let redirectTargetHits = 0;
    const srv = await startServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/secret-target' });
        res.end();
        return;
      }
      if (req.url === '/secret-target') {
        redirectTargetHits++;
        res.end('redirected');
        return;
      }
      targetHits++;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok-pinned');
    });

    let selectedIp = '';
    let connections = 0;
    let records: { address: string; family: number }[] = [];

    const transport: OutboundTransport = {
      resolve: async () => records,
      httpRequest: http.request,
      httpsRequest: (url, options, callback) => {
        connections++;
        const pinnedLookup = options.lookup as LookupFunction;
        const localLookup: LookupFunction = (host, opt, cb) =>
          pinnedLookup(host, opt, (err, ip, family) => {
            if (err) return cb(err, ip, family);
            selectedIp = ip as string;
            cb(null, '127.0.0.1', 4);
          });
        return http.request(
          new URL(`${url.pathname}${url.search}`, `http://${url.hostname}:${srv.port}`),
          { ...options, lookup: localLookup },
          callback,
        );
      },
    };

    const prevFake = process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS;
    try {
      process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS = 'https://mcp.example';

      // Fake DNS range 198.18.0.0/15 is rejected by default policy even if model-provider env allows it.
      records = [{ address: '198.18.0.53', family: 4 }];
      await expect(
        outboundFetchWithOptions('https://mcp.example/rpc', undefined, { transport }),
      ).rejects.toMatchObject({ category: 'blocked_address' });

      // Mixed public + private DNS answer rejects the entire request.
      records = [
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ];
      await expect(
        outboundFetchWithOptions('https://mcp.example/rpc', undefined, { transport }),
      ).rejects.toMatchObject({ category: 'blocked_address' });
      expect(connections).toBe(0);

      // Pure public DNS answer pins to first verified IP.
      records = [{ address: '93.184.216.34', family: 4 }];
      const ok = await outboundFetchWithOptions('https://mcp.example/rpc', undefined, {
        transport,
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe('ok-pinned');
      expect(selectedIp).toBe('93.184.216.34');
      expect(targetHits).toBe(1);

      // 3xx redirect is rejected and redirect target receives zero hits.
      await expect(
        outboundFetchWithOptions(
          'https://mcp.example/redirect',
          { redirect: 'follow' },
          { transport },
        ),
      ).rejects.toBeInstanceOf(OutboundError);
      expect(redirectTargetHits).toBe(0);

      // Failed authorizeDispatch prevents socket dispatch completely.
      const before = connections;
      await expect(
        outboundFetchWithOptions(
          'https://mcp.example/rpc',
          { method: 'POST', body: '{}' },
          {
            transport,
            authorizeDispatch: async () => {
              throw new Error('revoked');
            },
          },
        ),
      ).rejects.toThrow('revoked');
      expect(connections).toBe(before);
    } finally {
      if (prevFake === undefined) delete process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS;
      else process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS = prevFake;
      await srv.close();
    }
  });

  test('supports explicit isolated test policy for loopback HTTP without affecting global defaults', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('isolated-ok');
    });
    try {
      const testPolicy: OutboundAddressPolicy = {
        allowHttpOrigin: (url) => url.origin === srv.origin,
        allowNonPublicAddress: (url, address) =>
          url.origin === srv.origin && address === '127.0.0.1',
      };
      const res = await outboundFetchWithOptions(`${srv.origin}/test`, undefined, {
        policy: testPolicy,
      });
      expect(await res.text()).toBe('isolated-ok');
    } finally {
      await srv.close();
    }
  });
});
