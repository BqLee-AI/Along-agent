import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { createServer as createTlsServer, TLSSocket, type TLSSocketOptions } from 'node:tls';

export interface StubEmailMessage {
  uid: number;
  messageId?: string;
  from: string;
  subject: string;
  date: string; // RFC 2822 date
  internalDate: string; // e.g. "12-Dec-2026 09:30:00 +0000"
  receivedAtUtc: Date;
  flags: string[];
  contentType?: string;
  contentTransferEncoding?: string;
  rawBody: string;
  /** Exact raw octets for testing 8bit GBK/GB18030/ISO-8859-1 decoding. */
  rawBodyBytes?: Buffer;
  /** Optional IMAP nstring encoding mode for testing quoted-string and NIL bodies. */
  bodyWireFormat?: 'literal' | 'quoted' | 'nil';
}

export interface StubMailbox {
  name: string; // Raw IMAP name (e.g. "INBOX", "&XfJT0ZAB-", " LeadingSpace ")
  delimiter?: string;
  flags?: string[]; // e.g. ['\\Noselect']
  uidValidity?: number;
  unreadable?: boolean;
  messages: StubEmailMessage[];
}

export interface ImapStubOptions {
  mode: 'imaps' | 'starttls';
  hostname?: string;
  validCredentials: Record<string, string>; // email -> password
  mailboxes: StubMailbox[];
  advertiseId?: boolean;
  advertiseStarttls?: boolean;
  rejectStarttls?: boolean;
  smuggleAfterStarttlsOk?: string;
  advertiseLoginDisabledAfterTls?: boolean;
  omitSearchUntagged?: boolean;
  invalidSearchTokens?: string;
  omitUidValidity?: boolean;
  omitFetchUid?: number;
  emitUnsolicitedFetch?: boolean;
  slowDripFrameCount?: number;
  slowDripIntervalMs?: number;
  hangAfterGreeting?: boolean;
  hangOnFolder?: string;
  onCommand?: (cmd: string) => Promise<void> | void;
}

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function formatStubDates(date: Date): { date: string; internalDate: string } {
  const day = String(date.getUTCDate()).padStart(2, '0');
  const mon = MONTH_NAMES[date.getUTCMonth()]!;
  const year = date.getUTCFullYear();
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return {
    date: date.toUTCString(),
    internalDate: `${day}-${mon}-${year} ${hh}:${mm}:${ss} +0000`,
  };
}

const certCache = new Map<string, { key: string; cert: string }>();

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derInt = (bytes: Buffer) =>
  derTag(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes);
const derBitString = (bytes: Buffer) => derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
const derOctet = (bytes: Buffer) => derTag(0x04, bytes);
const derOid = (oid: string) => {
  const parts = oid.split('.').map(Number);
  const out = [parts[0]! * 40 + parts[1]!];
  for (const part of parts.slice(2)) {
    const seg: number[] = [part & 0x7f];
    let v = part >> 7;
    while (v > 0) {
      seg.unshift(0x80 | (v & 0x7f));
      v >>= 7;
    }
    out.push(...seg);
  }
  return derTag(0x06, Buffer.from(out));
};
const derUtf8 = (value: string) => derTag(0x0c, Buffer.from(value, 'utf8'));
const derGeneralizedTime = (date: Date) => {
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const text = `${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x18, Buffer.from(text, 'ascii'));
};

export function generateTestCertificate(hostname = 'imap.example.test'): {
  key: string;
  cert: string;
} {
  const cached = certCache.get(hostname);
  if (cached) return cached;
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const sha256WithRsa = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
  const serial = derInt(Buffer.concat([Buffer.from([0x01]), randomBytes(8)]));
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(hostname))));
  const now = new Date();
  const notBefore = derGeneralizedTime(new Date(now.getTime() - 3600_000));
  const notAfter = derGeneralizedTime(new Date(now.getTime() + 7 * 86_400_000));
  const basicConstraints = derSeq(
    derOid('2.5.29.19'),
    Buffer.from([0x01, 0x01, 0xff]),
    derOctet(derSeq(Buffer.from([0x01, 0x01, 0xff]))),
  );
  const san = derSeq(
    derOid('2.5.29.17'),
    derOctet(derSeq(derTag(0x82, Buffer.from(hostname, 'ascii')))),
  );
  const extensions = derTag(0xa3, derSeq(basicConstraints, san));
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    serial,
    sha256WithRsa,
    name,
    derSeq(notBefore, notAfter),
    name,
    spki,
    extensions,
  );
  const signer = createSign('sha256');
  signer.update(tbs);
  const signature = signer.sign(privateKey);
  const certDer = derSeq(tbs, sha256WithRsa, derBitString(signature));
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const material = { key: keyPem, cert: certPem };
  certCache.set(hostname, material);
  return material;
}

function unquoteImapToken(token: string): string {
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return token;
}

function splitImapArgs(rest: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let token = '"';
      i++;
      while (i < rest.length) {
        if (rest[i] === '\\' && i + 1 < rest.length) {
          token += rest[i]! + rest[i + 1]!;
          i += 2;
        } else if (rest[i] === '"') {
          token += '"';
          i++;
          break;
        } else {
          token += rest[i]!;
          i++;
        }
      }
      out.push(token);
    } else if (rest[i] === '(') {
      let depth = 0;
      let token = '';
      while (i < rest.length) {
        const ch = rest[i]!;
        token += ch;
        i++;
        if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) break;
        }
      }
      out.push(token);
    } else {
      let token = '';
      while (i < rest.length && rest[i] !== ' ') {
        token += rest[i]!;
        i++;
      }
      out.push(token);
    }
  }
  return out;
}

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function parseImapDate(value: string): Date | null {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const month = MONTHS[match[2]!.toLowerCase()];
  if (month === undefined) return null;
  return new Date(Date.UTC(Number(match[3]), month, Number(match[1])));
}

function buildHeaderBlock(msg: StubEmailMessage): string {
  const lines = [
    `From: ${msg.from}`,
    `Subject: ${msg.subject}`,
    `Date: ${msg.date}`,
    ...(msg.messageId ? [`Message-ID: ${msg.messageId}`] : []),
    `Content-Type: ${msg.contentType ?? 'text/plain; charset=utf-8'}`,
    ...(msg.contentTransferEncoding
      ? [`Content-Transfer-Encoding: ${msg.contentTransferEncoding}`]
      : []),
  ];
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export interface ImapStubHandle {
  port: number;
  hostname: string;
  cert: string;
  key: string;
  connectionCount: number;
  readCount: number;
  fetchedBodyUids: number[];
  commands: string[];
  mailboxes: StubMailbox[];
  validCredentials: Record<string, string>;
  hangOnFolder: string | undefined;
  hangAfterGreeting: boolean;
  omitSearchUntagged: boolean;
  invalidSearchTokens: string | undefined;
  omitUidValidity: boolean;
  omitFetchUid: number | undefined;
  emitUnsolicitedFetch: boolean;
  advertiseLoginDisabledAfterTls: boolean;
  onCommand: ((cmd: string) => Promise<void> | void) | undefined;
  resetCounters(): void;
  close(): Promise<void>;
}

export async function startImapStubServer(options: ImapStubOptions): Promise<ImapStubHandle> {
  const hostname = options.hostname ?? 'imap.example.test';
  const { key, cert } = generateTestCertificate(hostname);
  const sockets = new Set<Socket>();

  const handle: ImapStubHandle = {
    port: 0,
    hostname,
    cert,
    key,
    connectionCount: 0,
    readCount: 0,
    fetchedBodyUids: [],
    commands: [],
    mailboxes: options.mailboxes,
    validCredentials: { ...options.validCredentials },
    hangOnFolder: options.hangOnFolder,
    hangAfterGreeting: options.hangAfterGreeting ?? false,
    omitSearchUntagged: options.omitSearchUntagged ?? false,
    invalidSearchTokens: options.invalidSearchTokens,
    omitUidValidity: options.omitUidValidity ?? false,
    omitFetchUid: options.omitFetchUid,
    emitUnsolicitedFetch: options.emitUnsolicitedFetch ?? false,
    advertiseLoginDisabledAfterTls: options.advertiseLoginDisabledAfterTls ?? false,
    onCommand: options.onCommand,
    resetCounters() {
      handle.connectionCount = 0;
      handle.readCount = 0;
      handle.fetchedBodyUids.length = 0;
      handle.commands.length = 0;
    },
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      const closed = once(server, 'close');
      server.close();
      await closed;
    },
  };

  function attachProtocol(rawSocket: Socket, alreadyTls: boolean) {
    let socket: Socket = rawSocket;
    let tlsActive = alreadyTls;
    let authenticated = false;
    let currentMailbox: StubMailbox | null = null;
    let buffer = '';
    let chain = Promise.resolve();

    const write = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        const idx = buffer.indexOf('\r\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!line.trim()) continue;
        chain = chain
          .then(() => handleLine(line))
          .catch(() => {
            socket.destroy();
          });
      }
    };

    const handleLine = async (line: string) => {
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx === -1) return;
      const tag = line.slice(0, spaceIdx);
      const body = line.slice(spaceIdx + 1).trim();
      const cmdMatch = /^([A-Za-z]+)(?:\s+(.*))?$/.exec(body);
      if (!cmdMatch) {
        write(`${tag} BAD invalid command`);
        return;
      }
      const cmd = cmdMatch[1]!.toUpperCase();
      const rest = cmdMatch[2] ?? '';
      handle.commands.push(
        cmd === 'LOGIN' ? 'LOGIN <redacted>' : `${cmd}${rest ? ` ${rest}` : ''}`,
      );

      if (handle.onCommand) {
        await handle.onCommand(cmd === 'LOGIN' ? 'LOGIN' : `${cmd}${rest ? ` ${rest}` : ''}`);
      }

      if (handle.hangAfterGreeting) return;

      if (cmd === 'CAPABILITY') {
        const caps = ['IMAP4rev1'];
        if (options.mode === 'starttls' && !tlsActive && options.advertiseStarttls !== false) {
          caps.push('STARTTLS', 'LOGINDISABLED');
        }
        if (tlsActive && handle.advertiseLoginDisabledAfterTls) {
          caps.push('LOGINDISABLED');
        }
        if (options.advertiseId !== false) caps.push('ID');
        write(`* CAPABILITY ${caps.join(' ')}`);
        write(`${tag} OK CAPABILITY completed`);
        return;
      }

      if (cmd === 'STARTTLS') {
        if (options.mode !== 'starttls' || tlsActive || options.rejectStarttls) {
          write(`${tag} NO STARTTLS unavailable`);
          return;
        }
        if (options.smuggleAfterStarttlsOk) {
          // Simulate CVE-2021-33503 plaintext response smuggling immediately after STARTTLS OK.
          if (!socket.destroyed) {
            socket.write(`${tag} OK Begin TLS negotiation\r\n${options.smuggleAfterStarttlsOk}`);
          }
          return;
        }
        write(`${tag} OK Begin TLS negotiation`);
        socket.off('data', onData);
        const tlsOpts: TLSSocketOptions = { isServer: true, key, cert };
        const upgraded = new TLSSocket(socket, tlsOpts);
        sockets.add(upgraded);
        upgraded.on('close', () => sockets.delete(upgraded));
        upgraded.on('error', () => upgraded.destroy());
        socket = upgraded;
        tlsActive = true;
        socket.on('data', onData);
        return;
      }

      if (cmd === 'ID') {
        write('* ID ("name" "AlongStubIMAP" "version" "1.0")');
        write(`${tag} OK ID completed`);
        return;
      }

      if (cmd === 'LOGIN') {
        if (!tlsActive) {
          write(`${tag} NO [PRIVACYREQUIRED] TLS required before LOGIN`);
          return;
        }
        const args = splitImapArgs(rest);
        const user = unquoteImapToken(args[0] ?? '');
        const pass = unquoteImapToken(args[1] ?? '');
        if (handle.validCredentials[user] && handle.validCredentials[user] === pass) {
          authenticated = true;
          write(`${tag} OK LOGIN completed`);
        } else {
          write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
        }
        return;
      }

      if (cmd === 'LOGOUT') {
        write('* BYE AlongStubIMAP logging out');
        write(`${tag} OK LOGOUT completed`);
        socket.end();
        return;
      }

      if (!authenticated) {
        write(`${tag} NO not authenticated`);
        return;
      }

      if (cmd === 'LIST') {
        const listArgs = splitImapArgs(rest);
        if (
          unquoteImapToken(listArgs[0] ?? '') === '' &&
          unquoteImapToken(listArgs[1] ?? '') === ''
        ) {
          write('* LIST (\\Noselect) "/" ""');
          write(`${tag} OK LIST completed`);
          return;
        }
        if (options.slowDripFrameCount && options.slowDripIntervalMs) {
          for (let i = 0; i < options.slowDripFrameCount; i++) {
            await new Promise((r) => setTimeout(r, options.slowDripIntervalMs));
            if (socket.destroyed) return;
            write(`* LIST (\\HasNoChildren) "/" "Folder-${i}"`);
          }
          write(`${tag} OK LIST completed`);
          return;
        }
        for (const box of handle.mailboxes) {
          const flags = (box.flags ?? ['\\HasNoChildren']).join(' ');
          const delim = box.delimiter === undefined ? '"/"' : `"${box.delimiter}"`;
          write(
            `* LIST (${flags}) ${delim} "${box.name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
          );
        }
        write(`${tag} OK LIST completed`);
        return;
      }

      if (cmd === 'EXAMINE') {
        const args = splitImapArgs(rest);
        const name = unquoteImapToken(args[0] ?? '');
        if (handle.hangOnFolder === name) return;
        const box = handle.mailboxes.find((item) => item.name === name);
        if (!box || box.unreadable || (box.flags ?? []).includes('\\Noselect')) {
          write(`${tag} NO Mailbox does not exist or is unreadable`);
          return;
        }
        currentMailbox = box;
        write(`* ${box.messages.length} EXISTS`);
        if (!handle.omitUidValidity) {
          write(`* OK [UIDVALIDITY ${box.uidValidity ?? 1001}] UIDs valid`);
        }
        write(`${tag} OK [READ-ONLY] EXAMINE completed`);
        return;
      }

      if (cmd === 'SELECT') {
        write(`${tag} NO SELECT is forbidden on read-only stub`);
        return;
      }

      if (cmd === 'UID') {
        if (!currentMailbox) {
          write(`${tag} BAD no mailbox examined`);
          return;
        }
        const upper = rest.toUpperCase();
        if (upper.startsWith('SEARCH ')) {
          if (handle.omitSearchUntagged) {
            write(`${tag} OK UID SEARCH completed`);
            return;
          }
          if (handle.invalidSearchTokens !== undefined) {
            write(`* SEARCH ${handle.invalidSearchTokens}`);
            write(`${tag} OK UID SEARCH completed`);
            return;
          }
          const sinceMatch = /SINCE\s+(\S+)/i.exec(rest);
          const sinceDate = sinceMatch ? parseImapDate(sinceMatch[1]!) : null;
          // Simulate RFC 3501 SINCE date-only granularity (ignoring time of day!)
          const matching = currentMailbox.messages.filter((m) => {
            if (!sinceDate) return true;
            const msgDayUtc = Date.UTC(
              m.receivedAtUtc.getUTCFullYear(),
              m.receivedAtUtc.getUTCMonth(),
              m.receivedAtUtc.getUTCDate(),
            );
            return msgDayUtc >= sinceDate.getTime();
          });
          const uids = matching.map((m) => m.uid).join(' ');
          write(uids ? `* SEARCH ${uids}` : '* SEARCH');
          write(`${tag} OK UID SEARCH completed`);
          return;
        }
        if (upper.startsWith('FETCH ')) {
          const fetchMatch = /^FETCH\s+(\S+)\s+\((.+)\)$/i.exec(rest.trim());
          if (!fetchMatch) {
            write(`${tag} BAD invalid FETCH`);
            return;
          }
          const uidList = fetchMatch[1]!.split(',').map((v) => Number(v));
          const itemsSpec = fetchMatch[2]!;
          const isMetadataOnly =
            !/BODY/i.test(itemsSpec) &&
            !/RFC822/i.test(itemsSpec) &&
            /INTERNALDATE/i.test(itemsSpec);

          if (!isMetadataOnly) {
            handle.readCount += 1;
          }

          if (handle.emitUnsolicitedFetch) {
            // Emit unsolicited async FLAGS notification for an unrelated UID.
            write('* 999 FETCH (UID 99999 FLAGS (\\Seen))');
          }

          const mutatesSeen = /\bBODY\[/i.test(itemsSpec) || /\bRFC822\b/i.test(itemsSpec);
          let seq = 0;
          for (const msg of currentMailbox.messages) {
            seq += 1;
            if (!uidList.includes(msg.uid)) continue;
            if (handle.omitFetchUid === msg.uid) continue;

            if (isMetadataOnly) {
              write(`* ${seq} FETCH (UID ${msg.uid} INTERNALDATE "${msg.internalDate}")`);
              continue;
            }

            handle.fetchedBodyUids.push(msg.uid);
            if (mutatesSeen && !msg.flags.includes('\\Seen')) {
              msg.flags.push('\\Seen');
            }
            const headerBuf = Buffer.from(buildHeaderBlock(msg), 'utf8');
            const partialMatch = /BODY\.PEEK\[TEXT\]<(\d+)\.(\d+)>/i.exec(itemsSpec);
            const rawBodyBuf = msg.rawBodyBytes ?? Buffer.from(msg.rawBody, 'utf8');
            const bodySlice = partialMatch
              ? rawBodyBuf.subarray(
                  Number(partialMatch[1]),
                  Number(partialMatch[1]) + Number(partialMatch[2]),
                )
              : rawBodyBuf;
            const bodyTag = partialMatch ? `BODY[TEXT]<${partialMatch[1]}>` : 'BODY[TEXT]';
            const flagsStr = msg.flags.join(' ');
            const prefix = `* ${seq} FETCH (UID ${msg.uid} FLAGS (${flagsStr}) INTERNALDATE "${msg.internalDate}" BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${headerBuf.length}}\r\n`;

            if (msg.bodyWireFormat === 'nil') {
              const tail = ` ${bodyTag} NIL)\r\n`;
              socket.write(
                Buffer.concat([Buffer.from(prefix, 'utf8'), headerBuf, Buffer.from(tail, 'utf8')]),
              );
            } else if (msg.bodyWireFormat === 'quoted') {
              const escaped = bodySlice
                .toString('latin1')
                .replace(/\\/g, '\\\\')
                .replace(/"/g, '\\"');
              const tail = ` ${bodyTag} "${escaped}")\r\n`;
              socket.write(
                Buffer.concat([Buffer.from(prefix, 'utf8'), headerBuf, Buffer.from(tail, 'utf8')]),
              );
            } else {
              const middle = ` ${bodyTag} {${bodySlice.length}}\r\n`;
              const suffix = ')\r\n';
              socket.write(
                Buffer.concat([
                  Buffer.from(prefix, 'utf8'),
                  headerBuf,
                  Buffer.from(middle, 'utf8'),
                  bodySlice,
                  Buffer.from(suffix, 'utf8'),
                ]),
              );
            }
          }
          write(`${tag} OK UID FETCH completed`);
          return;
        }
      }

      write(`${tag} BAD unsupported or forbidden command ${cmd}`);
    };

    socket.on('data', onData);
    write('* OK AlongStubIMAP ready');
  }

  const server =
    options.mode === 'imaps'
      ? createTlsServer({ key, cert }, (socket) => {
          handle.connectionCount += 1;
          sockets.add(socket);
          socket.on('close', () => sockets.delete(socket));
          socket.on('error', () => socket.destroy());
          attachProtocol(socket, true);
        })
      : createTcpServer((socket) => {
          handle.connectionCount += 1;
          sockets.add(socket);
          socket.on('close', () => sockets.delete(socket));
          socket.on('error', () => socket.destroy());
          attachProtocol(socket, false);
        });

  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  handle.port = (server.address() as AddressInfo).port;
  return handle;
}
