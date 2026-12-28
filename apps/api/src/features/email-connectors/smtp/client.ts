import { randomUUID } from 'node:crypto';
import { isIP, type Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { EmailWriteTlsMode } from '@along/contracts';
import { EmailProviderError } from '../provider.js';
import {
  productionSmtpTransport,
  resolveAndValidateSmtpHost,
  type ResolvedSmtpDestination,
  type SmtpTransport,
} from '../transport.js';

const CMD_TIMEOUT_MS = 12_000;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_REPLY_LINES = 64;

export interface SmtpConnectionTarget {
  senderAddress: string;
  smtpHost: string;
  smtpPort: number;
  tlsMode: EmailWriteTlsMode;
  password: string;
}

export interface FrozenSmtpMessage {
  sender: string;
  envelopeRecipients: readonly string[];
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  subject: string;
  body: string;
}

export type SmtpSendOutcome =
  | {
      kind: 'executed';
      upstreamReceiptId: string;
      replyCode: number;
      clientMessageId: string;
      envelopeCount: number;
    }
  | { kind: 'failed'; reason: string }
  | { kind: 'unknown'; reason: string };

interface SmtpReply {
  code: number;
  lines: string[];
}

function assertNoCtl(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new EmailProviderError('invalid_config', `${label} 包含非法控制字符。`);
  }
}

function assertSafeAddress(value: string, label: string): string {
  const trimmed = value.trim();
  // Reject non-ASCII addresses upfront: RFC 5322 headers are emitted in ASCII and
  // we do not implement SMTPUTF8; unsupported addresses must fail before permit commit.
  if (
    !trimmed ||
    trimmed.length > 320 ||
    !/^[\x21-\x7e]+$/.test(trimmed) ||
    /[<>(),;:"\\]/.test(trimmed)
  ) {
    throw new EmailProviderError(
      'invalid_config',
      `${label} 格式无效或包含暂不支持的非 ASCII 字符。`,
    );
  }
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1 || trimmed.indexOf('@') !== at) {
    throw new EmailProviderError('invalid_config', `${label} 格式无效。`);
  }
  return trimmed;
}

function encodeMimeWordUtf8(text: string): string {
  assertNoCtl(text, '邮件主题');
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  // Split strictly on Unicode code-point boundaries so no multi-byte UTF-8 character
  // is ever severed across RFC 2047 encoded-words (<= 45 raw bytes -> <= 75 chars).
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes > 0 && currentBytes + chBytes > 45) {
      chunks.push(`=?UTF-8?B?${Buffer.from(current, 'utf8').toString('base64')}?=`);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (currentBytes > 0) {
    chunks.push(`=?UTF-8?B?${Buffer.from(current, 'utf8').toString('base64')}?=`);
  }
  return chunks.join('\r\n ');
}

/**
 * Formats an exact RFC 5322 payload from the frozen action only.
 * Never includes Bcc headers; dot-stuffs lines beginning with `.` per RFC 5321 §4.5.2.
 */
export function buildFrozenRfc5322Message(msg: FrozenSmtpMessage, clientMessageId: string): Buffer {
  const sender = assertSafeAddress(msg.sender, '发件人');
  const envelope = msg.envelopeRecipients.map((addr) => assertSafeAddress(addr, '收件人'));
  if (!envelope.length) {
    throw new EmailProviderError('invalid_config', '至少需要一个实际信封收件人。');
  }
  const to = msg.to.map((addr) => assertSafeAddress(addr, 'To'));
  const cc = msg.cc.map((addr) => assertSafeAddress(addr, 'Cc'));
  // Validate Bcc addresses without emitting them into visible headers.
  for (const bcc of msg.bcc) assertSafeAddress(bcc, 'Bcc');
  assertNoCtl(clientMessageId, 'Message-ID');

  const headers = [
    `From: <${sender}>`,
    ...(to.length ? [`To: ${to.map((a) => `<${a}>`).join(', ')}`] : []),
    ...(cc.length ? [`Cc: ${cc.map((a) => `<${a}>`).join(', ')}`] : []),
    `Subject: ${encodeMimeWordUtf8(msg.subject)}`,
    `Message-ID: <${clientMessageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const base64Body = Buffer.from(msg.body, 'utf8').toString('base64');
  const wrappedBody = base64Body.replace(/.{1,76}/g, '$&\r\n');
  const raw = `${headers.join('\r\n')}\r\n\r\n${wrappedBody}${wrappedBody.endsWith('\r\n') ? '' : '\r\n'}.\r\n`;
  return Buffer.from(raw, 'ascii');
}

/**
 * Validates that a token has real server-issued queue/acceptance ID structure:
 * - contains at least one ASCII digit (rules out plain English words like "successfully")
 * - bounded length and safe identifier charset (or Gmail "<10-digit> <token>")
 * - does not match the client-generated Message-ID (full or local-part).
 */
export function isVerifiableSmtpQueueId(candidate: string, clientMessageId?: string): boolean {
  const trimmed = candidate.trim();
  if (trimmed.length < 5 || trimmed.length > 128) return false;
  const isGmailToken = /^[0-9]{10}\s+[A-Za-z0-9._-]{8,64}$/.test(trimmed);
  const isQueueToken = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{4,127}$/.test(trimmed) && /\d/.test(trimmed);
  if (!isGmailToken && !isQueueToken) return false;
  if (clientMessageId) {
    const normalizedClientId = clientMessageId.replace(/^<|>$/g, '').toLowerCase();
    const normalizedClientLocal = normalizedClientId.split('@')[0] ?? normalizedClientId;
    const lower = trimmed.toLowerCase();
    if (lower === normalizedClientId || lower === normalizedClientLocal) return false;
  }
  return true;
}

/**
 * Extract only an explicit server-issued queue/acceptance ID from a 250 DATA reply.
 * Never accepts bare "250 OK", natural-language phrases ("Message accepted successfully"),
 * or our own client Message-ID.
 */
export function extractUpstreamSmtpReceiptId(
  reply: SmtpReply,
  clientMessageId: string,
): string | null {
  if (reply.code !== 250) return null;
  const joined = reply.lines.join(' ');
  const patterns: RegExp[] = [
    /\bqueued\s+as\s+([A-Za-z0-9][A-Za-z0-9._:@/-]{4,127})(?=$|[\s;,])/i,
    // Require standalone field boundary before `id=` so keys like `session-id=` or
    // `request_id=` are never mistaken for an SMTP queue/acceptance identifier (P1-02).
    /(?:^|[\s;,])id=([A-Za-z0-9][A-Za-z0-9._:@/-]{4,127})(?=$|[\s;,])/i,
    /\bqueue\s+id[:=\s]+([A-Za-z0-9][A-Za-z0-9._:@/-]{4,127})(?=$|[\s;,])/i,
    /\bOK\s+([0-9]{10}\s+[A-Za-z0-9._-]{8,64})\b/,
  ];
  for (const re of patterns) {
    const match = re.exec(joined);
    if (!match?.[1]) continue;
    const candidate = match[1].trim().replace(/\s+/g, ' ');
    if (isVerifiableSmtpQueueId(candidate, clientMessageId)) {
      return candidate;
    }
  }
  return null;
}

class SmtpSession {
  private socket: Socket | TLSSocket;
  private buffer = Buffer.alloc(0);
  private pending: {
    resolve: (reply: SmtpReply) => void;
    reject: (error: Error) => void;
    lines: string[];
    code: number | null;
  } | null = null;
  private closed = false;
  private failure: Error | null = null;
  private readonly closePromise: Promise<Record<string, unknown>>;
  private resolveClose!: (evidence: Record<string, unknown>) => void;

  private readonly onData = (chunk: Buffer) => this.handleData(chunk);
  private readonly onError = (error: Error) => this.handleSocketError(error);
  private readonly onClose = () => this.handleClose();

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    const deferred = Promise.withResolvers<Record<string, unknown>>();
    this.closePromise = deferred.promise;
    this.resolveClose = deferred.resolve;
    this.attach(socket);
  }

  private attach(socket: Socket | TLSSocket): void {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.once('close', this.onClose);
  }

  private detach(socket: Socket | TLSSocket): void {
    socket.removeListener('data', this.onData);
    socket.removeListener('error', this.onError);
    socket.removeListener('close', this.onClose);
  }

  get ended(): Promise<Record<string, unknown>> {
    return this.closePromise;
  }

  private handleData(chunk: Buffer): void {
    if (this.buffer.length + chunk.length > MAX_LINE_BYTES * 2) {
      this.fail(new EmailProviderError('protocol', 'SMTP 响应超过安全大小限制。'));
      this.destroy();
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  private handleSocketError(error: Error): void {
    const isTls =
      error.name === 'Error' &&
      /certificate|tls|ssl|self[- ]signed|hostname|altname/i.test(error.message);
    this.fail(
      new EmailProviderError(
        isTls ? 'tls' : 'connection',
        isTls ? 'SMTP TLS 证书校验失败。' : 'SMTP 连接异常中断。',
      ),
    );
  }

  private handleClose(): void {
    this.closed = true;
    this.fail(new EmailProviderError('connection', 'SMTP 连接已关闭。'));
    this.resolveClose({ proof: 'socket_closed' });
  }

  private fail(error: Error): void {
    if (!this.failure) this.failure = error;
    const pending = this.pending;
    if (pending) {
      this.pending = null;
      pending.reject(error);
    }
  }

  private drain(): void {
    while (this.pending) {
      const idx = this.buffer.indexOf(0x0a); // \n
      if (idx < 0) return;
      if (idx > MAX_LINE_BYTES) {
        this.fail(new EmailProviderError('protocol', 'SMTP 响应行过长。'));
        this.destroy();
        return;
      }
      let line = this.buffer.subarray(0, idx).toString('utf8');
      this.buffer = this.buffer.subarray(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const match = /^([0-9]{3})([ -])(.*)$/.exec(line);
      if (!match) {
        this.fail(new EmailProviderError('protocol', 'SMTP 响应格式无效。'));
        this.destroy();
        return;
      }
      const code = Number(match[1]);
      const sep = match[2];
      const text = match[3] ?? '';
      if (this.pending.code !== null && this.pending.code !== code) {
        this.fail(new EmailProviderError('protocol', 'SMTP 多行响应状态码不一致。'));
        this.destroy();
        return;
      }
      this.pending.code = code;
      this.pending.lines.push(text);
      if (this.pending.lines.length > MAX_REPLY_LINES) {
        this.fail(new EmailProviderError('protocol', 'SMTP 响应行数过多。'));
        this.destroy();
        return;
      }
      if (sep === ' ') {
        const done = this.pending;
        this.pending = null;
        done.resolve({ code, lines: done.lines });
      }
    }
  }

  async readReply(signal?: AbortSignal): Promise<SmtpReply> {
    if (this.failure) throw this.failure;
    if (this.closed) throw new EmailProviderError('connection', 'SMTP 连接已关闭。');
    const deferred = Promise.withResolvers<SmtpReply>();
    this.pending = { ...deferred, lines: [], code: null };
    const timer = setTimeout(() => {
      if (this.pending) {
        const err = new EmailProviderError('timeout', 'SMTP 响应超时。');
        this.fail(err);
        this.destroy();
      }
    }, CMD_TIMEOUT_MS);
    const onAbort = () => {
      if (this.pending) {
        this.fail(new EmailProviderError('timeout', 'SMTP 操作已取消。'));
        this.destroy();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      this.drain();
      return await deferred.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async sendCommand(command: string, signal?: AbortSignal): Promise<SmtpReply> {
    assertNoCtl(command, 'SMTP 命令');
    if (this.closed) throw new EmailProviderError('connection', 'SMTP 连接已关闭。');
    const replyPromise = this.readReply(signal);
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${command}\r\n`, 'utf8', (err) => {
        if (err) reject(new EmailProviderError('connection', 'SMTP 命令发送失败。'));
        else resolve();
      });
    });
    return replyPromise;
  }

  async sendRaw(payload: Buffer, signal?: AbortSignal): Promise<SmtpReply> {
    if (this.closed) throw new EmailProviderError('connection', 'SMTP 连接已关闭。');
    const replyPromise = this.readReply(signal);
    await new Promise<void>((resolve, reject) => {
      this.socket.write(payload, (err) => {
        if (err) reject(new EmailProviderError('connection', 'SMTP 报文发送失败。'));
        else resolve();
      });
    });
    return replyPromise;
  }

  assertCleanForStarttls(): void {
    if (this.buffer.length > 0) {
      throw new EmailProviderError('tls', 'STARTTLS 升级前检测到非法明文缓冲残留。');
    }
  }

  async upgradeToTls(
    transport: SmtpTransport,
    servername: string | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    this.assertCleanForStarttls();
    const rawSocket = this.socket;
    this.detach(rawSocket);
    this.buffer = Buffer.alloc(0);
    const tlsSocket = transport.upgradeTls({ socket: rawSocket, servername });
    this.socket = tlsSocket;
    this.attach(tlsSocket);
    await waitTlsSecure(tlsSocket, signal);
  }

  destroy(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }

  async quitQuietly(): Promise<void> {
    if (this.closed || this.socket.destroyed) return;
    try {
      await this.sendCommand('QUIT');
    } catch {
      /* Close unconditionally after best-effort QUIT. */
    } finally {
      this.destroy();
    }
  }
}

async function waitTcpConnect(socket: Socket, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new EmailProviderError('timeout', 'SMTP 连接超时。'));
    }, CMD_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
    };
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new EmailProviderError('connection', '无法连接到 SMTP 服务器。'));
    };
    const onAbort = () => {
      cleanup();
      socket.destroy();
      reject(new EmailProviderError('timeout', 'SMTP 连接已取消。'));
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitTlsSecure(socket: TLSSocket, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new EmailProviderError('timeout', 'SMTP TLS 握手超时。'));
    }, CMD_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('secureConnect', onSecure);
      socket.removeListener('error', onError);
    };
    const onSecure = () => {
      cleanup();
      if (!socket.authorized) {
        socket.destroy();
        reject(new EmailProviderError('tls', 'SMTP TLS 证书校验未通过。'));
        return;
      }
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new EmailProviderError('tls', 'SMTP TLS 握手或证书校验失败。'));
    };
    const onAbort = () => {
      cleanup();
      socket.destroy();
      reject(new EmailProviderError('timeout', 'SMTP TLS 握手已取消。'));
    };
    socket.once('secureConnect', onSecure);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseEhloCapabilities(reply: SmtpReply): Set<string> {
  const caps = new Set<string>();
  for (const line of reply.lines) {
    const token = line.trim().split(/\s+/)[0]?.toUpperCase();
    if (token) caps.add(token);
  }
  return caps;
}

function hasAuthMechanism(reply: SmtpReply, mechanism: 'PLAIN' | 'LOGIN'): boolean {
  return reply.lines.some((line) => {
    const parts = line.trim().toUpperCase().split(/\s+/);
    return parts[0] === 'AUTH' && parts.slice(1).includes(mechanism);
  });
}

async function openAuthenticatedSession(
  dest: ResolvedSmtpDestination,
  target: SmtpConnectionTarget,
  transport: SmtpTransport,
  signal?: AbortSignal,
): Promise<SmtpSession> {
  const servername = isIP(dest.hostname) === 0 ? dest.hostname : undefined;
  let socket: Socket | TLSSocket;
  if (target.tlsMode === 'smtps') {
    const tlsSocket = transport.connectTls({
      address: dest.address,
      port: target.smtpPort,
      family: dest.family,
      servername,
    });
    socket = tlsSocket;
    await waitTlsSecure(tlsSocket, signal);
  } else {
    socket = transport.connectTcp({
      address: dest.address,
      port: target.smtpPort,
      family: dest.family,
    });
    await waitTcpConnect(socket, signal);
  }

  const session = new SmtpSession(socket);
  try {
    const greeting = await session.readReply(signal);
    if (greeting.code !== 220) {
      throw new EmailProviderError('protocol', 'SMTP 服务器未返回正常欢迎响应。');
    }
    let ehlo = await session.sendCommand('EHLO along.local', signal);
    if (ehlo.code !== 250) {
      throw new EmailProviderError('protocol', 'SMTP EHLO 协商失败。');
    }
    if (target.tlsMode === 'starttls') {
      const caps = parseEhloCapabilities(ehlo);
      if (!caps.has('STARTTLS')) {
        throw new EmailProviderError('tls', 'SMTP 服务器不支持 STARTTLS，已拒绝明文降级。');
      }
      const starttls = await session.sendCommand('STARTTLS', signal);
      if (starttls.code !== 220) {
        throw new EmailProviderError('tls', 'SMTP STARTTLS 升级被拒绝。');
      }
      await session.upgradeToTls(transport, servername, signal);
      ehlo = await session.sendCommand('EHLO along.local', signal);
      if (ehlo.code !== 250) {
        throw new EmailProviderError('protocol', 'SMTP TLS 升级后 EHLO 失败。');
      }
    }

    const sender = assertSafeAddress(target.senderAddress, '发件人');
    assertNoCtl(target.password, 'SMTP 授权码');

    let authReply: SmtpReply;
    if (hasAuthMechanism(ehlo, 'PLAIN')) {
      const token = Buffer.from(`\0${sender}\0${target.password}`, 'utf8').toString('base64');
      authReply = await session.sendCommand(`AUTH PLAIN ${token}`, signal);
    } else if (hasAuthMechanism(ehlo, 'LOGIN')) {
      const start = await session.sendCommand('AUTH LOGIN', signal);
      if (start.code !== 334) {
        throw new EmailProviderError('authentication', 'SMTP AUTH LOGIN 被拒绝。');
      }
      const userPrompt = await session.sendCommand(
        Buffer.from(sender, 'utf8').toString('base64'),
        signal,
      );
      if (userPrompt.code !== 334) {
        throw new EmailProviderError('authentication', 'SMTP 用户名认证失败。');
      }
      authReply = await session.sendCommand(
        Buffer.from(target.password, 'utf8').toString('base64'),
        signal,
      );
    } else {
      throw new EmailProviderError('authentication', 'SMTP 服务器不支持 PLAIN 或 LOGIN 认证。');
    }

    if (authReply.code !== 235) {
      throw new EmailProviderError('authentication', 'SMTP 认证失败，请检查发件身份和授权码。');
    }
    return session;
  } catch (error) {
    session.destroy();
    await session.ended.catch(() => {});
    throw error;
  }
}

export async function probeSmtpConnection(
  target: SmtpConnectionTarget,
  options: { transport?: SmtpTransport; signal?: AbortSignal } = {},
): Promise<void> {
  const transport = options.transport ?? productionSmtpTransport;
  const dest = await resolveAndValidateSmtpHost(
    target.smtpHost,
    target.smtpPort,
    transport,
    options.signal,
  );
  const session = await openAuthenticatedSession(dest, target, transport, options.signal);
  await session.quitQuietly();
  await session.ended.catch(() => {});
}

/**
 * Single-attempt SMTP delivery using a pre-resolved, SSRF-validated destination.
 * Never retries, never falls back to IMAP, and classifies any 250 reply without
 * a verifiable upstream queue/acceptance ID as `unknown`.
 */
export function sendFrozenSmtpEmailOnce(
  dest: ResolvedSmtpDestination,
  target: SmtpConnectionTarget,
  message: FrozenSmtpMessage,
  options: { transport?: SmtpTransport; signal?: AbortSignal; clientMessageId?: string } = {},
): { outcome: Promise<SmtpSendOutcome>; ended: Promise<Record<string, unknown>> } {
  const transport = options.transport ?? productionSmtpTransport;
  const domain = target.senderAddress.slice(target.senderAddress.lastIndexOf('@') + 1).trim();
  const clientMessageId = options.clientMessageId ?? `${randomUUID()}@${domain || 'along.local'}`;
  const endedDeferred = Promise.withResolvers<Record<string, unknown>>();
  let session: SmtpSession | undefined;

  const outcome = (async (): Promise<SmtpSendOutcome> => {
    let rfc5322: Buffer;
    let sender: string;
    let recipients: string[];
    try {
      rfc5322 = buildFrozenRfc5322Message(message, clientMessageId);
      sender = assertSafeAddress(message.sender, '发件人');
      recipients = message.envelopeRecipients.map((addr) => assertSafeAddress(addr, '收件人'));
    } catch (error) {
      // P2-03: always settle `ended` on pre-connection validation failures.
      endedDeferred.resolve({ proof: 'never_started' });
      return {
        kind: 'failed',
        reason: error instanceof EmailProviderError ? error.code : 'invalid_config',
      };
    }
    let dataStarted = false;
    try {
      session = await openAuthenticatedSession(dest, target, transport, options.signal);
      // Forward its close event as the transport drained proof.
      session.ended.then(endedDeferred.resolve, () =>
        endedDeferred.resolve({ proof: 'socket_closed' }),
      );
    } catch (error) {
      endedDeferred.resolve({ proof: 'never_connected' });
      return {
        kind: 'failed',
        reason: error instanceof EmailProviderError ? error.code : 'connection',
      };
    }

    try {
      const mailFrom = await session.sendCommand(`MAIL FROM:<${sender}>`, options.signal);
      if (mailFrom.code !== 250) {
        await session.quitQuietly();
        return { kind: 'failed', reason: 'mail_from_rejected' };
      }

      // B6: ALL envelope recipients must be explicitly accepted BEFORE entering DATA.
      // If any recipient is rejected, abort with RSET and QUIT (zero mail sent).
      for (const rcpt of recipients) {
        const rcptReply = await session.sendCommand(`RCPT TO:<${rcpt}>`, options.signal);
        if (rcptReply.code !== 250 && rcptReply.code !== 251) {
          try {
            await session.sendCommand('RSET', options.signal);
          } catch {
            /* Best-effort RSET before closing socket. */
          }
          await session.quitQuietly();
          return { kind: 'failed', reason: 'recipient_rejected' };
        }
      }

      const dataReply = await session.sendCommand('DATA', options.signal);
      if (dataReply.code !== 354) {
        try {
          await session.sendCommand('RSET', options.signal);
        } catch {
          /* Best-effort RSET before closing socket. */
        }
        await session.quitQuietly();
        return { kind: 'failed', reason: 'data_rejected' };
      }

      // Once RFC 5322 bytes begin transmitting, any ambiguous outcome MUST be `unknown`.
      dataStarted = true;
      const finalReply = await session.sendRaw(rfc5322, options.signal);
      await session.quitQuietly();

      if (finalReply.code >= 400 && finalReply.code < 600) {
        return { kind: 'failed', reason: `smtp_${finalReply.code}` };
      }
      if (finalReply.code === 250) {
        const upstreamReceiptId = extractUpstreamSmtpReceiptId(finalReply, clientMessageId);
        if (upstreamReceiptId) {
          return {
            kind: 'executed',
            upstreamReceiptId,
            replyCode: finalReply.code,
            clientMessageId,
            envelopeCount: recipients.length,
          };
        }
        // B6: bare 250 without verifiable server queue/acceptance ID => unknown, never executed.
        return { kind: 'unknown', reason: 'missing_upstream_receipt_id' };
      }
      return { kind: 'unknown', reason: `unexpected_smtp_${finalReply.code}` };
    } catch {
      session.destroy();
      return {
        kind: dataStarted ? 'unknown' : 'failed',
        reason: dataStarted ? 'transport_lost_during_data' : 'transport_failed_before_data',
      };
    }
  })();

  return { outcome, ended: endedDeferred.promise };
}
