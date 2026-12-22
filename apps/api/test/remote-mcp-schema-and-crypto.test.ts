import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  validateMcpToolArguments,
  validateSupportedMcpInputSchema,
} from '../src/features/remote-mcp/schema-validator.js';
import { assignMcpModelNames } from '../src/features/remote-mcp/tool-naming.js';
import {
  openMcpCredential,
  sealMcpCredential,
  type McpCredentialBinding,
} from '../src/features/remote-mcp/crypto.js';
import { normalizeMcpEndpointUrl } from '../src/features/remote-mcp/endpoint-policy.js';

describe('remote-mcp pure-data schema validator (no eval)', () => {
  test('accepts strict subset schemas and validates runtime arguments without coercion', () => {
    const schema = {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 64 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        score: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
        tags: {
          type: 'array',
          items: { type: 'string', enum: ['docs', 'api', 'guide'] },
          minItems: 1,
          maxItems: 3,
          uniqueItems: true,
        },
        includeDrafts: { type: 'boolean' },
        cursor: { type: 'null' },
        filter: {
          type: 'object',
          properties: { lang: { type: 'string', enum: ['en', 'zh'] } },
          additionalProperties: false,
        },
      },
      required: ['query'],
      additionalProperties: false,
    };

    expect(validateSupportedMcpInputSchema(schema).ok).toBe(true);
    expect(
      validateMcpToolArguments(schema, {
        query: 'hello',
        limit: 10,
        score: 0.5,
        tags: ['docs', 'api'],
        includeDrafts: false,
        cursor: null,
        filter: { lang: 'zh' },
      }).ok,
    ).toBe(true);

    // Reject missing required, wrong type (no coercion), closed extra fields, out-of-bounds, non-unique.
    for (const invalid of [
      null,
      'string',
      [],
      {},
      { query: '' },
      { query: 'ok', extra: 1 },
      { query: 'ok', limit: '10' },
      { query: 'ok', limit: 1.5 },
      { query: 'ok', limit: 51 },
      { query: 'ok', score: 0 },
      { query: 'ok', tags: ['docs', 'docs'] },
      { query: 'ok', tags: ['unknown'] },
      { query: 'ok', includeDrafts: 'false' },
      { query: 'ok', filter: { lang: 'en', nestedExtra: true } },
    ]) {
      expect(validateMcpToolArguments(schema, invalid).ok).toBe(false);
    }
  });

  test('rejects $ref, combinators, regex pattern, format, default, open objects, unknown keywords and oversized schemas', () => {
    const rejected = [
      { type: 'string' }, // non-object root
      { type: 'object', $ref: '#/defs/foo' },
      { type: 'object', $defs: { a: { type: 'string' } }, properties: {} },
      { type: 'object', anyOf: [{ type: 'object', properties: {} }] },
      { type: 'object', oneOf: [{ type: 'object', properties: {} }] },
      { type: 'object', allOf: [{ type: 'object', properties: {} }] },
      { type: 'object', properties: { q: { type: 'string', pattern: '^[a-z]+$' } } },
      { type: 'object', properties: { q: { type: 'string', format: 'uri' } } },
      { type: 'object', properties: { q: { type: 'string', default: 'abc' } } },
      { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: true },
      {
        type: 'object',
        properties: { q: { type: 'string' } },
        additionalProperties: { type: 'string' },
      },
      { type: 'object', properties: { q: { type: ['string', 'null'] } } },
      { type: 'object', properties: { a: { type: 'array' } } }, // missing items
      {
        type: 'object',
        properties: { a: { type: 'array', items: [{ type: 'string' }] } },
      }, // tuple items
      { type: 'object', properties: { q: { type: 'string' } }, xCustomKeyword: 1 },
      { type: 'object', properties: {}, required: ['missing'] },
      { type: 'object', title: 'bad\u0000title', properties: {} },
      { type: 'object', properties: { q: { type: 'string', description: 'bad\u0000desc' } } },
      { type: 'object', properties: { 'k\u00001': { type: 'string' } } },
      { type: 'object', properties: { q: { type: 'string', enum: ['a\u0000b'] } } },
    ];

    for (const bad of rejected) {
      expect(validateSupportedMcpInputSchema(bad).ok).toBe(false);
    }

    // Over 16 KiB UTF-8 JSON schema must be rejected.
    const huge = {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'a'.repeat(16_400) },
      },
      additionalProperties: false,
    };
    expect(validateSupportedMcpInputSchema(huge).ok).toBe(false);
  });
});

describe('remote-mcp deterministic tool naming', () => {
  test('isolates across slugs and disambiguates collisions independent of discovery order', () => {
    const serverId = '11111111-1111-4111-8111-111111111111';
    const orderA = assignMcpModelNames(serverId, 'docs-hub', ['search.v1', 'search/v1', 'GetPage']);
    const orderB = assignMcpModelNames(serverId, 'docs-hub', ['GetPage', 'search/v1', 'search.v1']);

    expect(orderA.get('GetPage')).toBe('mcp__docs-hub__getpage');
    expect(orderA.get('search.v1')).toBe(orderB.get('search.v1'));
    expect(orderA.get('search/v1')).toBe(orderB.get('search/v1'));
    expect(orderA.get('search.v1')).not.toBe(orderA.get('search/v1'));
    for (const name of orderA.values()) {
      expect(name).not.toBeNull();
      expect(name!.length).toBeLessThanOrEqual(64);
      expect(name!).toMatch(/^mcp__docs-hub__[a-z0-9_-]+$/);
    }
  });
});

describe('remote-mcp credential AAD binding and keyring rotation', () => {
  const savedRing = process.env.APP_CREDENTIAL_KEYRING_JSON;
  const savedLegacy = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;

  afterEach(() => {
    if (savedRing === undefined) delete process.env.APP_CREDENTIAL_KEYRING_JSON;
    else process.env.APP_CREDENTIAL_KEYRING_JSON = savedRing;
    if (savedLegacy === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = savedLegacy;
  });

  test('fails closed without encryption keys and rejects cross-binding decryption', () => {
    delete process.env.APP_CREDENTIAL_KEYRING_JSON;
    delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;

    const binding: McpCredentialBinding = {
      ownerId: randomUUID(),
      serverId: randomUUID(),
      endpointUrl: 'https://mcp.example.com/rpc',
      authKind: 'bearer',
      authHeaderName: 'authorization',
    };
    expect(() => sealMcpCredential(binding, 'top-secret')).toThrow();

    const k1 = randomBytes(32).toString('base64');
    const k2 = randomBytes(32).toString('base64');
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      version: 1,
      active: 'k1',
      keys: { k1 },
    });

    const ciphertext = sealMcpCredential(binding, 'top-secret');
    expect(ciphertext.startsWith('v1:k1:')).toBe(true);
    expect(ciphertext).not.toContain('top-secret');
    expect(openMcpCredential(binding, ciphertext)).toBe('top-secret');

    // Changing any AAD component must fail authentication.
    const tampered: McpCredentialBinding[] = [
      { ...binding, ownerId: randomUUID() },
      { ...binding, serverId: randomUUID() },
      { ...binding, endpointUrl: 'https://other.example.com/rpc' },
      { ...binding, authKind: 'header' },
      { ...binding, authHeaderName: 'x-api-key' },
    ];
    for (const wrong of tampered) {
      expect(() => openMcpCredential(wrong, ciphertext)).toThrow();
    }

    // Rotating active key k1 -> k2 still opens k1 ciphertext and seals under k2.
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      version: 1,
      active: 'k2',
      keys: { k1, k2 },
    });
    expect(openMcpCredential(binding, ciphertext)).toBe('top-secret');
    const rotated = sealMcpCredential(binding, 'top-secret');
    expect(rotated.startsWith('v1:k2:')).toBe(true);
    expect(openMcpCredential(binding, rotated)).toBe('top-secret');
  });
});

describe('remote-mcp endpoint normalization bounds', () => {
  test('rejects URLs whose percent-encoded canonical form exceeds 2048 characters with 422', () => {
    // 300 CJK characters fit easily in raw length (~324 chars) but expand to 300 * 9 = 2700 chars when percent-encoded.
    const raw = `https://mcp.example.com/${'测'.repeat(300)}`;
    expect(raw.length).toBeLessThan(2048);
    expect(() => normalizeMcpEndpointUrl(raw)).toThrow();
    try {
      normalizeMcpEndpointUrl(raw);
    } catch (error) {
      expect(error).toMatchObject({
        code: 422,
        errorCode: 'VALIDATION_ERROR',
        details: { reason: 'INVALID_ENDPOINT' },
      });
    }
  });
});
