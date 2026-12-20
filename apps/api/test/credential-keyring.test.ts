import { describe, expect, it } from 'bun:test';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadCredentialKeyring,
  needsReencryption,
  openEnvelope,
  sealEnvelope,
} from '../src/platform/crypto/index.js';
import {
  credentialKey,
  decryptCredential,
  encryptCredential,
} from '../src/features/model-providers/configuration/crypto.js';
import { openEmailCredential } from '../src/features/email-connectors/crypto.js';
import { loadCredentialKey } from '../src/features/office-connectors/learning/feishu.js';
import {
  openFeishuObservation,
  openFeishuBotObservation,
  sealFeishuBotObservation,
} from '../src/features/office-connectors/feishu/observations/credentials.js';
import {
  deriveAuthEmail,
  deriveCsrfToken,
  deriveEmailHash,
  hashSessionToken,
  hashSessionTokenCandidates,
  signSessionCookieValue,
  verifyCsrfToken,
  verifySignedCookieValue,
} from '../src/features/identity/session/crypto.js';
import { mapValue, translateWhere } from '../src/features/identity/session/pg-adapter.js';

function withRotatedSessionSecrets(run: () => void) {
  const saved = new Map(
    ['BETTER_AUTH_SECRET', 'BETTER_AUTH_PREVIOUS_SECRETS', 'AUTH_EMAIL_LOOKUP_SECRET'].map(
      (name) => [name, process.env[name]] as const,
    ),
  );
  try {
    process.env.BETTER_AUTH_SECRET = 'synthetic-session-active';
    process.env.BETTER_AUTH_PREVIOUS_SECRETS =
      ' synthetic-session-old, ,synthetic-session-old,synthetic-session-older ';
    delete process.env.AUTH_EMAIL_LOOKUP_SECRET;
    run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe('session and login lookup rotation', () => {
  it('verifies previous signed cookies and CSRF tokens while signing only with the active secret', () => {
    withRotatedSessionSecrets(() => {
      const active = 'synthetic-session-active';
      const old = 'synthetic-session-old';
      const older = 'synthetic-session-older';
      expect(signSessionCookieValue('token')).toBe(signSessionCookieValue('token', active));
      expect(deriveCsrfToken('session')).toBe(deriveCsrfToken('session', active));
      for (const secret of [active, old, older]) {
        expect(verifySignedCookieValue(signSessionCookieValue('token', secret))).toBe('token');
        expect(verifyCsrfToken('session', deriveCsrfToken('session', secret))).toBe(true);
      }
      expect(verifySignedCookieValue(signSessionCookieValue('token', old), active)).toBeNull();
      expect(
        verifySignedCookieValue(signSessionCookieValue('token', old).replace('token', 'other')),
      ).toBeNull();
      expect(verifyCsrfToken('session', deriveCsrfToken('session', old), active)).toBe(false);
      expect(verifyCsrfToken('other', deriveCsrfToken('session', old))).toBe(false);
      delete process.env.BETTER_AUTH_PREVIOUS_SECRETS;
      expect(verifySignedCookieValue(signSessionCookieValue('token', old))).toBeNull();
      expect(verifyCsrfToken('session', deriveCsrfToken('session', old))).toBe(false);
    });
  });

  it('looks up and revokes previous session hashes without persisting them for new sessions', () => {
    withRotatedSessionSecrets(() => {
      const active = hashSessionToken('token', 'synthetic-session-active');
      const old = hashSessionToken('token', 'synthetic-session-old');
      const older = hashSessionToken('token', 'synthetic-session-older');
      expect(hashSessionTokenCandidates('token')).toEqual([active, old, older]);
      expect(hashSessionTokenCandidates('token', 'synthetic-session-old')).toEqual([old]);
      expect(mapValue('sessions', 'token_hash', 'token').value).toBe(active);
      const where = [{ field: 'token_hash', value: 'token' }];
      expect(translateWhere('sessions', where, 2)).toEqual({
        sql: '"token_hash" IN ($2,$3,$4)',
        params: [active, old, older],
      });
      expect(translateWhere('sessions', where, 1, 'synthetic-session-active')).toEqual({
        sql: '"token_hash" = $1',
        params: [active],
      });
      delete process.env.BETTER_AUTH_PREVIOUS_SECRETS;
      expect(hashSessionTokenCandidates('token')).toEqual([active]);
    });
  });

  it('keeps login lookup handles stable independently of session rotation', () => {
    withRotatedSessionSecrets(() => {
      const login = 'Synthetic@Example.test';
      expect(deriveAuthEmail(login)).toBe(deriveAuthEmail(login, 'synthetic-session-active'));
      const original = deriveAuthEmail(login, 'synthetic-session-old');
      process.env.AUTH_EMAIL_LOOKUP_SECRET = 'synthetic-session-old';
      expect(deriveAuthEmail(login)).toBe(original);
      expect(deriveEmailHash(login)).toBe(deriveEmailHash(login, 'synthetic-session-old'));
      delete process.env.BETTER_AUTH_PREVIOUS_SECRETS;
      process.env.BETTER_AUTH_SECRET = 'synthetic-session-replacement';
      expect(deriveAuthEmail(' synthetic@example.test ')).toBe(original);
      expect(deriveAuthEmail(login, 'synthetic-explicit')).not.toBe(original);
    });
  });
});

const key1 = Buffer.alloc(32, 1),
  key2 = Buffer.alloc(32, 2);
const keys = { K1: key1.toString('base64'), K2: key2.toString('base64') };
function withKeys(run: () => void) {
  const names = [
    'APP_CREDENTIAL_KEYRING_FILE',
    'APP_CREDENTIAL_KEYRING_JSON',
    'MODEL_PROVIDER_ENCRYPTION_KEY',
    'FEISHU_CREDENTIAL_KEY',
  ];
  const saved = names.map((name) => [name, process.env[name]] as const);
  try {
    for (const name of names) delete process.env[name];
    run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// Construct legacy fixtures independently of the implementation under test.
function historical(key: Buffer, aad: string[], trailing = false, text = 'credential') {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(JSON.stringify(aad)));
  const bytes = Buffer.concat([cipher.update(text), cipher.final()]);
  return Buffer.concat(
    trailing ? [iv, bytes, cipher.getAuthTag()] : [iv, cipher.getAuthTag(), bytes],
  ).toString('base64');
}

it('v1 keyring file takes precedence, requires 0600 on POSIX and fails closed on bad material', () => {
  const root = mkdtempSync(join(tmpdir(), 'keyring-'));
  try {
    const file = join(root, 'keys');
    writeFileSync(file, JSON.stringify({ version: 1, active: 'K1', keys }), { mode: 0o600 });
    const env = { APP_CREDENTIAL_KEYRING_FILE: file, APP_CREDENTIAL_KEYRING_JSON: 'invalid' };
    expect(loadCredentialKeyring(env)?.active).toBe('K1');
    const boundary = JSON.stringify({ active: 'K1', keys }).padEnd(65536, ' ');
    writeFileSync(file, boundary);
    expect(loadCredentialKeyring(env)?.active).toBe('K1');
    writeFileSync(file, `${boundary} `);
    expect(() => loadCredentialKeyring(env)).toThrow('credential keyring unavailable');
    writeFileSync(file, boundary);
    if (process.platform !== 'win32') {
      for (const mode of [0o400, 0o640, 0o700]) {
        chmodSync(file, mode);
        expect(() => loadCredentialKeyring(env)).toThrow('credential keyring unavailable');
      }
    }
    for (const value of [
      { active: 'missing', keys },
      { active: 'K1', keys: { K1: 'short' } },
      { active: 'K1', keys: { K1: `${keys.K1.slice(0, -2)}F=` } },
      { active: 'K1', keys: { K1: `${keys.K1.slice(1)} ` } },
      { active: 'bad:id', keys },
      { version: 2, active: 'K1', keys },
    ]) {
      expect(() =>
        loadCredentialKeyring({ APP_CREDENTIAL_KEYRING_JSON: JSON.stringify(value) }),
      ).toThrow('credential keyring unavailable');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('v1 binds domain and AAD, rejects changed ciphertext, reads K1 under K2 and fails after retirement', () =>
  withKeys(() => {
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      active: 'K1',
      keys: { K1: keys.K1 },
    });
    const sealed = encryptCredential(credentialKey(), 'owner', 'provider', 'secret');
    expect(sealed).toStartWith('v1:K1:');
    expect(sealed).not.toContain('secret');
    expect(needsReencryption(sealed, 'K1')).toBe(false);
    expect(needsReencryption(sealed, 'K2')).toBe(true);
    expect(needsReencryption('unversioned', 'K1')).toBe(true);
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({ active: 'K2', keys });
    expect(decryptCredential(credentialKey(), 'owner', 'provider', sealed)).toBe('secret');
    expect(() => decryptCredential(key1, 'other', 'provider', sealed)).toThrow();
    expect(() => decryptCredential(key1, 'owner', 'other', sealed)).toThrow();
    expect(() =>
      openEnvelope('other', ['owner', 'provider'], sealed, { key: key1, layout: 'credential' }),
    ).toThrow();
    const data = Buffer.from(sealed.slice(6), 'base64');
    data[28] = data[28]! ^ 1;
    expect(() =>
      decryptCredential(key1, 'owner', 'provider', `v1:K1:${data.toString('base64')}`),
    ).toThrow();
    const current = encryptCredential(credentialKey(), 'owner', 'provider', 'new');
    expect(current).toStartWith('v1:K2:');
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      active: 'K2',
      keys: { K2: keys.K2 },
    });
    expect(() => decryptCredential(key1, 'owner', 'provider', sealed)).toThrow(
      'unknown credential key id',
    );
    expect(decryptCredential(credentialKey(), 'owner', 'provider', current)).toBe('new');
  }));

it('legacy provider, IMAP, Tencent Docs, WeChat, learning grants/device and bot retain their original keys and AAD', () =>
  withKeys(() => {
    const oldModel = Buffer.alloc(32, 8),
      oldFeishu = Buffer.alloc(32, 9);
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = oldModel.toString('base64');
    expect(loadCredentialKey()).toEqual(
      createHash('sha256').update('along:feishu-credential-key:v1:').update(oldModel).digest(),
    );
    process.env.FEISHU_CREDENTIAL_KEY = oldFeishu.toString('base64');
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({ active: 'K2', keys });
    for (const purpose of [
      'provider',
      'tencent-docs/1:r',
      'wechat:binding:b',
      'wechat:pairing:p',
    ]) {
      const legacy = historical(oldModel, ['owner', purpose]);
      expect(decryptCredential(credentialKey(), 'owner', purpose, legacy)).toBe('credential');
    }
    for (const purpose of [
      'feishu-bot/app/secret/1',
      'office-learning/app/documents/access/1',
      'office-learning/app/calendar/refresh/1',
      'office-learning/app/calendar/device/attempt/1',
      'office-learning/root-selection/1',
    ]) {
      const legacy = historical(oldFeishu, ['owner', purpose]);
      expect(decryptCredential(loadCredentialKey()!, 'owner', purpose, legacy)).toBe('credential');
    }
    const mail = historical(oldModel, [
      'owner',
      JSON.stringify([
        'email-imap/1',
        'connection',
        'User@example.test',
        'imap.example.test',
        993,
        'imaps',
      ]),
    ]);
    expect(
      openEmailCredential(
        credentialKey(),
        {
          ownerId: 'owner',
          connectionId: 'connection',
          emailAddress: 'User@Example.test',
          imapHost: 'imap.example.test',
          imapPort: 993,
          tlsMode: 'imaps',
        },
        mail,
      ),
    ).toBe('credential');
  }));

it('historical trailing-tag receipts and snapshots remain bound to run, grant and event type', () =>
  withKeys(() => {
    const key = Buffer.alloc(32, 3),
      json = JSON.stringify({ private: true });
    const grant = {
      kind: 'feishu-docx-bot/1' as const,
      connectionId: 'connection',
      revision: 'revision',
      generation: 'generation',
      appId: 'app',
      sessionId: 'session',
      url: 'url',
    };
    const binding = { ownerId: 'owner', runId: 'run', invocationId: 'invocation', grant };
    const fields = [grant.kind, 'connection', 'revision', 'generation', 'app', 'session', 'url'];
    const user = historical(key, ['feishu-observation/1', 'owner', 'invocation'], true, json);
    const bot = historical(
      key,
      ['feishu-observation/2', 'owner', 'run', 'invocation', ...fields],
      true,
      json,
    );
    const parts = ['pause', 'owner', 'conversation', 'run', 'attempt', 'id', ...fields];
    const domain = 'feishu-snapshot-aead/1';
    const snapshot = historical(key, [domain, ...parts], true, json);
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({ active: 'K2', keys });
    expect(openFeishuObservation(key, 'owner', 'invocation', user)).toEqual({ private: true });
    expect(openFeishuBotObservation(key, binding, bot)).toEqual({ private: true });
    const sealed = sealFeishuBotObservation(key, binding, json);
    expect(sealed).toStartWith('v1:K2:');
    expect(openFeishuBotObservation(key, binding, sealed)).toEqual({ private: true });
    expect(() =>
      openFeishuBotObservation(key, { ...binding, runId: 'different' }, sealed),
    ).toThrow();
    const legacy = { key, layout: 'trailing-tag' as const };
    expect(openEnvelope(domain, parts, snapshot, legacy)).toBe(json);
    const next = sealEnvelope(domain, parts, json, legacy);
    expect(next).toStartWith('v1:K2:');
    expect(openEnvelope(domain, parts, next, legacy)).toBe(json);
    expect(() => openEnvelope(domain, ['checkpoint', ...parts.slice(1)], next, legacy)).toThrow();
  }));
