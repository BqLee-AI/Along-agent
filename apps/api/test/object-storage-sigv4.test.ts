import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { uploadSchema } from '../src/features/storage/public.js';
import {
  configuredStorage,
  storageCategories,
  storageKey,
  type StorageCategory,
} from '../src/platform/object-storage/index.js';

const accessKey = 'storage-test-key';
const secretKey = 'storage-test-secret';
const owner = '00000000-0000-4000-8000-000000000001';
const object = '00000000-0000-4000-8000-000000000002';
const key = `owners/${owner}/workspace_file/${object}`;
const bytes = Buffer.from('hello world\n');
const checksum = createHash('sha256').update(bytes).digest('hex');
const base64 = Buffer.from(checksum, 'hex').toString('base64');
const keys = [
  'OBJECT_STORAGE_ENDPOINT',
  'OBJECT_STORAGE_PUBLIC_ENDPOINT',
  'OBJECT_STORAGE_REGION',
  'OBJECT_STORAGE_BUCKET',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'OBJECT_STORAGE_FORCE_PATH_STYLE',
];
const saved = new Map(keys.map((name) => [name, process.env[name]]));
beforeEach(() => {
  for (const name of keys) delete process.env[name];
});
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function configure(endpoint = 'http://storage.internal:9000') {
  process.env.OBJECT_STORAGE_ENDPOINT = endpoint;
  process.env.OBJECT_STORAGE_BUCKET = 'test-bucket';
  process.env.OBJECT_STORAGE_ACCESS_KEY_ID = accessKey;
  process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY = secretKey;
}

// Calculate signatures from manually specified canonical requests rather than invoking signer helpers.
function expectedSignature(date: string, request: string, region = 'auto') {
  const day = date.slice(0, 8);
  const dateKey = createHmac('sha256', `AWS4${secretKey}`).update(day).digest();
  const regionKey = createHmac('sha256', dateKey).update(region).digest();
  const serviceKey = createHmac('sha256', regionKey).update('s3').digest();
  const signingKey = createHmac('sha256', serviceKey).update('aws4_request').digest();
  const requestHash = createHash('sha256').update(request).digest('hex');
  return createHmac('sha256', signingKey)
    .update(`AWS4-HMAC-SHA256\n${date}\n${day}/${region}/s3/aws4_request\n${requestHash}`)
    .digest('hex');
}

test('storage is disabled when unset and invalid configured credentials do not leak', () => {
  expect(configuredStorage()).toBeUndefined();
  configure();
  delete process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY;
  expect(() => configuredStorage()).toThrow('Invalid object storage configuration');
  configure('https://user:password@storage.internal');
  expect(() => configuredStorage()).toThrow('Invalid object storage configuration');
  configure();
  process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT = 'https://storage.example.com/?query=1';
  expect(() => configuredStorage()).toThrow('Invalid object storage configuration');
});

test('storage keys are scoped by both strict UUIDs and the closed category set', () => {
  expect(storageCategories).toEqual([
    'avatar',
    'attachment',
    'workspace_file',
    'browser_artifact',
    'proactive_draft',
    'standing_draft',
    'sandbox_artifact',
  ]);
  for (const category of storageCategories) {
    expect(storageKey(owner, category, object)).toBe(`owners/${owner}/${category}/${object}`);
    expect(storageKey(object, category, owner)).not.toBe(storageKey(owner, category, object));
  }
  expect(() => storageKey(`${owner}\n`, 'avatar', object)).toThrow();
  expect(() => storageKey(owner, 'avatar', '../outside')).toThrow();
  expect(() => storageKey(owner, '../other' as StorageCategory, object)).toThrow();
});

test('presigned PUT binds exact length, MIME, checksum and the public path-style host', () => {
  configure();
  process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT = 'https://files.example.com:8443';
  const result = configuredStorage()!.presignPut(key, bytes.length, 'text/plain', checksum, 60);
  const url = new URL(result.url);
  expect(url.origin).toBe('https://files.example.com:8443');
  expect(url.pathname).toBe(`/test-bucket/${key}`);
  expect(result.headers).toEqual({
    'content-length': String(bytes.length),
    'content-type': 'text/plain',
    'x-amz-checksum-sha256': base64,
  });
  const date = url.searchParams.get('X-Amz-Date')!;
  expect(date).toMatch(/^\d{8}T\d{6}Z$/);
  const names = 'content-length;content-type;host;x-amz-checksum-sha256';
  const query = `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${accessKey}%2F${date.slice(0, 8)}%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=${date}&X-Amz-Expires=60&X-Amz-SignedHeaders=content-length%3Bcontent-type%3Bhost%3Bx-amz-checksum-sha256`;
  const signed = `PUT\n/test-bucket/${key}\n${query}\ncontent-length:${bytes.length}\ncontent-type:text/plain\nhost:files.example.com:8443\nx-amz-checksum-sha256:${base64}\n\n${names}\nUNSIGNED-PAYLOAD`;
  expect(url.search).toBe(`?${query}&X-Amz-Signature=${expectedSignature(date, signed)}`);
  expect(result.url).not.toContain(secretKey);
  expect(() => configuredStorage()!.presignPut(key, -1, 'text/plain', checksum, 60)).toThrow();
  expect(() => configuredStorage()!.presignPut(key, 1, 'text/plain', 'a'.repeat(63), 60)).toThrow();
  expect(() =>
    configuredStorage()!.presignPut(key, 1, 'text/plain\r\nx: y', checksum, 60),
  ).toThrow();
  expect(() => configuredStorage()!.presignPut(key, 1, 'text/plain', checksum, 604801)).toThrow();
});

test('presigned GET uses virtual-host addressing and signs an encoded attachment disposition', () => {
  configure('https://storage.example.com');
  process.env.OBJECT_STORAGE_REGION = 'us-east-1';
  process.env.OBJECT_STORAGE_FORCE_PATH_STYLE = 'false';
  const storage = configuredStorage()!;
  const url = new URL(storage.presignGet(key, '报告 (1).txt', 120));
  expect(url.origin).toBe('https://test-bucket.storage.example.com');
  expect(url.pathname).toBe(`/${key}`);
  const disposition = `attachment; filename="__ _1_.txt"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20%281%29.txt`;
  expect(url.searchParams.get('response-content-disposition')).toBe(disposition);
  const date = url.searchParams.get('X-Amz-Date')!;
  const query = `X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${accessKey}%2F${date.slice(0, 8)}%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=${date}&X-Amz-Expires=120&X-Amz-SignedHeaders=host&response-content-disposition=attachment%3B%20filename%3D%22__%20_1_.txt%22%3B%20filename%2A%3DUTF-8%27%27%25E6%258A%25A5%25E5%2591%258A%2520%25281%2529.txt`;
  const signed = `GET\n/${key}\n${query}\nhost:test-bucket.storage.example.com\n\nhost\nUNSIGNED-PAYLOAD`;
  expect(url.search).toBe(
    `?${query}&X-Amz-Signature=${expectedSignature(date, signed, 'us-east-1')}`,
  );
  const malicious = new URL(storage.presignGet(key, 'a"\r\n/\\b.txt', 120));
  expect(malicious.searchParams.get('response-content-disposition')).toBe(
    `attachment; filename="a_____b.txt"; filename*=UTF-8''a%22____b.txt`,
  );
  const escaped = new URL(storage.presignGet('folder/a +(%).txt', 'file.txt', 120));
  expect(escaped.pathname).toBe('/folder/a%20%2B%28%25%29.txt');
});

test('server-side operations sign what actually crosses the HTTP boundary and return real metadata', async () => {
  const requests: { method: string; url: URL; headers: Headers; body: Buffer }[] = [];
  let stored: Buffer | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = Buffer.from(await req.arrayBuffer());
      requests.push({ method: req.method, url: new URL(req.url), headers: req.headers, body });
      if (req.method === 'PUT') {
        stored = body;
        return new Response(null, { status: 200 });
      }
      if (req.method === 'DELETE') {
        stored = undefined;
        return new Response(null, { status: 204 });
      }
      if (!stored) return new Response(null, { status: 404 });
      if (req.method === 'HEAD') {
        return new Response(null, {
          headers: {
            'content-length': String(stored.length),
            'x-amz-checksum-sha256': base64,
            etag: '"example-etag"',
          },
        });
      }
      return new Response(stored);
    },
  });
  try {
    configure(`http://127.0.0.1:${server.port}`);
    process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT = 'https://unused-public.example.com';
    const storage = configuredStorage()!;
    await storage.put(key, bytes, 'text/plain', checksum);
    expect(await storage.head(key)).toEqual({
      byteSize: bytes.length,
      etag: '"example-etag"',
      sha256: checksum,
    });
    expect(await storage.get(key)).toEqual(bytes);
    await storage.delete(key);
    expect(await storage.head(key)).toBeNull();
    await expect(storage.get(key)).rejects.toThrow('Upstream HTTP 404');
    expect(requests.map(({ method }) => method)).toEqual([
      'PUT',
      'HEAD',
      'GET',
      'DELETE',
      'HEAD',
      'GET',
    ]);
    for (const request of requests) {
      const { method, headers, url, body } = request;
      expect(url.pathname).toBe(`/test-bucket/${key}`);
      const host = `127.0.0.1:${server.port}`;
      const date = headers.get('x-amz-date')!;
      const digest = createHash('sha256').update(body).digest('hex');
      expect(headers.get('x-amz-content-sha256')).toBe(digest);
      const names =
        method === 'PUT'
          ? 'content-length;content-type;host;x-amz-checksum-sha256;x-amz-content-sha256;x-amz-date'
          : method === 'HEAD'
            ? 'host;x-amz-checksum-mode;x-amz-content-sha256;x-amz-date'
            : 'host;x-amz-content-sha256;x-amz-date';
      const block = `${method === 'PUT' ? `content-length:${bytes.length}\ncontent-type:text/plain\n` : ''}host:${host}\n${method === 'HEAD' ? 'x-amz-checksum-mode:ENABLED\n' : ''}${method === 'PUT' ? `x-amz-checksum-sha256:${base64}\n` : ''}x-amz-content-sha256:${digest}\nx-amz-date:${date}\n`;
      const signed = `${method}\n/test-bucket/${key}\n\n${block}\n${names}\n${digest}`;
      expect(headers.get('authorization')).toBe(
        `AWS4-HMAC-SHA256 Credential=${accessKey}/${date.slice(0, 8)}/auto/s3/aws4_request, SignedHeaders=${names}, Signature=${expectedSignature(date, signed)}`,
      );
      if (method === 'PUT') {
        expect(body).toEqual(bytes);
        expect(headers.get('content-length')).toBe(String(bytes.length));
        expect(headers.get('content-type')).toBe('text/plain');
        expect(headers.get('x-amz-checksum-sha256')).toBe(base64);
      }
    }
  } finally {
    await server.stop(true);
  }
});

test('HEAD never treats client metadata as proof of a SHA256 checksum or an access denial as absence', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith('/denied')) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, {
        headers: {
          'content-length': '0',
          'x-amz-meta-sha256': checksum,
          'x-amz-checksum-sha256': 'not-a-real-checksum',
        },
      });
    },
  });
  try {
    configure(`http://127.0.0.1:${server.port}`);
    const storage = configuredStorage()!;
    expect(await storage.head(key)).toEqual({ byteSize: 0, etag: null, sha256: null });
    await expect(storage.head('denied')).rejects.toThrow('Upstream HTTP 403');
  } finally {
    await server.stop(true);
  }
});

test('upload admission accepts plain workspace files but rejects HTML and invalid hashes or lengths', () => {
  const valid = {
    category: 'workspace_file',
    filename: 'notes.txt',
    content_type: 'text/plain',
    byte_size: bytes.length,
    sha256: checksum,
  };
  expect(uploadSchema.safeParse(valid).success).toBe(true);
  for (const invalid of [
    { ...valid, filename: 'page.html', content_type: 'text/html' },
    { ...valid, category: '../workspace_file' },
    { ...valid, byte_size: -1 },
    { ...valid, sha256: 'not-a-hash' },
  ]) {
    expect(uploadSchema.safeParse(invalid).success).toBe(false);
  }
});
