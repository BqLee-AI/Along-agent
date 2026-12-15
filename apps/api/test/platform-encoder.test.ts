import { describe, expect, it } from 'bun:test';
import {
  requestEncoding,
  validateEncoderUrl,
  type EncoderDeadline,
} from '../src/platform/encoder.js';

const binding = 'a'.repeat(64);
const vector = [1, ...Array<number>(511).fill(0)];

function encoderResponse(extra: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      binding_sha256: binding,
      dimension: 512,
      token_count: 8,
      vector,
      ...extra,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('single HTTP encoder validation and resource boundary', () => {
  it('rejects nonprivate endpoints and redirects cannot change an encoder origin', () => {
    for (const value of [
      'https://example.com',
      'http://127.example.com',
      'http://10.example.com',
      'http://192.168.example.com',
      'http://172.16.example.com',
      'file:///model',
      'http://encoder?model=x',
      'http://user:secret@encoder',
      'http://encoder/encode',
    ])
      expect(() => validateEncoderUrl(value)).toThrow();
    expect(validateEncoderUrl('http://127.0.0.1:18088')).toBe('http://127.0.0.1:18088/encode');
  });

  it('rejects malformed vectors/count/binding and extra fields without retry', async () => {
    for (const extra of [
      { token_count: 257 },
      { token_count: 0 },
      { dimension: 384 },
      { binding_sha256: 'f'.repeat(64) },
      { vector: Array(512).fill(0) },
      { vector: [1] },
      { vector: [...vector.slice(0, 511), null] },
      { model: 'injected' },
    ]) {
      let calls = 0;
      await expect(
        requestEncoding({
          text: '全文',
          binding,
          url: 'http://encoder/encode',
          signal: new AbortController().signal,
          deadlineMs: 1000,
          fetch: async () => {
            calls++;
            return encoderResponse(extra);
          },
        }),
      ).rejects.toThrow();
      expect(calls).toBe(1);
    }
  });

  it('holds both actual client operations until settlement even after a timeout', async () => {
    const deadlines: (() => void)[] = [];
    const scheduleDeadline: EncoderDeadline = (callback) => {
      deadlines.push(callback);
      return () => {};
    };
    const releases: ((reason: Error) => void)[] = [];
    const operations: Promise<void>[] = [];
    let calls = 0;
    const transport: NonNullable<Parameters<typeof requestEncoding>[0]['fetch']> = () => {
      calls++;
      const pending = new Promise<Response>((_resolve, reject) => releases.push(reject));
      operations.push(
        pending.then(
          () => {},
          () => {},
        ),
      );
      return pending;
    };
    const request = {
      text: '全文',
      binding,
      url: 'http://encoder/encode',
      signal: new AbortController().signal,
      deadlineMs: 1000,
      fetch: transport,
      scheduleDeadline,
    };
    const first = requestEncoding(request).catch((error: Error) => error.message);
    const second = requestEncoding(request).catch((error: Error) => error.message);
    for (const deadline of deadlines) deadline();
    expect(await first).toBe('ENCODING_DEADLINE');
    expect(await second).toBe('ENCODING_DEADLINE');
    await expect(requestEncoding(request)).rejects.toThrow('ENCODING_CAPACITY');
    expect(calls).toBe(2);
    for (const release of releases) release(new Error('transport completed after abort'));
    await Promise.all(operations);
    const accepted = await requestEncoding({ ...request, fetch: async () => encoderResponse() });
    expect(accepted.vector[0]).toBe(1);
  });

  it('propagates cancellation instead of converting it into semantic fallback', async () => {
    const controller = new AbortController();
    controller.abort(new Error('run canceled'));
    let calls = 0;
    await expect(
      requestEncoding({
        text: '全文',
        binding,
        url: 'http://encoder/encode',
        signal: controller.signal,
        deadlineMs: 1000,
        fetch: async () => {
          calls++;
          return encoderResponse();
        },
      }),
    ).rejects.toThrow('run canceled');
    expect(calls).toBe(0);
  });
});
