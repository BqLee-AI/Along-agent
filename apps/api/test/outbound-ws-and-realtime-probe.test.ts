import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'bun:test';
import {
  buildRealtimeUpstreamTarget,
  OutboundError,
  outboundWsConnect,
} from '../src/features/model-providers/public.js';
import { connectOutboundWsWithOptions } from '../src/platform/net/outbound-ws.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeUnmaskedServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, len]), payload]);
  }
  const header = Buffer.allocUnsafe(4);
  header[0] = 0x80 | opcode;
  header[1] = 126;
  header.writeUInt16BE(len, 2);
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientFrames(
  buf: Buffer,
): Array<{ opcode: number; payload: Buffer; consumed: number }> {
  const frames: Array<{ opcode: number; payload: Buffer; consumed: number }> = [];
  let offset = 0;
  while (buf.length - offset >= 6) {
    const b0 = buf[offset]!;
    const b1 = buf[offset + 1]!;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    if (!masked) break;
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buf.length - pos < 2) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    }
    if (buf.length - pos < 4 + len) break;
    const mask = buf.subarray(pos, pos + 4);
    const raw = buf.subarray(pos + 4, pos + 4 + len);
    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) out[i] = raw[i]! ^ mask[i & 3]!;
    offset = pos + 4 + len;
    frames.push({ opcode, payload: out, consumed: offset });
  }
  return frames;
}

describe('SSRF-safe outbound-ws connector and realtime target derivation', () => {
  test.each([
    ['http://example.com/realtime', 'invalid_endpoint'],
    ['wss://user:pass@api.openai.com/v1/realtime', 'invalid_endpoint'],
    ['wss://@api.openai.com/v1/realtime', 'invalid_endpoint'],
    ['ws://api.openai.com/v1/realtime', 'blocked_address'],
    ['wss://127.0.0.1:8443/v1/realtime', 'blocked_address'],
    ['wss://169.254.169.254/latest', 'blocked_address'],
    ['wss://10.0.0.5/v1/realtime', 'blocked_address'],
  ] as const)('rejects unsafe outbound WS endpoint %s with %s', async (url, expectedCategory) => {
    let thrown: unknown;
    try {
      await connectOutboundWsWithOptions(url, { timeoutMs: 2000 });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OutboundError);
    expect((thrown as OutboundError).category).toBe(expectedCategory);
  });

  test('blocks DNS rebinding to non-public IP even for wss:// hostname', async () => {
    await expect(
      connectOutboundWsWithOptions('wss://rebind.example.test/v1/realtime', {
        timeoutMs: 2000,
        transport: {
          resolve: async () => [{ address: '127.0.0.1', family: 4 }],
          createConnection: () => {
            throw new Error('should not connect');
          },
        },
      }),
    ).rejects.toMatchObject({ category: 'blocked_address' });
  });

  test('derives OpenAI Realtime and Gemini Live upstream targets cleanly', () => {
    const openai = buildRealtimeUpstreamTarget({
      protocol: 'openai_realtime_ws',
      baseUrl: 'https://relay.example.com/v1',
      realtimeWsUrl: null,
      model: 'gpt-4o-realtime-preview',
      apiKey: 'sk-test',
    });
    expect(openai.wsUrl).toBe('wss://relay.example.com/v1/realtime?model=gpt-4o-realtime-preview');
    expect(openai.headers.Authorization).toBe('Bearer sk-test');
    expect(openai.headers['OpenAI-Beta']).toBe('realtime=v1');

    const gemini = buildRealtimeUpstreamTarget({
      protocol: 'gemini_live_ws',
      baseUrl: '',
      realtimeWsUrl: null,
      model: 'gemini-2.5-flash-native-audio-preview',
      apiKey: 'AIza-demo',
    });
    expect(gemini.wsUrl).toContain('generativelanguage.googleapis.com');
    expect(gemini.wsUrl).toContain('key=AIza-demo');
    expect(gemini.headers['x-goog-api-key']).toBe('AIza-demo');
  });

  test('completes RFC 6455 handshake over pinned loopback policy, exchanges large frames, and handles 401/302 rejection', async () => {
    const receivedByServer: string[] = [];
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.statusCode = 302;
        res.setHeader('Location', 'wss://evil.example/');
        res.end();
        return;
      }
      res.statusCode = 401;
      res.end('unauthorized');
    });

    server.on('upgrade', (req, socket) => {
      if (req.url?.startsWith('/redirect')) {
        socket.write(
          'HTTP/1.1 302 Found\r\nLocation: wss://evil.example/\r\nConnection: close\r\n\r\n',
        );
        socket.destroy();
        return;
      }
      if (req.url?.startsWith('/unauth')) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      if (typeof key !== 'string') {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (req.url?.startsWith('/openai')) {
        socket.write(
          encodeUnmaskedServerFrame(
            0x1,
            Buffer.from(JSON.stringify({ type: 'session.created', session: { id: 'rt-1' } })),
          ),
        );
      }
      let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const frames = decodeMaskedClientFrames(buf);
        if (frames.length > 0) {
          buf = buf.subarray(frames.at(-1)!.consumed);
        }
        for (const frame of frames) {
          if (frame.opcode === 0x1) {
            const text = frame.payload.toString('utf8');
            receivedByServer.push(text);
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if ('setup' in parsed) {
              socket.write(
                encodeUnmaskedServerFrame(0x1, Buffer.from(JSON.stringify({ setupComplete: {} }))),
              );
            } else {
              socket.write(encodeUnmaskedServerFrame(0x1, Buffer.from(text)));
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const allowLoopback = {
      allowHttpOrigin: (url: URL) => url.hostname === '127.0.0.1',
      allowNonPublicAddress: (_url: URL, addr: string) => addr === '127.0.0.1',
    };

    try {
      // 1. OpenAI-style server push + large masked payload echo (>125 bytes)
      const ws = await connectOutboundWsWithOptions(`ws://127.0.0.1:${port}/openai`, {
        headers: { Authorization: 'Bearer sk-local', 'OpenAI-Beta': 'realtime=v1' },
        policy: allowLoopback,
      });
      const got: string[] = [];
      const largeMsg = JSON.stringify({ type: 'ping_large', pad: 'x'.repeat(2048) });
      await new Promise<void>((resolve) => {
        ws.onMessage((text) => {
          got.push(text);
          if (got.length === 1) ws.sendText(largeMsg);
          if (got.length === 2) resolve();
        });
      });
      expect(JSON.parse(got[0]!)).toMatchObject({ type: 'session.created' });
      expect(got[1]).toBe(largeMsg);
      expect(receivedByServer).toContain(largeMsg);
      ws.close(1000, 'done');

      // 2. Gemini-style setup -> setupComplete over pinned non-existent hostname (verifies DNS pinning)
      const gem = await connectOutboundWsWithOptions(`ws://pinned.local.test:${port}/gemini`, {
        policy: {
          allowHttpOrigin: (url) => url.hostname === 'pinned.local.test',
          allowNonPublicAddress: (_url, addr) => addr === '127.0.0.1',
        },
        transport: {
          resolve: async () => [{ address: '127.0.0.1', family: 4 }],
        },
      });
      const gemAck = await new Promise<string>((resolve) => {
        gem.onMessage((text) => resolve(text));
        gem.sendText(JSON.stringify({ setup: { model: 'models/gemini-2.5-flash' } }));
      });
      expect(JSON.parse(gemAck)).toEqual({ setupComplete: {} });
      gem.close(1000, 'done');

      // 3. 401 maps to authentication; 302 redirect rejected as connection failure
      await expect(
        connectOutboundWsWithOptions(`ws://127.0.0.1:${port}/unauth`, { policy: allowLoopback }),
      ).rejects.toMatchObject({ category: 'authentication' });
      await expect(
        connectOutboundWsWithOptions(`ws://127.0.0.1:${port}/redirect`, { policy: allowLoopback }),
      ).rejects.toMatchObject({ category: 'connection' });
    } finally {
      server.close();
    }
  });

  test('outboundWsConnect honors MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS for wss:// while still blocking ws:// and unlisted origins', async () => {
    const prevFake = process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS;
    const dialedTargets: Array<{
      protocol: 'ws:' | 'wss:';
      host: string;
      port: number;
      address: string;
      family: number;
      servername: string | undefined;
    }> = [];
    const fakeTransport = {
      resolve: async () => [{ address: '198.18.0.79', family: 4 }],
      createConnection: (opts: {
        protocol: 'ws:' | 'wss:';
        host: string;
        port: number;
        address: string;
        family: number;
        servername: string | undefined;
      }) => {
        dialedTargets.push(opts);
        throw new Error(opts.protocol === 'wss:' ? 'dialed_https' : 'dialed_http');
      },
    };
    try {
      process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS = 'https://relay.example.test';
      // Unlisted origin stays blocked before dial.
      await expect(
        outboundWsConnect('wss://other.example.test/v1/realtime', {
          transport: fakeTransport,
          timeoutMs: 1000,
        }),
      ).rejects.toMatchObject({ category: 'blocked_address' });
      // Plaintext ws:// stays blocked even for listed origin.
      await expect(
        outboundWsConnect('ws://relay.example.test/v1/realtime', {
          transport: fakeTransport,
          timeoutMs: 1000,
        }),
      ).rejects.toMatchObject({ category: 'blocked_address' });
      expect(dialedTargets).toHaveLength(0);

      // Listed https:// origin permits wss:// over 198.18.x.x fake-IP and proceeds to TLS dial
      // with pinned IP and original hostname SNI.
      await expect(
        outboundWsConnect('wss://relay.example.test/v1/realtime', {
          transport: fakeTransport,
          timeoutMs: 1000,
        }),
      ).rejects.toThrow('dialed_https');
      expect(dialedTargets).toEqual([
        {
          protocol: 'wss:',
          host: 'relay.example.test',
          port: 443,
          address: '198.18.0.79',
          family: 4,
          servername: 'relay.example.test',
        },
      ]);
    } finally {
      if (prevFake === undefined) delete process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS;
      else process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS = prevFake;
    }
  });
});
