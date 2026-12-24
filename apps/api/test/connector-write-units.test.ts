import { afterEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import {
  buildFrozenRfc5322Message,
  createEmailSendActionCapability,
  extractUpstreamSmtpReceiptId,
  isVerifiableSmtpQueueId,
  openEmailCredential,
  openEmailWriteCredential,
  probeSmtpConnection,
  resolveAndValidateSmtpHost,
  sealEmailCredential,
  sealEmailWriteCredential,
  sendFrozenSmtpEmailOnce,
  type SmtpTransport,
} from '../src/features/email-connectors/public.js';
import {
  createFeishuCalendarWriteCapability,
  createFeishuDocWriteCapability,
  createFeishuWriteClient,
  FeishuWriteError,
  parseDocWriteTarget,
  type OfficeWriteGrantStore,
} from '../src/features/office-connectors/public.js';
import type { ExternalActionRow } from '../src/features/approvals/external-actions/store.js';
import { startSmtpStubServer, type SmtpStubHandle } from './helpers/smtp-stub-server.js';

const stubs: SmtpStubHandle[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

function smtpTransportForStub(stub: SmtpStubHandle): SmtpTransport {
  return {
    async resolve(hostname) {
      if (hostname === stub.hostname) return [{ address: '127.0.0.1', family: 4 }];
      throw new Error(`unexpected host ${hostname}`);
    },
    allowTestLoopback: true,
    connectTls: ({ address, port, family, servername }) =>
      tlsConnect({
        host: address,
        port,
        family,
        servername,
        rejectUnauthorized: true,
        ca: [stub.cert],
      }),
    connectTcp: ({ address, port, family }) => tcpConnect({ host: address, port, family }),
    upgradeTls: ({ socket, servername }) =>
      tlsConnect({ socket, servername, rejectUnauthorized: true, ca: [stub.cert] }),
  };
}

describe('SMTP crypto domain separation & SSRF protections', () => {
  it('separates email-smtp/1 AAD from email-imap/1 so ciphertexts cannot be swapped', () => {
    const key = Buffer.alloc(32, 7);
    const ownerId = randomUUID();
    const connectionId = randomUUID();
    const imapCipher = sealEmailCredential(
      key,
      {
        ownerId,
        connectionId,
        emailAddress: 'alice@example.com',
        imapHost: 'mail.example.com',
        imapPort: 465,
        tlsMode: 'imaps',
      },
      'secret-pass',
    );
    const smtpCipher = sealEmailWriteCredential(
      key,
      {
        ownerId,
        connectionId,
        purpose: 'email_send',
        senderAddress: 'alice@example.com',
        smtpHost: 'mail.example.com',
        smtpPort: 465,
        tlsMode: 'smtps',
      },
      'secret-pass',
    );

    expect(() =>
      openEmailWriteCredential(
        key,
        {
          ownerId,
          connectionId,
          purpose: 'email_send',
          senderAddress: 'alice@example.com',
          smtpHost: 'mail.example.com',
          smtpPort: 465,
          tlsMode: 'smtps',
        },
        imapCipher,
      ),
    ).toThrow();
    expect(() =>
      openEmailCredential(
        key,
        {
          ownerId,
          connectionId,
          emailAddress: 'alice@example.com',
          imapHost: 'mail.example.com',
          imapPort: 465,
          tlsMode: 'imaps',
        },
        smtpCipher,
      ),
    ).toThrow();
    expect(
      openEmailWriteCredential(
        key,
        {
          ownerId,
          connectionId,
          purpose: 'email_send',
          senderAddress: 'alice@example.com',
          smtpHost: 'mail.example.com',
          smtpPort: 465,
          tlsMode: 'smtps',
        },
        smtpCipher,
      ),
    ).toBe('secret-pass');
  });

  it('rejects non-public DNS answers including mixed public+private rebinding', async () => {
    const transport: SmtpTransport = {
      async resolve() {
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ];
      },
      connectTls: () => {
        throw new Error('must not dial');
      },
      connectTcp: () => {
        throw new Error('must not dial');
      },
      upgradeTls: () => {
        throw new Error('must not dial');
      },
    };
    await expect(resolveAndValidateSmtpHost('smtp.example.com', 465, transport)).rejects.toThrow(
      /公网安全校验/,
    );
  });
});

describe('SMTP receipt ID extraction and B6 delivery invariants', () => {
  it('accepts explicit server queue IDs and rejects plain English words or echoed client Message-ID (P1-02)', () => {
    const clientMsgId = 'abc12345@example.com';
    expect(
      extractUpstreamSmtpReceiptId(
        { code: 250, lines: ['2.0.0 Ok: queued as 3F4A12BC'] },
        clientMsgId,
      ),
    ).toBe('3F4A12BC');
    expect(
      extractUpstreamSmtpReceiptId({ code: 250, lines: ['OK id=1rAbCd-000123-45'] }, clientMsgId),
    ).toBe('1rAbCd-000123-45');
    expect(
      extractUpstreamSmtpReceiptId(
        { code: 250, lines: ['2.0.0 OK 1700000000 a1b2c3d4e5f6'] },
        clientMsgId,
      ),
    ).toBe('1700000000 a1b2c3d4e5f6');
    expect(
      extractUpstreamSmtpReceiptId({ code: 250, lines: ['2.0.0 OK'] }, clientMsgId),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId({ code: 250, lines: ['Message accepted'] }, clientMsgId),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId(
        { code: 250, lines: ['2.0.0 Message accepted successfully'] },
        clientMsgId,
      ),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId({ code: 250, lines: ['queued as successfully'] }, clientMsgId),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId({ code: 250, lines: [`queued as ${clientMsgId}`] }, clientMsgId),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId(
        { code: 250, lines: ['2.0.0 OK session-id=ABC12345'] },
        clientMsgId,
      ),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId(
        { code: 250, lines: ['2.0.0 OK request_id=12345'] },
        clientMsgId,
      ),
    ).toBeNull();
    expect(
      extractUpstreamSmtpReceiptId(
        { code: 250, lines: ['2.0.0 OK; id=1rAbCd-000123-45'] },
        clientMsgId,
      ),
    ).toBe('1rAbCd-000123-45');
    expect(isVerifiableSmtpQueueId('successfully', clientMsgId)).toBe(false);
    expect(isVerifiableSmtpQueueId('abc12345', clientMsgId)).toBe(false);
    expect(isVerifiableSmtpQueueId('3F4A12BC', clientMsgId)).toBe(true);

    // Late receipt verifyReceipt MUST require non-empty client_message_id (P1-02).
    const emailCap = createEmailSendActionCapability({} as never);
    const emailRow = {
      action_kind: 'email_send',
      frozen_action: {
        kind: 'email_send',
        envelope_recipients: ['bob@example.com'],
      },
    } as unknown as ExternalActionRow;
    const baseReceipt = {
      permit_id: randomUUID(),
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      action_kind: 'email_send' as const,
      presentation_hash: 'e'.repeat(64),
      upstream_receipt_id: '3F4A12BC',
      evidence: {
        source: 'smtp_server_queue_id',
        queue_id: '3F4A12BC',
        reply_code: 250,
        envelope_count: 1,
      },
    };
    expect(emailCap.executor.verifyReceipt(emailRow, baseReceipt)).toBe(false);
    expect(
      emailCap.executor.verifyReceipt(emailRow, {
        ...baseReceipt,
        evidence: { ...baseReceipt.evidence, client_message_id: '   ' },
      }),
    ).toBe(false);
    expect(
      emailCap.executor.verifyReceipt(emailRow, {
        ...baseReceipt,
        evidence: { ...baseReceipt.evidence, client_message_id: clientMsgId },
      }),
    ).toBe(true);
  });

  it('encodes multi-byte UTF-8 subjects on code-point boundaries and rejects non-ASCII addresses with ended settled (P2-03)', async () => {
    const subject = '你好世界🎉'.repeat(12);
    const raw = buildFrozenRfc5322Message(
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['bob@example.com'],
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject,
        body: 'Body',
      },
      'utf8-1@example.com',
    ).toString('utf8');
    const subjectMatch = /Subject: ([\s\S]*?)\r\nMessage-ID:/.exec(raw);
    expect(subjectMatch?.[1]).toBeTruthy();
    const encodedWords = subjectMatch![1]!.split(/\r\n /);
    expect(encodedWords.length).toBeGreaterThan(1);
    const decoded = encodedWords
      .map((w) => {
        const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(w);
        expect(m?.[1]).toBeTruthy();
        return Buffer.from(m![1]!, 'base64').toString('utf8');
      })
      .join('');
    expect(decoded).toBe(subject);
    expect(decoded).not.toContain('\uFFFD');

    const badDispatch = sendFrozenSmtpEmailOnce(
      {
        hostname: 'smtp.example.com',
        address: '93.184.216.34',
        family: 4,
      },
      {
        senderAddress: 'alice@example.com',
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        tlsMode: 'smtps',
        password: 'pw',
      },
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['收件人@example.com'],
        to: ['收件人@example.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Body',
      },
      {
        transport: {
          async resolve() {
            throw new Error('must not resolve');
          },
          connectTls() {
            throw new Error('must not dial');
          },
          connectTcp() {
            throw new Error('must not dial');
          },
          upgradeTls() {
            throw new Error('must not dial');
          },
        },
      },
    );
    expect(await badDispatch.outcome).toMatchObject({ kind: 'failed', reason: 'invalid_config' });
    expect(await badDispatch.ended).toEqual({ proof: 'never_started' });
  });

  it('omits Bcc from RFC 5322 headers while preserving envelope recipients', () => {
    const raw = buildFrozenRfc5322Message(
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['bob@example.com', 'secret@example.com'],
        to: ['bob@example.com'],
        cc: [],
        bcc: ['secret@example.com'],
        subject: '测试主题',
        body: 'Hello\nWorld',
      },
      'id-1@example.com',
    ).toString('utf8');
    expect(raw).not.toContain('Bcc:');
    expect(raw).not.toContain('secret@example.com');
    expect(raw).toContain('To: <bob@example.com>');
  });

  it('returns unknown on bare 250 OK without server queue ID and executed when queue ID exists', async () => {
    const bareStub = await startSmtpStubServer({
      mode: 'smtps',
      validUser: 'alice@example.com',
      validPassword: 'pw',
      dataReply: '250 2.0.0 OK',
    });
    stubs.push(bareStub);
    const bareTransport = smtpTransportForStub(bareStub);
    const bareDest = await resolveAndValidateSmtpHost(
      bareStub.hostname,
      bareStub.port,
      bareTransport,
    );
    const bareDispatch = sendFrozenSmtpEmailOnce(
      bareDest,
      {
        senderAddress: 'alice@example.com',
        smtpHost: bareStub.hostname,
        smtpPort: bareStub.port,
        tlsMode: 'smtps',
        password: 'pw',
      },
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['bob@example.com'],
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Body',
      },
      { transport: bareTransport },
    );
    expect(await bareDispatch.outcome).toMatchObject({
      kind: 'unknown',
      reason: 'missing_upstream_receipt_id',
    });
    await bareDispatch.ended;

    const okStub = await startSmtpStubServer({
      mode: 'starttls',
      validUser: 'alice@example.com',
      validPassword: 'pw',
      dataReply: '250 2.0.0 Ok: queued as Q99887766',
    });
    stubs.push(okStub);
    const okTransport = smtpTransportForStub(okStub);
    const okDest = await resolveAndValidateSmtpHost(okStub.hostname, okStub.port, okTransport);
    const okDispatch = sendFrozenSmtpEmailOnce(
      okDest,
      {
        senderAddress: 'alice@example.com',
        smtpHost: okStub.hostname,
        smtpPort: okStub.port,
        tlsMode: 'starttls',
        password: 'pw',
      },
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['bob@example.com'],
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Body',
      },
      { transport: okTransport },
    );
    expect(await okDispatch.outcome).toMatchObject({
      kind: 'executed',
      upstreamReceiptId: 'Q99887766',
    });
    await okDispatch.ended;
  });

  it('aborts BEFORE DATA with RSET+QUIT on partial RCPT rejection (B6)', async () => {
    const stub = await startSmtpStubServer({
      mode: 'smtps',
      validUser: 'alice@example.com',
      validPassword: 'pw',
      rejectRcpt: ['bad@example.com'],
    });
    stubs.push(stub);
    const transport = smtpTransportForStub(stub);
    const dest = await resolveAndValidateSmtpHost(stub.hostname, stub.port, transport);
    const dispatch = sendFrozenSmtpEmailOnce(
      dest,
      {
        senderAddress: 'alice@example.com',
        smtpHost: stub.hostname,
        smtpPort: stub.port,
        tlsMode: 'smtps',
        password: 'pw',
      },
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['good@example.com', 'bad@example.com'],
        to: ['good@example.com', 'bad@example.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Body',
      },
      { transport },
    );
    expect(await dispatch.outcome).toMatchObject({ kind: 'failed', reason: 'recipient_rejected' });
    await dispatch.ended;
    expect(stub.dataCount).toBe(0);
    expect(stub.commands).toContain('RSET');
  });

  it('refuses STARTTLS downgrade when server does not advertise STARTTLS', async () => {
    const stub = await startSmtpStubServer({
      mode: 'starttls',
      advertiseStarttls: false,
    });
    stubs.push(stub);
    const transport = smtpTransportForStub(stub);
    await expect(
      probeSmtpConnection(
        {
          senderAddress: 'alice@example.com',
          smtpHost: stub.hostname,
          smtpPort: stub.port,
          tlsMode: 'starttls',
          password: 'pw',
        },
        { transport },
      ),
    ).rejects.toThrow(/STARTTLS/);
  });

  it('returns unknown when connection echoes client Message-ID as queue ID', async () => {
    const stub = await startSmtpStubServer({
      mode: 'smtps',
      validUser: 'alice@example.com',
      validPassword: 'pw',
      dataReply: 'echo-message-id',
    });
    stubs.push(stub);
    const transport = smtpTransportForStub(stub);
    const dest = await resolveAndValidateSmtpHost(stub.hostname, stub.port, transport);
    const dispatch = sendFrozenSmtpEmailOnce(
      dest,
      {
        senderAddress: 'alice@example.com',
        smtpHost: stub.hostname,
        smtpPort: stub.port,
        tlsMode: 'smtps',
        password: 'pw',
      },
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['bob@example.com'],
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Body',
      },
      { transport, clientMessageId: 'self-echo-123@example.com' },
    );
    expect(await dispatch.outcome).toMatchObject({
      kind: 'unknown',
      reason: 'missing_upstream_receipt_id',
    });
    await dispatch.ended;
  });
  it('returns unknown on plain English 250 phrase without server queue ID (P1-02)', async () => {
    const phraseStub = await startSmtpStubServer({
      mode: 'smtps',
      validUser: 'alice@example.com',
      validPassword: 'pw',
      dataReply: '250 2.0.0 Message accepted successfully',
    });
    stubs.push(phraseStub);
    const transport = smtpTransportForStub(phraseStub);
    const dest = await resolveAndValidateSmtpHost(phraseStub.hostname, phraseStub.port, transport);
    const dispatch = sendFrozenSmtpEmailOnce(
      dest,
      {
        senderAddress: 'alice@example.com',
        smtpHost: phraseStub.hostname,
        smtpPort: phraseStub.port,
        tlsMode: 'smtps',
        password: 'pw',
      },
      {
        sender: 'alice@example.com',
        envelopeRecipients: ['bob@example.com'],
        to: ['bob@example.com'],
        cc: [],
        bcc: [],
        subject: 'Hi',
        body: 'Body',
      },
      { transport },
    );
    expect(await dispatch.outcome).toMatchObject({
      kind: 'unknown',
      reason: 'missing_upstream_receipt_id',
    });
    await dispatch.ended;
  });
});

describe('Feishu write adapters conditional write & zero-retry invariants (B6)', () => {
  it('permits only append:<parent_block_id> with positive integer document_revision_id (P1-08)', () => {
    expect(parseDocWriteTarget('append:doc_root', '7')).toEqual({
      kind: 'children_append',
      parentBlockId: 'doc_root',
      revisionId: 7,
    });
    expect(parseDocWriteTarget('block:blk_123', '42')).toBeNull();
    expect(parseDocWriteTarget('append:doc_root', '-1')).toBeNull();
    expect(parseDocWriteTarget('append:doc_root', '0')).toBeNull();
    expect(parseDocWriteTarget('full_document', '5')).toBeNull();
  });

  it('aligns Feishu v3 OAuth, device auth, and revoke requests with verified protocol (P1-03)', async () => {
    const seen: Array<{
      url: string;
      contentType: string | null;
      auth: string | null;
      body: string;
    }> = [];
    const client = createFeishuWriteClient(
      {
        appId: 'cli_v3',
        secret: 'sec_v3',
        key: Buffer.alloc(32, 3),
        origin: 'http://localhost:3000',
      },
      async (url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          url,
          contentType: headers.get('content-type'),
          auth: headers.get('authorization'),
          body: String(init?.body ?? ''),
        });
        if (url.endsWith('/oauth/v1/device_authorization')) {
          return new Response(
            JSON.stringify({
              device_code: 'dev_1',
              user_code: 'USER-1',
              verification_uri_complete:
                'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=USER-1',
              expires_in: 600,
              interval: 5,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/oauth/v1/revoke')) {
          return new Response(null, { status: 200 });
        }
        return new Response(
          JSON.stringify({
            access_token: 'a',
            refresh_token: 'r',
            expires_in: 3600,
            refresh_token_expires_in: 86400,
            scope: 'offline_access calendar:calendar.event:create',
          }),
          { status: 200 },
        );
      },
    );

    await client.exchange('calendar_write', 'code_1', 'ver_1');
    await client.refresh('calendar_write', 'rt_1');
    await client.startDevice('calendar_write');
    await client.pollDevice('calendar_write', 'dev_1');
    await client.revoke('tok_1');

    expect(seen.map((s) => new URL(s.url).origin)).toEqual(
      Array(5).fill('https://accounts.feishu.cn'),
    );
    expect(seen.map((s) => new URL(s.url).pathname)).toEqual([
      '/oauth/v3/token',
      '/oauth/v3/token',
      '/oauth/v1/device_authorization',
      '/oauth/v3/token',
      '/oauth/v1/revoke',
    ]);
    for (const req of seen) {
      expect(req.contentType).toBe('application/x-www-form-urlencoded');
    }
    expect(new URLSearchParams(seen[0]!.body).get('grant_type')).toBe('authorization_code');
    expect(new URLSearchParams(seen[0]!.body).get('client_id')).toBe('cli_v3');
    expect(new URLSearchParams(seen[0]!.body).get('client_secret')).toBe('sec_v3');
    expect(new URLSearchParams(seen[1]!.body).get('grant_type')).toBe('refresh_token');
    expect(seen[2]!.auth).toBe(`Basic ${Buffer.from('cli_v3:sec_v3').toString('base64')}`);
    expect(new URLSearchParams(seen[2]!.body).get('client_id')).toBe('cli_v3');
    expect(new URLSearchParams(seen[3]!.body).get('grant_type')).toBe(
      'urn:ietf:params:oauth:grant-type:device_code',
    );
    expect(new URLSearchParams(seen[4]!.body).get('client_id')).toBe('cli_v3');
    expect(new URLSearchParams(seen[4]!.body).get('client_secret')).toBe('sec_v3');
    expect(new URLSearchParams(seen[4]!.body).get('token')).toBe('tok_1');
  });

  it('accepts official Feishu group calendar IDs on single POST create (P1-06)', async () => {
    const calendarId = 'feishu.cn_a1b2c3d4e5@group.calendar.feishu.cn';
    let capturedUrl = '';
    let capturedBody: Record<string, unknown> | undefined;
    const store: OfficeWriteGrantStore = {
      status: async () => ({ ownerId: randomUUID(), configured: true, purposes: [] }),
      preRefreshForExecution: async () => {
        throw new Error('must not refresh inside executeOnce');
      },
      invalidateAfterDispatch: async () => {},
      disconnect: async () => ({ upstreamRevoked: null }),
    };
    const client = createFeishuWriteClient(
      { appId: 'cli_1', secret: 'sec', key: Buffer.alloc(32, 3), origin: 'http://localhost:3000' },
      async (url, init) => {
        capturedUrl = url;
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({ code: 0, data: { event: { event_id: 'evt_official_1' } } }),
          { status: 200 },
        );
      },
    );
    const cap = createFeishuCalendarWriteCapability(store, client);
    const row = {
      owner_id: randomUUID(),
      permit_id: randomUUID(),
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      presentation_hash: 'c'.repeat(64),
      action_kind: 'feishu_calendar_upsert',
      frozen_action: {
        kind: 'feishu_calendar_upsert',
        mode: 'create',
        calendar_id: calendarId,
        event_id: null,
        base_version: null,
        title: 'Sprint Sync',
        description: 'Agenda',
        start: {
          wall_time: '2026-12-25T10:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T10:00:00Z',
          display: '10:00',
        },
        end: {
          wall_time: '2026-12-25T11:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T11:00:00Z',
          display: '11:00',
        },
        participants: [],
        invitation_effect: 'none',
      },
    } as unknown as ExternalActionRow;
    const dispatch = cap.executor.executeOnce(row, {
      accessToken: 'tok',
      appId: 'cli_1',
      openId: 'ou_1',
      connectionId: row.target_connection_id,
      grantRevision: row.target_grant_revision,
    });
    const outcome = await dispatch.outcome;
    await dispatch.ended;
    expect(outcome.kind).toBe('executed');
    expect(capturedUrl).toContain(
      `/open-apis/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events`,
    );
    expect(capturedBody?.need_notification).toBe(false);
    expect(capturedBody).not.toHaveProperty('attendee_ability');
  });

  it('rejects Feishu Calendar create with participants or invitation effects before permit (P1-07)', async () => {
    const store: OfficeWriteGrantStore = {
      status: async () => ({ ownerId: randomUUID(), configured: true, purposes: [] }),
      preRefreshForExecution: async () => {
        throw new Error('must not refresh');
      },
      invalidateAfterDispatch: async () => {},
      disconnect: async () => ({ upstreamRevoked: null }),
    };
    const cap = createFeishuCalendarWriteCapability(store, {
      writeOnce: async () => {
        throw new Error('must not call upstream');
      },
    } as never);
    const makeRow = (participants: string[], invitation_effect: string) =>
      ({
        owner_id: randomUUID(),
        permit_id: randomUUID(),
        action_kind: 'feishu_calendar_upsert',
        frozen_action: {
          kind: 'feishu_calendar_upsert',
          mode: 'create',
          calendar_id: 'cal_1',
          event_id: null,
          base_version: null,
          title: 't',
          description: 'd',
          start: {
            wall_time: '2026-12-25T10:00:00',
            timezone_id: 'UTC',
            utc: '2026-12-25T10:00:00Z',
            display: '10:00',
          },
          end: {
            wall_time: '2026-12-25T11:00:00',
            timezone_id: 'UTC',
            utc: '2026-12-25T11:00:00Z',
            display: '11:00',
          },
          participants,
          invitation_effect,
        },
      }) as unknown as ExternalActionRow;

    const withParticipants = makeRow(['bob@example.com'], 'none');
    await expect(cap.authority.verifyOnline(withParticipants, 'execution')).rejects.toThrow();
    await expect(cap.executor.prepare(withParticipants)).rejects.toThrow();
    expect(await cap.executor.executeOnce(withParticipants, {}).outcome).toEqual({
      kind: 'failed',
    });

    const withInvite = makeRow([], 'sends_invite');
    await expect(cap.authority.verifyOnline(withInvite, 'execution')).rejects.toThrow();
    await expect(cap.executor.prepare(withInvite)).rejects.toThrow();
    expect(await cap.executor.executeOnce(withInvite, {}).outcome).toEqual({ kind: 'failed' });
  });

  it('fails closed for feishu_doc_write before permit with zero refreshes/writes while keeping verifyReceipt contract (P1-08)', async () => {
    let calls = 0;
    let refreshes = 0;
    const store: OfficeWriteGrantStore = {
      status: async () => ({ ownerId: randomUUID(), configured: true, purposes: [] }),
      preRefreshForExecution: async () => {
        refreshes += 1;
        throw new Error('must not refresh');
      },
      invalidateAfterDispatch: async () => {},
      disconnect: async () => ({ upstreamRevoked: null }),
    };
    const client = createFeishuWriteClient(
      { appId: 'cli_1', secret: 'sec', key: Buffer.alloc(32, 3), origin: 'http://localhost:3000' },
      async () => {
        calls += 1;
        throw new Error('must not call upstream');
      },
    );
    const cap = createFeishuDocWriteCapability(store, client);
    const permitId = randomUUID();
    const row = {
      owner_id: randomUUID(),
      permit_id: permitId,
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      presentation_hash: 'd'.repeat(64),
      action_kind: 'feishu_doc_write',
      frozen_action: {
        kind: 'feishu_doc_write',
        document_id: 'doc_1',
        position: 'append:doc_root',
        base_version: '10',
        before: '',
        after: 'appended text',
        visibility_effect: 'none',
      },
    } as unknown as ExternalActionRow;

    await expect(cap.authority.verifyOnline(row, 'execution')).rejects.toThrow(
      /strict version-equality/,
    );
    await expect(cap.executor.prepare(row)).rejects.toThrow(/strict version-equality/);
    const dispatch = cap.executor.executeOnce(row, {});
    expect(await dispatch.outcome).toEqual({ kind: 'failed' });
    expect(await dispatch.ended).toEqual({ proof: 'never_started' });
    expect(calls).toBe(0);
    expect(refreshes).toBe(0);

    // Receipt contract validator remains intact.
    const validReceipt = {
      permit_id: permitId,
      target_connection_id: row.target_connection_id,
      target_grant_revision: row.target_grant_revision,
      action_kind: 'feishu_doc_write' as const,
      presentation_hash: row.presentation_hash,
      upstream_receipt_id: 'doc_1:blk_new@11',
      evidence: {
        source: 'feishu_docx_append',
        document_id: 'doc_1',
        parent_block_id: 'doc_root',
        created_block_id: 'blk_new',
        client_token: permitId,
        base_version: '10',
        new_revision_id: 11,
        position: 'append:doc_root',
      },
    };
    expect(cap.executor.verifyReceipt(row, validReceipt)).toBe(true);
    expect(
      cap.executor.verifyReceipt(row, {
        ...validReceipt,
        evidence: { ...validReceipt.evidence, client_token: 'other-token' },
      }),
    ).toBe(false);
    expect(
      cap.executor.verifyReceipt(row, {
        ...validReceipt,
        evidence: { ...validReceipt.evidence, parent_block_id: 'other_parent' },
      }),
    ).toBe(false);
    expect(
      cap.executor.verifyReceipt(row, {
        ...validReceipt,
        evidence: { ...validReceipt.evidence, new_revision_id: 12 },
      }),
    ).toBe(false);
  });
});

describe('Feishu write adapters conditional write & zero-retry invariants (B6)', () => {
  it('rejects Feishu Calendar v4 mode=update because upstream lacks conditional writes', async () => {
    const store = {
      status: async () => ({ ownerId: randomUUID(), configured: true, purposes: [] }),
      preRefreshForExecution: async () => {
        throw new Error('must not refresh for unsupported update');
      },
      invalidateAfterDispatch: async () => {},
      disconnect: async () => ({ upstreamRevoked: null }),
    } satisfies OfficeWriteGrantStore;
    const cap = createFeishuCalendarWriteCapability(store, {
      writeOnce: async () => {
        throw new Error('must not call upstream');
      },
    } as never);
    const row = {
      action_kind: 'feishu_calendar_upsert',
      frozen_action: {
        kind: 'feishu_calendar_upsert',
        mode: 'update',
        calendar_id: 'cal_1',
        event_id: 'evt_1',
        base_version: '1',
        title: 't',
        description: 'd',
        start: {
          wall_time: '2026-12-25T10:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T10:00:00Z',
          display: '10:00',
        },
        end: {
          wall_time: '2026-12-25T11:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T11:00:00Z',
          display: '11:00',
        },
        participants: [],
        invitation_effect: 'none',
      },
    } as unknown as ExternalActionRow;
    await expect(cap.authority.verifyOnline(row, 'execution')).rejects.toThrow();
    await expect(cap.executor.prepare(row)).rejects.toThrow();
  });

  it('performs zero retry and zero refresh on reconnect or conflict after permit commit', async () => {
    let calls = 0;
    const invalidated: string[] = [];
    const store: OfficeWriteGrantStore = {
      status: async () => ({ ownerId: randomUUID(), configured: true, purposes: [] }),
      preRefreshForExecution: async () => {
        throw new Error('must not refresh after permit');
      },
      invalidateAfterDispatch: async (_o, _p, _r, reason) => {
        invalidated.push(reason);
      },
      disconnect: async () => ({ upstreamRevoked: null }),
    };
    const fakeClient = createFeishuWriteClient(
      { appId: 'cli_1', secret: 'sec', key: Buffer.alloc(32, 3), origin: 'http://localhost:3000' },
      async () => {
        calls += 1;
        return new Response(JSON.stringify({ code: 99991663, msg: 'token expired' }), {
          status: 401,
        });
      },
    );
    const calCap = createFeishuCalendarWriteCapability(store, fakeClient);
    const row = {
      owner_id: randomUUID(),
      permit_id: randomUUID(),
      target_connection_id: randomUUID(),
      target_grant_revision: randomUUID(),
      presentation_hash: 'a'.repeat(64),
      action_kind: 'feishu_calendar_upsert',
      frozen_action: {
        kind: 'feishu_calendar_upsert',
        mode: 'create',
        calendar_id: 'cal_1',
        event_id: null,
        base_version: null,
        title: 't',
        description: 'd',
        start: {
          wall_time: '2026-12-25T10:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T10:00:00Z',
          display: '10:00',
        },
        end: {
          wall_time: '2026-12-25T11:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T11:00:00Z',
          display: '11:00',
        },
        participants: [],
        invitation_effect: 'none',
      },
    } as unknown as ExternalActionRow;
    const dispatch = calCap.executor.executeOnce(row, {
      accessToken: 'tok',
      appId: 'cli_1',
      openId: 'ou_1',
      connectionId: row.target_connection_id,
      grantRevision: row.target_grant_revision,
    });
    expect(await dispatch.outcome).toEqual({ kind: 'failed' });
    await dispatch.ended;
    expect(calls).toBe(1);
    expect(invalidated).toEqual(['reconnect']);
  });

  it('rejects accumulated cross-purpose scopes on OAuth token exchange', async () => {
    const client = createFeishuWriteClient(
      { appId: 'cli_1', secret: 'sec', key: Buffer.alloc(32, 3), origin: 'http://localhost:3000' },
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'a',
            refresh_token: 'r',
            expires_in: 3600,
            refresh_token_expires_in: 86400,
            scope: 'offline_access calendar:calendar.event:create docx:document:write_only',
          }),
          { status: 200 },
        ),
    );
    await expect(client.exchange('calendar_write', 'code', 'ver')).rejects.toBeInstanceOf(
      FeishuWriteError,
    );
  });
});
