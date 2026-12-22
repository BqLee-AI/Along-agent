import { describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  activeCredentialKey,
  credentialKey,
  credentialRotationCodec,
  decryptCredential,
  encryptCredential,
} from '../src/platform/crypto/index.js';
import { resolveEffectiveApiRateLimitPolicy } from '../src/platform/rate-limit/api-rate-limit.js';
import {
  buildDeliveryIdempotencyKey,
  deriveClientId,
} from '../src/features/channels/idempotency.js';
import {
  WECHAT_ILINK_CAPABILITIES,
  createWechatIlinkProvider,
  sealWechatIlinkBinding,
} from '../src/features/channels/providers/wechat-ilink.js';
import { createApp } from '../src/http/app.js';

describe('platform crypto credential helpers', () => {
  test('preserves legacy MODEL_PROVIDER_ENCRYPTION_KEY precedence over keyring active key', () => {
    const legacy = randomBytes(32).toString('base64');
    const active = randomBytes(32).toString('base64');
    const prevLegacy = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    const prevRing = process.env.APP_CREDENTIAL_KEYRING_JSON;
    try {
      process.env.MODEL_PROVIDER_ENCRYPTION_KEY = legacy;
      process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
        active: 'k1',
        keys: { k1: active },
      });
      expect(credentialKey().toString('base64')).toBe(legacy);
      expect(activeCredentialKey()?.toString('base64')).toBe(active);
      // Versioned envelope still seals with active key from keyring while unversioned opens with legacy key.
      const owner = randomUUID();
      const purpose = `wechat:binding:${randomUUID()}`;
      const sealed = encryptCredential(credentialKey(), owner, purpose, 'secret-payload');
      expect(sealed.startsWith('v1:k1:')).toBe(true);
      expect(decryptCredential(credentialKey(), owner, purpose, sealed)).toBe('secret-payload');

      const codec = credentialRotationCodec(credentialKey, owner, purpose);
      expect(codec.open(codec.seal('rotated'))).toBe('rotated');
    } finally {
      if (prevLegacy === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevLegacy;
      if (prevRing === undefined) delete process.env.APP_CREDENTIAL_KEYRING_JSON;
      else process.env.APP_CREDENTIAL_KEYRING_JSON = prevRing;
    }
  });
});

describe('platform effective API rate-limit policy', () => {
  test('mirrors http/access.ts env flags, multiplier floor, disable override and validation', () => {
    const base = {
      scope: 'conversations:messages',
      dimension: 'owner' as const,
      limit: 30,
      windowSeconds: 60,
    };
    expect(resolveEffectiveApiRateLimitPolicy(base, {})).toEqual({
      ...base,
      enabled: true,
      limit: 30,
    });
    expect(
      resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_ENABLED: 'false' }),
    ).toMatchObject({ enabled: false, limit: 30 });
    expect(resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_ENABLED: '0' })).toMatchObject(
      { enabled: false, limit: 30 },
    );
    expect(
      resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_MULTIPLIER: '0.01' }),
    ).toMatchObject({ enabled: true, limit: 1 });
    expect(
      resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_MULTIPLIER: '2.5' }),
    ).toMatchObject({ enabled: true, limit: 75 });
    expect(
      resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_MULTIPLIER: '2' }, false),
    ).toMatchObject({ enabled: false });
    expect(() =>
      resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_MULTIPLIER: '0' }),
    ).toThrow('Invalid API_RATE_LIMIT_MULTIPLIER');
    expect(() =>
      resolveEffectiveApiRateLimitPolicy(base, { API_RATE_LIMIT_MULTIPLIER: '18000000' }),
    ).toThrow('Invalid API_RATE_LIMIT_MULTIPLIER');
  });
});

describe('channels idempotency and deterministic client_id', () => {
  test('derives deterministic client_id and distinct idempotency keys across all 8 source kinds', () => {
    const deliveryId = randomUUID();
    expect(deriveClientId(deliveryId)).toBe(`along-dlv-${deliveryId}`);

    const keys = [
      buildDeliveryIdempotencyKey({
        sourceKind: 'reminder',
        taskId: 't1',
        fireAtUtc: '2026-12-22T12:00:00.000Z',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'news',
        editionId: 'e1',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'bot_run',
        runId: 'r1',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'standing',
        runId: 'r1',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'proactive',
        matterId: 'm1',
        revision: 3,
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'approval_notice',
        approvalKind: 'reminder',
        approvalId: 'a1',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'approval_notice',
        approvalKind: 'external_action',
        approvalId: 'a1',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'im_run_reply',
        runId: 'r1',
        channelKind: 'wechat_ilink',
      }),
      buildDeliveryIdempotencyKey({
        sourceKind: 'im_cmd_reply',
        inboundMessageId: 'in1',
        channelKind: 'wechat_ilink',
      }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('wechat-ilink adapter deterministic send and classification', () => {
  test('declares supportsReceiptLookup=false, sends exact client_id, guards 429 ambiguity, safe integer message_id, and pre-fetch deadline', async () => {
    expect(WECHAT_ILINK_CAPABILITIES.supportsReceiptLookup).toBe(false);
    const prevKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
    try {
      const owner = randomUUID();
      const bindingId = randomUUID();
      const clientId = deriveClientId(randomUUID());
      const ciphertext = sealWechatIlinkBinding(owner, bindingId, {
        origin: 'https://ilinkai.weixin.qq.com',
        token: 'tok-test',
        botId: 'bot-1',
        recipient: 'wx-user-1',
        contextToken: 'ctx-1',
      });
      const unreadable429 = new Response(null, { status: 429 });
      Object.defineProperty(unreadable429, 'text', {
        value: async () => {
          throw new Error('truncated body');
        },
      });
      const replies: (Response | Error)[] = [
        Response.json({ ret: 0, message_id: '42' }),
        // Unsafe numeric JSON message_id (2^53 + 1) must not round silently into an accepted receipt.
        new Response('{"message_id":9007199254740993}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
        // Clear non-zero 429 without message_id -> retryable.
        new Response(JSON.stringify({ errcode: 429 }), { status: 429 }),
        // Empty 429 without receipt -> retryable.
        new Response('', { status: 429 }),
        // 429 with body read failure -> unknown (never fake empty 429!).
        unreadable429,
        // 429 with opaque non-numeric message_id -> unknown.
        new Response(JSON.stringify({ errcode: 429, message_id: 'opaque-id' }), { status: 429 }),
        // 429 with success code ret:0 -> unknown.
        new Response(JSON.stringify({ ret: 0 }), { status: 429 }),
        // 429 with numeric message_id -> unknown.
        new Response(JSON.stringify({ ret: 0, message_id: '99' }), { status: 429 }),
        new Response(null, { status: 400 }),
        new Response(null, { status: 408 }),
        new Response(null, { status: 503 }),
        Response.json({}),
        new Error('socket reset'),
      ];
      const sentClientIds: string[] = [];
      const provider = createWechatIlinkProvider(async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        sentClientIds.push(body.msg.client_id);
        const next = replies.shift();
        if (next instanceof Error) throw next;
        return next!;
      });

      expect(
        await provider.send(ciphertext, owner, bindingId, 'wx-user-1', 'hello', clientId),
      ).toEqual({
        status: 'accepted',
        receiptId: '42',
      });
      expect(sentClientIds[0]).toBe(clientId);

      // Unsafe integer message_id -> unknown.
      expect(
        await provider.send(ciphertext, owner, bindingId, 'wx-user-1', 'hello', clientId),
      ).toEqual({
        status: 'unknown',
        failureCode: 'missing_receipt',
      });
      // Explicit non-zero 429 and empty 429 -> retryable failed.
      expect(
        await provider.send(ciphertext, owner, bindingId, 'wx-user-1', 'hello', clientId),
      ).toEqual({
        status: 'failed',
        failureCode: 'http_429',
        retryable: true,
      });
      expect(
        await provider.send(ciphertext, owner, bindingId, 'wx-user-1', 'hello', clientId),
      ).toEqual({
        status: 'failed',
        failureCode: 'http_429',
        retryable: true,
      });
      // Body read failure, opaque message_id, ret:0, numeric message_id on 429 -> all unknown.
      for (let i = 0; i < 4; i++) {
        expect(
          await provider.send(ciphertext, owner, bindingId, 'wx-user-1', 'hello', clientId),
        ).toEqual({
          status: 'unknown',
          failureCode: 'ambiguous_http_429',
        });
      }
      expect(
        await provider.send(ciphertext, owner, bindingId, 'wx-user-1', 'hello', clientId),
      ).toEqual({
        status: 'failed',
        failureCode: 'http_400',
        retryable: false,
      });
      for (const expected of ['unknown', 'unknown', 'unknown', 'unknown'] as const) {
        const result = await provider.send(
          ciphertext,
          owner,
          bindingId,
          'wx-user-1',
          'hello',
          clientId,
        );
        expect(result.status).toBe(expected);
      }

      // P2-3: Final pre-fetch deadline recheck inside the adapter aborts before fetcher runs.
      const callsBefore = sentClientIds.length;
      const expiredResult = await provider.send(
        ciphertext,
        owner,
        bindingId,
        'wx-user-1',
        'hello',
        clientId,
        {
          expiresAt: new Date(1_000),
          now: () => new Date(1_000),
        },
      );
      expect(expiredResult).toEqual({
        status: 'skipped',
        failureCode: 'past_fire_window_after_permit',
      });
      expect(sentClientIds.length).toBe(callsBefore);
    } finally {
      if (prevKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevKey;
    }
  });
});

describe('channels HTTP controller mount compatibility', () => {
  test('mounts all 5 /api/v1/channels/wechat endpoints behind signed session, Origin and CSRF gates with no-store', async () => {
    const app = createApp({
      pool: null,
      tzdbVersion: '2025a',
      apiRateLimitEnabled: false,
      resolveActor: async () => null,
    });
    for (const [method, path] of [
      ['GET', '/api/v1/channels/wechat'],
      ['POST', '/api/v1/channels/wechat/pair'],
      ['POST', '/api/v1/channels/wechat/poll'],
      ['POST', '/api/v1/channels/wechat/test'],
      ['DELETE', '/api/v1/channels/wechat'],
    ] as const) {
      const response = await app.handle(
        new Request(`http://localhost:3000${path}`, {
          method,
          headers: { origin: 'http://localhost:3000' },
        }),
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });
});
