import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '../src/http/server.js';

for (const authenticated of [false, true]) {
  test(`production listener gates 100 Continue for ${authenticated ? 'admitted' : 'anonymous'} uploads`, async () => {
    const server = serve({
      port: 0,
      deps: {
        pool: null,
        resolveActor: async () =>
          authenticated
            ? { ownerId: 'owner', sessionId: null, displayName: '', timezoneId: null }
            : null,
      },
    });
    try {
      if (!server.listening) await once(server, 'listening');
      const port = (server.address() as AddressInfo).port;
      const received = Promise.withResolvers<{ status: number | undefined; text: string }>();
      let continuations = 0;
      const upload = request({
        host: '127.0.0.1',
        port,
        path: '/api/v1/conversations/messages',
        method: 'POST',
        headers: {
          expect: '100-continue',
          'content-type': 'application/json',
          'content-length': '1',
        },
      });
      // Bound the real socket handshake in case neither a final response nor 100 Continue arrives.
      upload.setTimeout(1500, () => upload.destroy(new Error('upload handshake did not complete')));
      upload.once('error', received.reject);
      upload.on('continue', () => {
        continuations += 1;
        upload.end('{');
      });
      upload.once('response', (response) => {
        response.setEncoding('utf8');
        let text = '';
        response.on('data', (chunk: string) => (text += chunk));
        response.once('error', received.reject);
        response.once('end', () => received.resolve({ status: response.statusCode, text }));
      });
      upload.flushHeaders();
      const response = await received.promise;
      upload.destroy();
      expect(continuations).toBe(authenticated ? 1 : 0);
      expect(response.status).toBe(authenticated ? 400 : 401);
      expect(JSON.parse(response.text)).toMatchObject({
        error: { code: authenticated ? 'VALIDATION_ERROR' : 'UNAUTHENTICATED' },
      });
    } finally {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
}
