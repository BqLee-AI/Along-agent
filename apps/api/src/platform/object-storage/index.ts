import { createHash, createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { isUuid, UpstreamHttpError } from '../errors.js';

/** Categories accepted from authenticated client presigned upload/commit routes. */
export const clientStorageCategories = [
  'avatar',
  'attachment',
  'workspace_file',
  'browser_artifact',
  'proactive_draft',
  'standing_draft',
] as const;

/** All storage categories including server-only internal categories (`sandbox_artifact`). */
export const storageCategories = [...clientStorageCategories, 'sandbox_artifact'] as const;
export type ClientStorageCategory = (typeof clientStorageCategories)[number];
export type StorageCategory = (typeof storageCategories)[number];

export function storageKey(ownerId: string, category: StorageCategory, objectId: string): string {
  if (
    ownerId.length !== 36 ||
    !isUuid(ownerId) ||
    objectId.length !== 36 ||
    !isUuid(objectId) ||
    !storageCategories.includes(category)
  ) {
    throw new Error('Invalid storage object identity');
  }
  return `owners/${ownerId.toLowerCase()}/${category}/${objectId.toLowerCase()}`;
}

export interface ObjectStorage {
  put(key: string, bytes: Buffer, contentType: string, sha256: string): Promise<void>;
  get(key: string, signal?: AbortSignal): Promise<Buffer<ArrayBuffer>>;
  head(
    key: string,
  ): Promise<{ byteSize: number; etag: string | null; sha256: string | null } | null>;
  delete(key: string): Promise<void>;
  presignPut(
    key: string,
    byteSize: number,
    contentType: string,
    sha256: string,
    ttlSeconds: number,
  ): { url: string; headers: Record<string, string> };
  presignGet(key: string, filename: string, ttlSeconds: number): string;
}

type Config = {
  endpoint: URL;
  publicEndpoint: URL;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
};

const algorithm = 'AWS4-HMAC-SHA256';
const emptyHash = hash('');

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

// SigV4 uses RFC 3986 escapes, never form encoding (spaces must be %20).
function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([key, value]) => [encode(key), encode(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function canonicalHeaders(headers: Record<string, string>): { block: string; names: string } {
  const keys = Object.keys(headers).sort();
  return {
    block: keys.map((key) => `${key}:${headers[key]!.trim().replace(/\s+/g, ' ')}\n`).join(''),
    names: keys.join(';'),
  };
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function scope(config: Config, date: string): string {
  return `${date.slice(0, 8)}/${config.region}/s3/aws4_request`;
}

function signature(config: Config, date: string, scopeValue: string, request: string): string {
  const dateKey = hmac(`AWS4${config.secretAccessKey}`, date.slice(0, 8));
  const signingKey = hmac(hmac(hmac(dateKey, config.region), 's3'), 'aws4_request');
  return hmac(signingKey, `${algorithm}\n${date}\n${scopeValue}\n${hash(request)}`).toString('hex');
}

function objectUrl(config: Config, endpoint: URL, key: string): URL {
  const segments = key.split('/');
  if (!key || segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error('Invalid storage key');
  }
  const url = new URL(endpoint);
  if (!config.forcePathStyle) url.hostname = `${config.bucket}.${endpoint.hostname}`;
  url.pathname = `${endpoint.pathname.replace(/\/$/, '')}/${config.forcePathStyle ? `${encode(config.bucket)}/` : ''}${segments.map(encode).join('/')}`;
  return url;
}

function checksumBase64(sha256: string): string {
  if (sha256.length !== 64 || !/^[0-9a-f]{64}$/i.test(sha256)) {
    throw new Error('Invalid SHA256 checksum');
  }
  return Buffer.from(sha256, 'hex').toString('base64');
}

function checksumHex(checksum: string | null): string | null {
  if (!checksum || !/^[A-Za-z0-9+/]{43}=$/.test(checksum)) return null;
  const bytes = Buffer.from(checksum, 'base64');
  return bytes.toString('base64') === checksum ? bytes.toString('hex') : null;
}

function putHeaders(byteSize: number, contentType: string, sha256: string): Record<string, string> {
  if (!Number.isSafeInteger(byteSize) || byteSize < 0) throw new Error('Invalid storage byte size');
  // MIME type is signed exactly as transmitted; disallow values fetch would normalize or reject.
  if (!contentType || contentType !== contentType.trim() || /[^\x20-\x7e]/.test(contentType)) {
    throw new Error('Invalid storage content type');
  }
  return {
    'content-length': String(byteSize),
    'content-type': contentType,
    'x-amz-checksum-sha256': checksumBase64(sha256),
  };
}

function contentDisposition(filename: string): string {
  const cleaned = filename
    .toWellFormed()
    .replace(/[\p{Cc}/\\]/gu, '_')
    .trim();
  const safe = !cleaned || cleaned === '.' || cleaned === '..' ? 'file' : cleaned;
  const ascii = safe.replace(/[^\w. -]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encode(safe)}`;
}

class S3Storage implements ObjectStorage {
  constructor(private readonly config: Config) {}

  private async request(
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
    key: string,
    extraHeaders: Record<string, string> = {},
    body?: Buffer,
    payloadHash = emptyHash,
    signal?: AbortSignal,
  ): Promise<Response> {
    const config = this.config;
    const url = objectUrl(config, config.endpoint, key);
    const date = timestamp();
    const scopeValue = scope(config, date);
    const headers = {
      ...extraHeaders,
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': date,
    };
    const canonical = canonicalHeaders(headers);
    const request = [method, url.pathname, '', canonical.block, canonical.names, payloadHash].join(
      '\n',
    );
    const authorization = `${algorithm} Credential=${config.accessKeyId}/${scopeValue}, SignedHeaders=${canonical.names}, Signature=${signature(config, date, scopeValue, request)}`;
    try {
      return await fetch(url, {
        method,
        headers: { ...headers, authorization },
        // `Buffer<ArrayBufferLike>` satisfies Bun/Node `fetch`, while DOM `BodyInit` narrows to `ArrayBuffer`.
        body: body as RequestInit['body'],
        redirect: 'error',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error('Object storage request failed');
    }
  }

  private presign(
    method: 'GET' | 'PUT',
    key: string,
    ttlSeconds: number,
    headers: Record<string, string> = {},
    params: Record<string, string> = {},
  ): string {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 604800) {
      throw new Error('Invalid storage URL expiry');
    }
    const config = this.config;
    const url = objectUrl(config, config.publicEndpoint, key);
    const date = timestamp();
    const scopeValue = scope(config, date);
    const canonical = canonicalHeaders({ ...headers, host: url.host });
    const query = canonicalQuery({
      ...params,
      'X-Amz-Algorithm': algorithm,
      'X-Amz-Credential': `${config.accessKeyId}/${scopeValue}`,
      'X-Amz-Date': date,
      'X-Amz-Expires': String(ttlSeconds),
      'X-Amz-SignedHeaders': canonical.names,
    });
    const request = [
      method,
      url.pathname,
      query,
      canonical.block,
      canonical.names,
      'UNSIGNED-PAYLOAD',
    ].join('\n');
    return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${signature(config, date, scopeValue, request)}`;
  }

  async put(key: string, bytes: Buffer, contentType: string, sha256: string): Promise<void> {
    const headers = putHeaders(bytes.byteLength, contentType, sha256);
    const response = await this.request('PUT', key, headers, bytes, sha256.toLowerCase());
    await response.body?.cancel();
    if (!response.ok) throw new UpstreamHttpError(response.status);
  }

  async get(key: string, signal?: AbortSignal): Promise<Buffer<ArrayBuffer>> {
    const response = await this.request('GET', key, {}, undefined, emptyHash, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new UpstreamHttpError(response.status);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async head(
    key: string,
  ): Promise<{ byteSize: number; etag: string | null; sha256: string | null } | null> {
    const response = await this.request('HEAD', key, { 'x-amz-checksum-mode': 'ENABLED' });
    if (response.status === 404) return null;
    if (!response.ok) throw new UpstreamHttpError(response.status);
    const length = response.headers.get('content-length');
    const byteSize = Number(length);
    if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(byteSize)) {
      throw new Error('Invalid object storage response size');
    }
    return {
      byteSize,
      etag: response.headers.get('etag'),
      sha256: checksumHex(response.headers.get('x-amz-checksum-sha256')),
    };
  }

  async delete(key: string): Promise<void> {
    const response = await this.request('DELETE', key);
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) throw new UpstreamHttpError(response.status);
  }

  presignPut(
    key: string,
    byteSize: number,
    contentType: string,
    sha256: string,
    ttlSeconds: number,
  ) {
    const headers = putHeaders(byteSize, contentType, sha256);
    return { url: this.presign('PUT', key, ttlSeconds, headers), headers };
  }

  presignGet(key: string, filename: string, ttlSeconds: number): string {
    return this.presign(
      'GET',
      key,
      ttlSeconds,
      {},
      {
        'response-content-disposition': contentDisposition(filename),
      },
    );
  }
}

function parseEndpoint(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return undefined;
  }
  try {
    url.pathname = url.pathname
      .split('/')
      .map((part) => encode(decodeURIComponent(part)))
      .join('/');
  } catch {
    return undefined;
  }
  return url;
}

export function configuredStorage(): ObjectStorage | undefined {
  if (!process.env.OBJECT_STORAGE_ENDPOINT || !process.env.OBJECT_STORAGE_BUCKET) return undefined;
  const endpoint = parseEndpoint(process.env.OBJECT_STORAGE_ENDPOINT);
  const publicEndpoint = process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT
    ? parseEndpoint(process.env.OBJECT_STORAGE_PUBLIC_ENDPOINT)
    : endpoint;
  const region = process.env.OBJECT_STORAGE_REGION || 'auto';
  const bucket = process.env.OBJECT_STORAGE_BUCKET;
  const accessKeyId = process.env.OBJECT_STORAGE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY;
  const pathStyle = process.env.OBJECT_STORAGE_FORCE_PATH_STYLE || 'true';
  if (
    !endpoint ||
    !publicEndpoint ||
    !bucket ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket.includes('..') ||
    !accessKeyId ||
    !/^[\w.-]+$/.test(accessKeyId) ||
    !secretAccessKey?.trim() ||
    !/^[\w-]+$/.test(region) ||
    (pathStyle !== 'true' && pathStyle !== 'false') ||
    (pathStyle === 'false' &&
      [endpoint, publicEndpoint].some((url) => isIP(url.hostname.replace(/^\[|\]$/g, ''))))
  ) {
    throw new Error('Invalid object storage configuration');
  }
  return new S3Storage({
    endpoint,
    publicEndpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle: pathStyle === 'true',
  });
}
