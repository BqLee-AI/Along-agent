import { afterEach, describe, expect, it } from 'bun:test';
import {
  assertReadOnlyImapCommand,
  createImapReadProvider,
  decodeImapUtf7,
  decodeMimeHeader,
  extractPlainTextBody,
  EmailProviderError,
  normalizeEmailAddressIdentity,
  parseImapInternalDate,
  sealEmailCredential,
  openEmailCredential,
  type EmailConnectionTarget,
  type ImapTransport,
} from '../src/features/email-connectors/public.js';
import {
  formatStubDates,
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
  options: { trustCert?: boolean; resolveDelayMs?: number } = {},
): ImapTransport {
  const trustCert = options.trustCert ?? true;
  return {
    async resolve(hostname) {
      if (options.resolveDelayMs) {
        await new Promise((r) => setTimeout(r, options.resolveDelayMs));
      }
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

function sampleMailboxes(now = new Date('2026-12-14T08:00:00Z')): StubMailbox[] {
  const recent = new Date(now.getTime() - 1 * 86_400_000);
  const old = new Date(now.getTime() - 43 * 86_400_000);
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
          ...formatStubDates(recent),
          receivedAtUtc: recent,
          flags: ['\\Flagged'],
          contentType: 'text/html; charset=utf-8',
          rawBody:
            '<html><head><style>.a{color:red}</style></head><body><p>请于 2026-12-20 前缴纳电费 &amp; 水费。</p><script>alert(1)</script></body></html>',
        },
        {
          uid: 102,
          messageId: '<old-102@example.test>',
          from: 'archive@example.test',
          subject: 'Old Email Outside Window',
          ...formatStubDates(old),
          receivedAtUtc: old,
          flags: [],
          rawBody: 'This email is older than the 7 day lookback window.',
        },
      ],
    },
    {
      name: '&XfJT0ZAB-',
      uidValidity: 43,
      messages: [
        {
          uid: 201,
          from: 'alice@example.test',
          subject: 'Sent item',
          ...formatStubDates(recent),
          receivedAtUtc: recent,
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
  it('decodes IMAP Modified UTF-7 folder names and INTERNALDATE timestamps safely', () => {
    expect(decodeImapUtf7('INBOX')).toBe('INBOX');
    expect(decodeImapUtf7('&XfJT0ZAB-')).toBe('已发送');
    expect(decodeImapUtf7('&g0l6P3ux-')).toBe('草稿箱');
    expect(decodeImapUtf7('Work&-Life/Notes')).toBe('Work&Life/Notes');

    expect(parseImapInternalDate('13-Dec-2026 09:00:00 +0800')?.toISOString()).toBe(
      '2026-12-13T01:00:00.000Z',
    );
    expect(parseImapInternalDate(' 5-Dec-2026 23:30:00 -0500')?.toISOString()).toBe(
      '2026-12-06T04:30:00.000Z',
    );
    expect(parseImapInternalDate('not-a-date')).toBeNull();
  });

  it('decodes RFC 2047 headers, HTML, and 8bit GBK / ISO-8859-1 raw buffers without corruption (P1-3)', async () => {
    expect(decodeMimeHeader('=?UTF-8?B?6LSm5Y2V5Lit5b+D?= <billing@example.test>')).toBe(
      '账单中心 <billing@example.test>',
    );
    expect(decodeMimeHeader('=?UTF-8?Q?12=E6=9C=88=E8=B4=A6=E5=8D=95=E6=8F=90=E9=86=92?=')).toBe(
      '12月账单提醒',
    );

    // Raw 8bit GBK bytes for "测试帐单" (0xB2 0xE2 0xCA 0xD4 0xD5 0xCA 0xB5 0xA5)
    const gbkBytes = Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 0xd5, 0xca, 0xb5, 0xa5]);
    expect((await extractPlainTextBody(gbkBytes, 'text/plain; charset=gbk', '8bit')).text).toBe(
      '测试帐单',
    );

    // Raw 8bit ISO-8859-1 bytes for "café résumé"
    const latin1Bytes = Buffer.from([
      0x63, 0x61, 0x66, 0xe9, 0x20, 0x72, 0xe9, 0x73, 0x75, 0x6d, 0xe9,
    ]);
    expect(
      (await extractPlainTextBody(latin1Bytes, 'text/plain; charset=iso-8859-1', '8bit')).text,
    ).toBe('café résumé');

    // Multipart with 8bit GBK text/plain part
    const multipartGbk = Buffer.concat([
      Buffer.from(
        '--b1\r\nContent-Type: text/plain; charset=gb18030\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',
        'latin1',
      ),
      gbkBytes,
      Buffer.from('\r\n--b1--\r\n', 'latin1'),
    ]);
    expect(
      (await extractPlainTextBody(multipartGbk, 'multipart/alternative; boundary="b1"', undefined))
        .text,
    ).toBe('测试帐单');

    const extracted = await extractPlainTextBody(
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
      'UID FETCH 101 (UID INTERNALDATE)',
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

  it('binds encrypted credentials with local-part case sensitivity and lowercase domain (P0-6)', () => {
    expect(normalizeEmailAddressIdentity('Alice.Dev@Example.TEST')).toBe('Alice.Dev@example.test');
    const key = Buffer.alloc(32, 7);
    const meta = {
      ownerId: '11111111-1111-4111-8111-111111111111',
      connectionId: '22222222-2222-4222-8222-222222222222',
      emailAddress: 'Alice@Example.Test',
      imapHost: 'imap.example.test',
      imapPort: 993,
      tlsMode: 'imaps' as const,
    };
    const sealed = sealEmailCredential(key, meta, 'secret-app-password-999');
    expect(sealed).not.toContain('secret-app-password-999');
    // Same local-part case + different domain case matches
    expect(openEmailCredential(key, { ...meta, emailAddress: 'Alice@example.test' }, sealed)).toBe(
      'secret-app-password-999',
    );
    // Different local-part case MUST fail decryption (P0-6)
    expect(() =>
      openEmailCredential(key, { ...meta, emailAddress: 'alice@example.test' }, sealed),
    ).toThrow();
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
    const now = new Date('2026-12-14T08:00:00Z');
    const stub = await startImapStubServer({
      mode: 'imaps',
      validCredentials: { 'alice@example.test': 'app-pass-123' },
      mailboxes: sampleMailboxes(now),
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
      now,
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

    expect(stub.mailboxes[0]!.messages[0]!.flags).toEqual(['\\Flagged']);
    expect(stub.commands.some((c) => c.startsWith('EXAMINE '))).toBe(true);
    expect(stub.commands.some((c) => c.startsWith('SELECT '))).toBe(false);
    expect(stub.commands.some((c) => c.includes('BODY.PEEK['))).toBe(true);
  });

  it('enforces exact INTERNALDATE cutoff, ignores unsolicited FETCH, supports quoted/NIL nstring, and rejects incomplete SEARCH/FETCH (P0-4, P0-5)', async () => {
    const now = new Date('2026-12-14T12:00:00Z');
    const inWindowRecent = new Date(now.getTime() - 2 * 3600_000); // 2h ago
    const inWindowEdge = new Date(now.getTime() - (7 * 86_400_000 - 3600_000)); // 6d23h ago (IN window)
    const outOfWindowSameDay = new Date(now.getTime() - (7 * 86_400_000 + 3600_000)); // 7d1h ago (SAME UTC date as 7d cutoff, OUT of window!)
    const gbkBytes = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]); // "测试" in GBK

    const stub = await startImapStubServer({
      mode: 'imaps',
      validCredentials: { 'alice@example.test': 'pass' },
      emitUnsolicitedFetch: true,
      mailboxes: [
        {
          name: 'INBOX',
          uidValidity: 77,
          messages: [
            {
              uid: 1,
              from: 'a@example.test',
              subject: 'Quoted Body',
              ...formatStubDates(inWindowRecent),
              receivedAtUtc: inWindowRecent,
              flags: [],
              rawBody: 'Quoted text body',
              bodyWireFormat: 'quoted',
            },
            {
              uid: 2,
              from: 'b@example.test',
              subject: 'NIL Body',
              ...formatStubDates(inWindowEdge),
              receivedAtUtc: inWindowEdge,
              flags: [],
              rawBody: '',
              bodyWireFormat: 'nil',
            },
            {
              uid: 3,
              from: 'c@example.test',
              subject: 'Same-day Out of 7d Window',
              ...formatStubDates(outOfWindowSameDay),
              receivedAtUtc: outOfWindowSameDay,
              flags: [],
              rawBody: 'MUST NOT BE FETCHED',
            },
            {
              uid: 4,
              from: 'd@example.test',
              subject: 'GBK 8bit Body',
              ...formatStubDates(new Date(now.getTime() - 1 * 3600_000)),
              receivedAtUtc: new Date(now.getTime() - 1 * 3600_000),
              flags: [],
              contentType: 'text/plain; charset=gbk',
              contentTransferEncoding: '8bit',
              rawBody: '',
              rawBodyBytes: gbkBytes,
            },
            {
              uid: 5,
              from: 'e@example.test',
              subject: 'Zero-Length Literal Body',
              ...formatStubDates(new Date(now.getTime() - 3 * 3600_000)),
              receivedAtUtc: new Date(now.getTime() - 3 * 3600_000),
              flags: [],
              rawBody: '',
              bodyWireFormat: 'literal',
            },
          ],
        },
      ],
    });
    stubs.push(stub);

    const provider = createImapReadProvider({ transport: testTransportFor(stub) });
    const target: EmailConnectionTarget = {
      providerKind: 'imap',
      emailAddress: 'alice@example.test',
      imapHost: stub.hostname,
      imapPort: stub.port,
      tlsMode: 'imaps',
      password: 'pass',
    };

    const { results } = await provider.readFolders(target, {
      folders: [{ name: 'INBOX', displayName: 'INBOX' }],
      lookbackDays: 7,
      maxMessages: 20,
      now,
    });
    // UID 5 has a zero-length IMAP literal ({0}\r\n) and MUST parse cleanly as an empty body!
    expect(results[0]!.totalMatched).toBe(4);
    expect(results[0]!.messages.map((m) => m.uid)).toEqual([4, 1, 5, 2]);
    expect(results[0]!.messages[0]!.textExcerpt).toBe('测试');
    expect(results[0]!.messages[1]!.textExcerpt).toBe('Quoted text body');
    expect(results[0]!.messages[2]!.textExcerpt).toBe('');
    expect(results[0]!.messages[3]!.textExcerpt).toBe('');
    // UID 3 (7d1h ago) MUST NEVER have its body fetched!
    expect(stub.fetchedBodyUids).not.toContain(3);

    // Invalid non-positive-integer tokens in * SEARCH must throw protocol error, never silently skip
    stub.invalidSearchTokens = '101 bogus-uid';
    await expect(
      provider.readFolders(target, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
        now,
      }),
    ).rejects.toMatchObject({ code: 'protocol' });
    stub.invalidSearchTokens = undefined;

    // Missing UIDVALIDITY during delivery/disclosure verification must fail as protocol (unverifiable)
    stub.omitUidValidity = true;
    await expect(
      provider.verifyFoldersAccessible(target, ['INBOX'], {
        expectedUidValidity: { INBOX: 77 },
      }),
    ).rejects.toMatchObject({ code: 'protocol' });
    stub.omitUidValidity = false;

    // Cumulative literal byte limit enforced while streaming literals before frame completes
    const tightProvider = createImapReadProvider({
      transport: testTransportFor(stub),
      maxCommandBytes: 96,
    });
    await expect(
      tightProvider.readFolders(target, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
        now,
      }),
    ).rejects.toMatchObject({ code: 'protocol' });

    // P0-5: Missing requested UID during FETCH must fail with protocol error, not silently drop
    stub.omitFetchUid = 1;
    await expect(
      provider.readFolders(target, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
        now,
      }),
    ).rejects.toMatchObject({ code: 'protocol' });
    stub.omitFetchUid = undefined;

    // P0-5: UID SEARCH returning OK without untagged * SEARCH must fail, not pretend 0 emails
    stub.omitSearchUntagged = true;
    await expect(
      provider.readFolders(target, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
        now,
      }),
    ).rejects.toMatchObject({ code: 'protocol' });
  });

  it('aborts before dialing and before FETCH when assertPermitted fails mid-flight (P0-1)', async () => {
    const stub = await startImapStubServer({
      mode: 'imaps',
      validCredentials: { 'alice@example.test': 'pass' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(stub);

    const provider = createImapReadProvider({
      transport: testTransportFor(stub, { resolveDelayMs: 25 }),
    });
    const target: EmailConnectionTarget = {
      providerKind: 'imap',
      emailAddress: 'alice@example.test',
      imapHost: stub.hostname,
      imapPort: stub.port,
      tlsMode: 'imaps',
      password: 'pass',
    };

    // Guard passes before DNS, then fails right after DNS -> 0 TCP/TLS connections opened!
    let guardCalls = 0;
    await expect(
      provider.readFolders(target, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
        async assertPermitted() {
          guardCalls += 1;
          if (guardCalls >= 2) throw new Error('paused_after_dns');
        },
      }),
    ).rejects.toThrow('paused_after_dns');
    expect(stub.connectionCount).toBe(0);
    expect(stub.readCount).toBe(0);
  });

  it('upgrades STARTTLS, rejects plaintext smuggling (P0-7), refuses LOGINDISABLED (P1-1), and enforces fixed command deadline (P1-2)', async () => {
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

    // P0-7: Plaintext smuggling injected immediately after STARTTLS OK must be rejected before TLS upgrade
    const smuggleStub = await startImapStubServer({
      mode: 'starttls',
      smuggleAfterStarttlsOk: '* CAPABILITY IMAP4rev1 ID\r\nA0003 OK spoofed\r\n',
      validCredentials: { 'alice@example.test': 'never-send' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(smuggleStub);
    const smuggleProvider = createImapReadProvider({ transport: testTransportFor(smuggleStub) });
    await expect(
      smuggleProvider.probeAndListFolders({ ...target, imapPort: smuggleStub.port }),
    ).rejects.toMatchObject({ code: 'tls' });
    expect(smuggleStub.commands.some((c) => c.startsWith('LOGIN'))).toBe(false);

    // P1-1: LOGINDISABLED advertised after TLS must fail immediately without issuing LOGIN
    const noLoginStub = await startImapStubServer({
      mode: 'imaps',
      advertiseLoginDisabledAfterTls: true,
      validCredentials: { 'alice@example.test': 'never-send' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(noLoginStub);
    const noLoginProvider = createImapReadProvider({ transport: testTransportFor(noLoginStub) });
    await expect(
      noLoginProvider.probeAndListFolders({
        ...target,
        tlsMode: 'imaps',
        imapPort: noLoginStub.port,
      }),
    ).rejects.toMatchObject({ code: 'authentication' });
    expect(noLoginStub.commands.some((c) => c.startsWith('LOGIN'))).toBe(false);

    // P1-2: Slow drip frames cannot reset the fixed per-command deadline
    const slowStub = await startImapStubServer({
      mode: 'imaps',
      slowDripFrameCount: 20,
      slowDripIntervalMs: 80,
      validCredentials: { 'alice@example.test': 'pass' },
      mailboxes: sampleMailboxes(),
    });
    stubs.push(slowStub);
    const slowProvider = createImapReadProvider({
      transport: testTransportFor(slowStub),
      commandTimeoutMs: 300,
    });
    await expect(
      slowProvider.probeAndListFolders({
        ...target,
        tlsMode: 'imaps',
        imapPort: slowStub.port,
        password: 'pass',
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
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

    const untrustedProvider = createImapReadProvider({
      transport: testTransportFor(stub, { trustCert: false }),
    });
    await expect(untrustedProvider.probeAndListFolders(baseTarget)).rejects.toMatchObject({
      code: 'tls',
    });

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

    stub.hangOnFolder = 'INBOX';
    await expect(
      trustedProvider.readFolders(baseTarget, {
        folders: [{ name: 'INBOX', displayName: 'INBOX' }],
        lookbackDays: 7,
        maxMessages: 20,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('permits operator-allowlisted 198.18.0.0/15 fake-DNS hostnames while still blocking raw IPs, unlisted hosts, and private/loopback addresses', async () => {
    const previous = process.env.EMAIL_CONNECTOR_ALLOWED_FAKE_DNS_HOSTS;
    const dialed: string[] = [];
    const fakeTransport = (resolvedAddress: string): ImapTransport => ({
      resolve: async () => [{ address: resolvedAddress, family: 4 }],
      connectTls: ({ address }) => {
        dialed.push(address);
        throw new EmailProviderError('connection', 'dial-reached');
      },
      connectTcp: () => {
        throw new EmailProviderError('connection', 'unexpected-tcp');
      },
      upgradeTls: () => {
        throw new EmailProviderError('connection', 'unexpected-upgrade');
      },
    });
    const baseTarget: EmailConnectionTarget = {
      providerKind: 'imap',
      emailAddress: 'alice@example.test',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      tlsMode: 'imaps',
      password: 'secret',
    };

    try {
      delete process.env.EMAIL_CONNECTOR_ALLOWED_FAKE_DNS_HOSTS;
      await expect(
        createImapReadProvider({ transport: fakeTransport('198.18.2.238') }).probeAndListFolders(
          baseTarget,
        ),
      ).rejects.toMatchObject({ code: 'blocked_address' });
      expect(dialed).toHaveLength(0);

      process.env.EMAIL_CONNECTOR_ALLOWED_FAKE_DNS_HOSTS = 'imap.qq.com, imap.163.com';

      // Exact allowlisted hostname on 198.18/15 passes DNS guard and reaches pinned TLS dial.
      await expect(
        createImapReadProvider({ transport: fakeTransport('198.18.2.238') }).probeAndListFolders(
          baseTarget,
        ),
      ).rejects.toMatchObject({ code: 'connection', message: 'dial-reached' });
      expect(dialed).toEqual(['198.18.2.238']);

      // Unlisted hostname on 198.18/15 remains blocked.
      await expect(
        createImapReadProvider({ transport: fakeTransport('198.18.2.240') }).probeAndListFolders({
          ...baseTarget,
          imapHost: 'imap.unlisted.example',
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });

      // Raw IP in 198.18/15 is never matched by fake-DNS allowlist.
      await expect(
        createImapReadProvider({ transport: fakeTransport('198.18.2.238') }).probeAndListFolders({
          ...baseTarget,
          imapHost: '198.18.2.238',
        }),
      ).rejects.toMatchObject({ code: 'blocked_address' });

      // Even an allowlisted hostname resolving to loopback or RFC1918 stays blocked.
      await expect(
        createImapReadProvider({ transport: fakeTransport('127.0.0.1') }).probeAndListFolders(
          baseTarget,
        ),
      ).rejects.toMatchObject({ code: 'blocked_address' });
      await expect(
        createImapReadProvider({ transport: fakeTransport('10.0.0.1') }).probeAndListFolders(
          baseTarget,
        ),
      ).rejects.toMatchObject({ code: 'blocked_address' });
    } finally {
      if (previous === undefined) delete process.env.EMAIL_CONNECTOR_ALLOWED_FAKE_DNS_HOSTS;
      else process.env.EMAIL_CONNECTOR_ALLOWED_FAKE_DNS_HOSTS = previous;
    }
  });
});
