import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createApp } from '../src/http/app.js';
import {
  ownerAuditPage,
  recordSecurityAuditEvent,
  sanitizeAuditMetadata,
  SecurityAuditEventType,
} from '../src/platform/audit/security-audit.js';

const ownerId = randomUUID();
const other = randomUUID();
const path = 'http://localhost/api/v1/me/audit-events';

describe('security audit', () => {
  test('removes nested credential fields including mixed separators and casing', () => {
    const keys = [
      'password',
      'secret',
      'token',
      'apiKey',
      'api_key',
      'cookie',
      'authorization',
      'ciphertext',
      'accessToken',
      'refreshToken',
      'passcode',
      'imapPassword',
      'X-API-Key',
      'Set_Cookie',
      'clientSecret',
    ];
    const input = Object.fromEntries(keys.map((key) => [key, 'private']));
    expect(
      sanitizeAuditMetadata({ ...input, details: [{ ...input, retries: 1 }], action: 'create' }),
    ).toEqual({ details: [{ retries: 1 }], action: 'create' });
  });
  test('rejects oversized, non-JSON and recursive metadata rather than logging it', () => {
    const recursive: Record<string, unknown> = {};
    recursive.self = recursive;
    for (const metadata of [
      { note: 'a'.repeat(513) },
      { items: Array(10).fill('x'.repeat(500)) },
      recursive,
      { bytes: Buffer.alloc(1) },
      { value: Infinity },
      [],
    ]) {
      expect(() => sanitizeAuditMetadata(metadata)).toThrow('invalid audit metadata');
    }
  });
  test('invalid type, outcome, owner and extra fields never reach storage', async () => {
    expect(SecurityAuditEventType.parse('credential.key_rotation')).toBe('credential.key_rotation');
    const valid = { ownerId, eventType: 'auth.sign_in', outcome: 'succeeded' } as const;
    for (const invalid of [
      { eventType: 'cancel_breach' },
      { eventType: 'account.data_export' },
      { outcome: 'ok' },
      { ownerId: 'invalid' },
      { token: 'private' },
    ]) {
      await expect(
        recordSecurityAuditEvent({} as Pool, { ...valid, ...invalid } as typeof valid),
      ).rejects.toThrow('invalid security audit event');
    }
  });
  test('owner audit route requires authentication and rejects caller-selected owner, invalid pagination and duplicate parameters', async () => {
    const anonymous = createApp({ pool: null, resolveActor: async () => null });
    expect((await anonymous.handle(new Request(path))).status).toBe(401);
    const extension = createApp({
      pool: null,
      resolveActor: async () => ({
        ownerId,
        displayName: 'Test',
        sessionId: null,
        authKind: 'extension_token',
        timezoneId: null,
      }),
    });
    expect((await extension.handle(new Request(path))).status).toBe(403);
    const app = createApp({
      pool: {} as Pool,
      resolveActor: async () => ({
        ownerId,
        displayName: 'Test',
        sessionId: randomUUID(),
        timezoneId: null,
      }),
    });
    for (const query of [
      `owner_id=${other}`,
      'limit=0',
      'limit=101',
      'limit=1&limit=2',
      'before=invalid',
    ]) {
      expect((await app.handle(new Request(`${path}?${query}`))).status).toBe(400);
    }
  });
  test('owner identity is resolved from the session, never from headers or a cursor', async () => {
    const records = [ownerId, other].map((id) => ({ id: randomUUID(), ownerId: id }));
    const pool = {
      async connect() {
        return {
          release() {},
          async query(sql: string, params: unknown[] = []) {
            if (sql.includes('current_setting')) return { rows: [{ previous: null }] };
            if (!sql.includes('FROM security_audit_events')) return { rows: [] };
            return {
              rows: records
                .filter((r) => r.ownerId === params[0])
                .map(({ id }) => ({
                  id,
                  event_type: 'auth.sign_in',
                  outcome: 'succeeded',
                  action: null,
                  resource_type: null,
                  recorded_at_utc: new Date(0).toISOString(),
                })),
            };
          },
        };
      },
    } as unknown as Pool;
    const app = createApp({
      pool,
      resolveActor: async () => ({
        ownerId,
        sessionId: randomUUID(),
        displayName: 'Test',
        timezoneId: null,
      }),
    });
    const response = await app.handle(new Request(path, { headers: { 'x-owner-id': other } }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { data } = z.object({ data: ownerAuditPage }).parse(await response.json());
    expect(data.items.map((item) => item.id)).toEqual([records[0]!.id]);
  });
});
