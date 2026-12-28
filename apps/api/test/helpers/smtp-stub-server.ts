import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';

export interface SmtpStubOptions {
  mode: 'smtps' | 'starttls';
  hostname?: string;
  validUser?: string;
  validPassword?: string;
  advertiseStarttls?: boolean;
  rejectStarttls?: boolean;
  rejectRcpt?: string[];
  dataReply?: string | 'echo-message-id' | 'drop-connection';
}

export interface SmtpStubHandle {
  port: number;
  hostname: string;
  cert: string;
  commands: string[];
  dataCount: number;
  receivedBodies: string[];
  rcptList: string[];
  close(): Promise<void>;
}

function derLen(length: number): Buffer {
  if (length < 128) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derInt(value: Buffer | number): Buffer {
  const buf = typeof value === 'number' ? Buffer.from([value]) : value;
  const padded = buf[0]! >= 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf;
  return der(0x02, padded);
}
function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out = [parts[0]! * 40 + parts[1]!];
  for (const part of parts.slice(2)) {
    const tmp = [part & 0x7f];
    for (let n = part >> 7; n > 0; n >>= 7) tmp.unshift((n & 0x7f) | 0x80);
    out.push(...tmp);
  }
  return der(0x06, Buffer.from(out));
}
function derSeq(...items: Buffer[]): Buffer {
  return der(0x30, Buffer.concat(items));
}
function derSet(...items: Buffer[]): Buffer {
  return der(0x31, Buffer.concat(items));
}
function derBitString(data: Buffer): Buffer {
  return der(0x03, Buffer.concat([Buffer.from([0]), data]));
}
function derUtf8(s: string): Buffer {
  return der(0x0c, Buffer.from(s, 'utf8'));
}
function derUtcTime(date: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear()).slice(-2);
  return der(
    0x17,
    Buffer.from(`${yy}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}000000Z`, 'ascii'),
  );
}

function createSelfSignedCert(hostname: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const sha256WithRsa = derSeq(derOid('1.2.840.113549.1.1.11'), der(0x05, Buffer.alloc(0)));
  const cn = derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(hostname))));
  const san = derSeq(
    derOid('2.5.29.17'),
    der(0x04, derSeq(der(0x82, Buffer.from(hostname, 'ascii')))),
  );
  const notBefore = new Date(Date.now() - 86_400_000);
  const notAfter = new Date(Date.now() + 30 * 86_400_000);
  const tbs = derSeq(
    der(0xa0, derInt(2)),
    derInt(randomBytes(8)),
    sha256WithRsa,
    cn,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    cn,
    spki,
    der(0xa3, derSeq(san)),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq(tbs, sha256WithRsa, derBitString(sig));
  const pem = (label: string, body: Buffer) =>
    `-----BEGIN ${label}-----\n${body.toString('base64').replace(/.{1,64}/g, '$&\n')}-----END ${label}-----\n`;
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: pem('CERTIFICATE', certDer),
  };
}

export async function startSmtpStubServer(options: SmtpStubOptions): Promise<SmtpStubHandle> {
  const hostname = options.hostname ?? 'smtp.fixture.test';
  const { key, cert } = createSelfSignedCert(hostname);
  const commands: string[] = [];
  const receivedBodies: string[] = [];
  const rcptList: string[] = [];
  const sockets = new Set<Socket>();
  let dataCount = 0;

  function handleSocket(initialSocket: Socket, initialTls: boolean) {
    let socket = initialSocket;
    let isTls = initialTls;
    let buffer = '';
    let inData = false;
    let authStage: 'none' | 'login-user' | 'login-pass' = 'none';
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});

    const send = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (inData) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end < 0) return;
        const body = buffer.slice(0, end);
        buffer = buffer.slice(end + 5);
        inData = false;
        dataCount += 1;
        receivedBodies.push(body);
        if (options.dataReply === 'drop-connection') {
          socket.destroy();
          return;
        }
        if (options.dataReply === 'echo-message-id') {
          const match = /^Message-ID:\s*<([^>]+)>/im.exec(body);
          send(`250 2.0.0 Ok: queued as ${match?.[1] ?? 'unknown'}`);
          return;
        }
        send(options.dataReply ?? '250 2.0.0 Ok: queued as 9F8E7D6C5B');
        return;
      }

      for (;;) {
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) return;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        commands.push(line);

        if (authStage === 'login-user') {
          authStage = 'login-pass';
          send('334 UGFzc3dvcmQ6');
          continue;
        }
        if (authStage === 'login-pass') {
          authStage = 'none';
          const pass = Buffer.from(line, 'base64').toString('utf8');
          if (!options.validPassword || pass === options.validPassword) {
            send('235 2.7.0 Authentication successful');
          } else {
            send('535 5.7.8 Authentication failed');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ')) {
          const caps = ['250-smtp.fixture.test'];
          if (!isTls && options.advertiseStarttls !== false) caps.push('250-STARTTLS');
          caps.push('250 AUTH PLAIN LOGIN');
          for (const cap of caps) send(cap);
          continue;
        }
        if (upper === 'STARTTLS') {
          if (options.rejectStarttls || options.advertiseStarttls === false) {
            send('454 TLS not available');
            continue;
          }
          send('220 Ready to start TLS');
          socket.removeListener('data', onData);
          const tlsSocket = new TLSSocket(socket, { isServer: true, key, cert });
          socket = tlsSocket;
          isTls = true;
          sockets.add(tlsSocket);
          tlsSocket.on('close', () => sockets.delete(tlsSocket));
          tlsSocket.on('error', () => {});
          tlsSocket.on('data', onData);
          return;
        }
        if (upper.startsWith('AUTH PLAIN ')) {
          const decoded = Buffer.from(line.slice(11).trim(), 'base64').toString('utf8');
          const parts = decoded.split('\0');
          const user = parts[1] ?? '';
          const pass = parts[2] ?? '';
          if (
            (!options.validUser || user === options.validUser) &&
            (!options.validPassword || pass === options.validPassword)
          ) {
            send('235 2.7.0 Authentication successful');
          } else {
            send('535 5.7.8 Authentication failed');
          }
          continue;
        }
        if (upper === 'AUTH LOGIN') {
          authStage = 'login-user';
          send('334 VXNlcm5hbWU6');
          continue;
        }
        if (upper.startsWith('MAIL FROM:')) {
          send('250 2.1.0 Ok');
          continue;
        }
        if (upper.startsWith('RCPT TO:')) {
          const match = /<([^>]+)>/.exec(line);
          const addr = match?.[1] ?? '';
          if (options.rejectRcpt?.includes(addr)) {
            send('550 5.1.1 User unknown');
          } else {
            rcptList.push(addr);
            send('250 2.1.5 Ok');
          }
          continue;
        }
        if (upper === 'DATA') {
          inData = true;
          send('354 End data with <CR><LF>.<CR><LF>');
          continue;
        }
        if (upper === 'RSET') {
          rcptList.length = 0;
          send('250 2.0.0 Ok');
          continue;
        }
        if (upper === 'QUIT') {
          send('221 2.0.0 Bye');
          socket.end();
          return;
        }
        send('500 Unrecognized command');
      }
    };

    socket.on('data', onData);
    send('220 smtp.fixture.test ESMTP ready');
  }

  const server =
    options.mode === 'smtps'
      ? createTlsServer({ key, cert }, (socket) => handleSocket(socket, true))
      : createTcpServer((socket) => handleSocket(socket, false));

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    port,
    hostname,
    cert,
    commands,
    get dataCount() {
      return dataCount;
    },
    receivedBodies,
    rcptList,
    async close() {
      // Close listening socket first, then destroy open connections cleanly.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const s of sockets) s.destroy();
      await closed;
    },
  };
}
