import { afterEach, describe, expect, it } from 'bun:test';
import {
  assertReadOnlyImapCommand,
  createImapReadProvider,
  decodeImapUtf7,
  decodeMimeHeader,
  extractPlainTextBody,
  EmailProviderError,
  sealEmailCredential,
  openEmailCredential,
  type EmailConnectionTarget,
  type ImapTransport,
} from '../src/features/email-connectors/public.js';
import {
  startImapStubServer,
  type ImapStubHandle,
  type StubMailbox,
} from './helpers/imap-stub-server.js';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const stubs: ImapStubHandle[] = [];

afterEach(async () => {
  for (const stub of stubs.splice(0)) {
    await stub.close();
  }
});

function testTransportFor(
  stub: ImapStubHandle,
  options: { trustCert?: boolean } = {},
): ImapTransport {
  const trustCert = options.trustCert ?? true;
  return {
    async resolve(hostname) {
      if (hostname === stub.hostname) return [{ address: '127.0.0.1', family: 4 }];
      throw new Error(`unexpected host ${hostname}`);
    },
    allowTestLoopback: true,
    connectTls({ address, port, family, servername }) {
      return tlsConnect({
        host: address,
        port,
        family,
        servername,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ...(trustCert ? { ca: [stub.cert] } : {}),
      });
    },
    connectTcp({ address, port, family }) {
      return tcpConnect({ host: address, port, family });
    },
    upgradeTls({ socket, servername }) {
      return tlsConnect({
        socket,
        servername,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ...(trustCert ? { ca: [stub.cert] } : {}),
      });
    },
  };
}

function sampleMailboxes(): StubMailbox[] {
  const now = new Date('2026-12-14T08:00:00Z');
  return [
    {
      name: 'INBOX',
      uidValidity: 42,
      messages: [
        {
          uid: 101,
          messageId: '<bill-101@example.test>',
          from: '=?UTF-8?B?6LSm5Y2V5Lit5b+D?= <billing@example.test>',
          subject: '=?UTF-8?Q?12=E6=9C=88=E8=B4=A6=E5=8D=95=E6=8F=90=E9=86=92?=',
          date: 'Sun, 13 Dec 2026 09:00:00 +0000',
          internalDate: '13-Dec-2026 09:00:00 +0000',
          receivedAtUtc: new Date(now.getTime() - 1 * 86_400_000),
          flags: ['\\Flagged'], // Unread (no \Seen) and Starred (\Flagged)
          contentType: 'text/html; charset=utf-8',
          rawBody:
            '<html><head><style>.a{color:red}</style></head><body><p>请于 2026-12-20 前缴纳电费 &amp; 水费。</p><script>alert(1)</script></body></html>',
        },
        {
          uid: 102,
          messageId: '<old-102@example.test>',
          from: 'archive@example.test',
          subject: 'Old Email Outside Window',
          date: 'Mon, 01 Nov 2026 09:00:00 +0000',
          internalDate: '01-Nov-2026 09:00:00 +0000',
          receivedAtUtc: new Date(now.getTime() - 43 * 86_400_000),
          flags: [],
          rawBody: 'This email is older than the 7 day lookback window.',
        },
      ],
    },
    {
      name: '&XfJT0ZAB-', // Modified UTF-7 for "已发送"
      uidValidity: 43,
      messages: [
        {
          uid: 201,
          from: 'alice@example.test',
          subject: 'Sent item',
          date: 'Sun, 13 Dec 2026 10:00:00 +0000',
          internalDate: '13-Dec-2026 10:00:00 +0000',
          receivedAtUtc: new Date(now.getTime() - 1 * 86_400_000),
          flags: ['\\Seen'],
          rawBody: 'Private sent folder content.',
        },
      ],
    },
    {
      name: 'NoSelectContainer',
      flags: ['\\Noselect'],
      messages: [],
    },
  ];
}

describe('read-only IMAP protocol enforcement and decoding', () => {
  it('decodes IMAP Modified UTF-7 folder names safely', () => {
    expect(decodeImapUtf7('INBOX')).toBe('INBOX');
    expect(decodeImapUtf7('&XfJT0ZAB-')).toBe('已发送');
    expect(decodeImapUtf7('&g0l6P3ux-')).toBe('草稿箱');
    expect(decodeImapUtf7('Work&-Life/Notes')).toBe('Work&Life/Notes');
  });

  it('decodes RFC 2047 Base64 and Quoted-Printable headers and strips HTML cleanly', () => {
    expect(decodeMimeHeader('=?UTF-8?B?6LSm5Y2V5Lit5b+D?= <billing@example.test>')).toBe(
      '账单中心 <billing@example.test>',
    );
    expect(decodeMimeHeader('=?UTF-8?Q?12=E6=9C=88=E8=B4=A6=E5=8D=95=E6=8F=90=E9=86=92?=')).toBe(
      '12月账单提醒',
    );
    const extracted = extractPlainTextBody(
      '<html><style>body{display:none}</style><body><h1>标题</h1><p>内容 &amp; 说明</p><script>bad()</script></body></html>',
      'text/html; charset=utf-8',
      undefined,
      100,
    );
    expect(extracted.text).toContain('标题');
    expect(extracted.text).toContain('内容 & 说明');
    expect(extracted.text).not.toContain('display:none');
    expect(extracted.text).not.toContain('bad()');
    expect(extracted.truncated).toBe(false);
  });

  it('strictly allows read-only IMAP commands and hard-rejects all write or mutating commands', () => {
    for (const allowed of [
      'CAPABILITY',
      'STARTTLS',
      'ID ("name" "Along")',
      'LOGIN "a@example.com" "pass"',
      'LIST "" "*"',
      'EXAMINE "INBOX"',
      'UID SEARCH SINCE 07-Dec-2026',
      'UID FETCH 101 (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)] BODY.PEEK[TEXT]<0.16384>)',
      'LOGOUT',
    ]) {
      expect(() => assertReadOnlyImapCommand(allowed)).not.toThrow();
    }

    for (const forbidden of [
      'SELECT "INBOX"',
      'STORE 1 +FLAGS (\\Seen)',
      'UID STORE 101 +FLAGS (\\Seen)',
      'APPEND "Drafts" {10}',
      'COPY 1 "Archive"',
      'UID COPY 101 "Archive"',
      'MOVE 1 "Trash"',
      'UID MOVE 101 "Trash"',
      'EXPUNGE',
      'DELETE "INBOX"',
      'CREATE "NewFolder"',
      'RENAME "A" "B"',
      'UID FETCH 101 (BODY[TEXT])',
      'UID FETCH 101 (RFC822)',
      'UID FETCH 101 (RFC822.TEXT)',
      'FETCH 1 (BODY[TEXT])',
    ]) {
      expect(() => assertReadOnlyImapCommand(forbidden)).toThrow(EmailProviderError);
    }
  });

  it('binds encrypted credentials to owner, connection, and target host/port/tls/email via AAD', () => {
    const key = Buffer.alloc(32, 7);
    const meta = {
      ownerId: '11111111-1111-4111-8111-111111111111',
      connectionId: '22222222-2222-4222-8222-222222222222',
      emailAddress: 'alice@example.test',
      imapHost: 'imap.example.test',
      imapPort: 993,
      tlsMode: 'imaps' as const,
    };
    const sealed = sealEmailCredential(key, meta, 'secret-app-password-999');
    expect(sealed).not.toContain('secret-app-password-999');
    expect(openEmailCredential(key, meta, sealed)).toBe('secret-app-password-999');
    // Changing any target field must fail decryption
    expect(() =>
      openEmailCredential(key, { ...meta, imapHost: 'evil.example.test' }, sealed),
    ).toThrow();
    expect(() =>
      openEmailCredential(
        key,
        { ...meta, ownerId: '33333333-3333-4333-8333-333333333333' },
        sealed,
      ),
    ).toThrow();
    expect(() => openEmailCredential(key, { ...meta, imapPort: 143 }, sealed)).toThrow();
    expect(() => openEmailCredential(key, { ...meta, tlsMode: 'starttls' }, sealed)).toThrow();
    expect(() =>
      openEmailCredential(key, { ...meta, emailAddress: 'other@example.test' }, sealed),
    ).toThrow();
  });
});

describe('anti-SSRF and TLS enforcement on production IMAP transport', () => {
  it('blocks loopback, private, link-local, metadata, and mixed DNS rebinding answers before connecting', async () => {
    let dialed = false;
    const provider = createImapReadProvider({
      transport: {
        async resolve(hostname) {
          if (hostname === 'rebind.example.test') {
            return [
              { address: '93.184.216.34', family: 4 },
              { address: '127.0.0.1', family: 4 },
            ];
          }
          if (hostname === 'meta.example.test') {
            return [{ address: '169.254.169.254', family: 4 }];
          }
          return [{ address: '10.0.0.5', family: 4 }];
        },
        connectTls() {
          dialed = true;
          throw new Error('should not dial');
        },
        connectTcp() {
          dialed = true;
          throw new Error('should not dial');
        },
        upgradeTls() {
          dialed = true;
          throw new Error('should not dial');
        },
      },
    });

    for (const imapHost of [
      '127.0.0.1',
      '::1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      'rebind.example.test',
      'meta.example.test',
      'internal.example.test',
    ]) {
      const target: EmailConnectionTarget = {
        providerKind: 'imap',
        emailAddress: 'alice@example.test',
        imapHost,
        imapPort: 993,
        tlsMode: 'imaps',
        password: 'super-secret-password',
      };
      try {
        await provider.probeAndListFolders(target);
        expect.unreachable(`expected ${imapHost} to be blocked`);
      } catch (error) {
        expect(error).toBeInstanceOf(EmailProviderError);
        expect((error as EmailProviderError).code).toBe('blocked_address');
        expect((error as EmailProviderError).message).not.toContain('super-secret-password');
      }
    }
    expect(dialed).toBe(false);
  });
});

describe('IMAPS and STARTTLS read-only wire protocol against real local TLS stub', () => {
  it('probes, lists decoded folders, and reads unread/starred mail via IMAPS without mutating flags', async () => {
    const stub = await startImapStubServer({
      mode: 'imaps',
      validCredentials: { 'alice@example.test': 'app-pass-123' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(stub);

    const provider = createImapReadProvider({ transport: testTransportFor(stub) });
    const target: EmailConnectionTarget = {
      providerKind: 'imap',
      emailAddress: 'alice@example.test',
      imapHost: stub.hostname,
      imapPort: stub.port,
      tlsMode: 'imaps',
      password: 'app-pass-123',
    };

    const { folders } = await provider.probeAndListFolders(target);
    expect(folders.map((f) => [f.name, f.displayName, f.selectable])).toEqual([
      ['INBOX', 'INBOX', true],
      ['&XfJT0ZAB-', '已发送', true],
      ['NoSelectContainer', 'NoSelectContainer', false],
    ]);

    const { results } = await provider.readFolders(target, {
      folders: [{ name: 'INBOX', displayName: 'INBOX' }],
      lookbackDays: 7,
      maxMessages: 20,
      now: new Date('2026-12-14T08:00:00Z'),
    });

    expect(results).toHaveLength(1);
    const inbox = results[0]!;
    expect(inbox.uidValidity).toBe(42);
    expect(inbox.totalMatched).toBe(1);
    expect(inbox.returnedCount).toBe(1);
    expect(inbox.truncatedByLimit).toBe(false);
    expect(inbox.messages[0]!.uid).toBe(101);
    expect(inbox.messages[0]!.from).toBe('账单中心 <billing@example.test>');
    expect(inbox.messages[0]!.subject).toBe('12月账单提醒');
    expect(inbox.messages[0]!.textExcerpt).toContain('请于 2026-12-20 前缴纳电费 & 水费');

    // Verify unread & starred flags were NOT mutated on the remote stub!
    expect(stub.mailboxes[0]!.messages[0]!.flags).toEqual(['\\Flagged']);
    // Verify strictly EXAMINE (never SELECT) and BODY.PEEK were sent
    expect(stub.commands.some((c) => c.startsWith('EXAMINE '))).toBe(true);
    expect(stub.commands.some((c) => c.startsWith('SELECT '))).toBe(false);
    expect(stub.commands.some((c) => c.includes('BODY.PEEK['))).toBe(true);
  });

  it('upgrades STARTTLS before LOGIN and refuses plaintext downgrade when STARTTLS is unavailable', async () => {
    const starttlsStub = await startImapStubServer({
      mode: 'starttls',
      validCredentials: { 'alice@example.test': 'starttls-pass' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(starttlsStub);

    const provider = createImapReadProvider({ transport: testTransportFor(starttlsStub) });
    const target: EmailConnectionTarget = {
      providerKind: 'imap',
      emailAddress: 'alice@example.test',
      imapHost: starttlsStub.hostname,
      imapPort: starttlsStub.port,
      tlsMode: 'starttls',
      password: 'starttls-pass',
    };

    const { folders } = await provider.probeAndListFolders(target);
    expect(folders.some((f) => f.name === 'INBOX')).toBe(true);
    const starttlsIndex = starttlsStub.commands.findIndex((c) => c === 'STARTTLS');
    const loginIndex = starttlsStub.commands.findIndex((c) => c.startsWith('LOGIN'));
    expect(starttlsIndex).toBeGreaterThanOrEqual(0);
    expect(loginIndex).toBeGreaterThan(starttlsIndex);

    // Reject plaintext downgrade when server refuses STARTTLS
    const noTlsStub = await startImapStubServer({
      mode: 'starttls',
      rejectStarttls: true,
      validCredentials: { 'alice@example.test': 'never-send-in-clear' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(noTlsStub);
    const noTlsProvider = createImapReadProvider({ transport: testTransportFor(noTlsStub) });
    try {
      await noTlsProvider.probeAndListFolders({ ...target, imapPort: noTlsStub.port });
      expect.unreachable('expected STARTTLS failure');
    } catch (error) {
      expect(error).toBeInstanceOf(EmailProviderError);
      expect((error as EmailProviderError).code).toBe('tls');
    }
    expect(noTlsStub.commands.some((c) => c.startsWith('LOGIN'))).toBe(false);
  });

  it('rejects untrusted TLS certificates and exposes typed auth, folder, and timeout failures without masking as empty', async () => {
    const stub = await startImapStubServer({
      mode: 'imaps',
      validCredentials: { 'alice@example.test': 'real-pass' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(stub);

    const baseTarget: EmailConnectionTarget = {
      providerKind: 'imap',
      emailAddress: 'alice@example.test',
      imapHost: stub.hostname,
      imapPort: stub.port,
      tlsMode: 'imaps',
      password: 'real-pass',
    };

    // 1. Untrusted TLS certificate
    const untrustedProvider = createImapReadProvider({
      transport: testTransportFor(stub, { trustCert: false }),
    });
    await expect(untrustedProvider.probeAndListFolders(baseTarget)).rejects.toMatchObject({
      code: 'tls',
    });

    // 2. Authentication failure (never leaks password)
    const trustedProvider = createImapReadProvider({
      transport: testTransportFor(stub, { trustCert: true }),
      commandTimeoutMs: 500,
    });
    try {
      await trustedProvider.probeAndListFolders({ ...baseTarget, password: 'wrong-secret-xyz' });
      expect.unreachable('expected authentication error');
    } catch (error) {
      expect(error).toBeInstanceOf(EmailProviderError);
      expect((error as EmailProviderError).code).toBe('authentication');
      expect((error as EmailProviderError).message).not.toContain('wrong-secret-xyz');
    }

    // 3. Partial folder failure: INBOX exists, MissingFolder does not -> MUST fail, never pretend empty
    await expect(
      trustedProvider.readFolders(baseTarget, {
        folders: [
          { name: 'INBOX', displayName: 'INBOX' },
          { name: 'DeletedFolder', displayName: '已删文件夹' },
        ],
        lookbackDays: 7,
        maxMessages: 20,
      }),
    ).rejects.toMatchObject({ code: 'folder_unavailable' });

    // 4. Timeout failure -> MUST fail as timeout, never pretend empty
    stub.hangOnFolder = 'INBOX';
    await expect(
      trustedProvider.readFolders(baseTarget, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});
