// Integration fixture: real loopback HTTPS and production egress. Only the
// secureConnect callback is paused; neither the API socket nor a timeout is
// allowed to supply the cancellation signal used by the send check.
import { createServer, request } from 'node:https';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { interactiveAuthority } from '../src/egress/interactive.mjs';
import { openPinnedHttps } from '../src/egress/public-page.mjs';

const [dir, sessionId] = process.argv.slice(2);
const key = join(dir, 'site.key'),
  cert = join(dir, 'site.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost',
    '-keyout',
    key,
    '-out',
    cert,
  ],
  { stdio: 'ignore' },
);
let sends = 0;
const site = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_req, res) => {
  sends++;
  res.end('received');
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const authority = interactiveAuthority();
const signal = new AbortController().signal;
const { generation } = await authority({ control: 'open', sessionId }, signal);
let resume, pending;
const report = (value) => console.log(JSON.stringify(value));
report({ ready: true });
try {
  for await (const line of createInterface({ input: process.stdin })) {
    if (line === 'release') {
      pending = authority(
        {
          sessionId,
          generation,
          authorized: true,
          dispatchDeadline: Date.now() + 2000,
          origin: 'https://owned.example',
          url: 'https://owned.example/submit',
          method: 'POST',
          scope: 'site',
          type: 'Document',
          headers: {},
          body: 'eA==',
        },
        signal,
        {
          resolve: async () => ['1.1.1.1'],
          open: (url, pin, sendSignal, options) =>
            openPinnedHttps(url, pin, sendSignal, options, (opts, cb) => {
              // Target only the owned site. Ignore native socket abort here so the
              // production final send check, not an early socket close, is exercised.
              const req = request(
                {
                  ...opts,
                  hostname: 'localhost',
                  port: site.address().port,
                  ca: readFileSync(cert),
                  signal: undefined,
                  lookup: (_host, _opts, done) => done(null, '127.0.0.1', 4),
                },
                cb,
              );
              return {
                end: (b) => req.end(b),
                destroy: (e) => req.destroy(e),
                once: (event, listener) =>
                  event !== 'socket'
                    ? req.once(event, listener)
                    : req.once('socket', (socket) =>
                        listener({
                          once: (name, send) =>
                            socket.once(name, () => {
                              resume = send;
                              report({ paused: true });
                            }),
                        }),
                      ),
              };
            }),
        },
      ).then(
        () => 'sent',
        (e) => (e.name === 'AbortError' ? 'retired' : e.message),
      );
    } else if (line === 'retire') report(await authority({ control: 'retire', sessionId }, signal));
    else if (line === 'continue') {
      resume();
      report({ outcome: await pending, sends });
    }
  }
} finally {
  site.closeAllConnections();
  site.close();
}
