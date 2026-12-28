import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import nodemailer from 'nodemailer';
import type { EmailWriteTlsMode } from '@along/contracts';
import { EmailProviderError } from '../provider.js';
import {
  productionSmtpTransport,
  resolveAndValidateSmtpHost,
  type ResolvedSmtpDestination,
  type SmtpTransport,
} from '../transport.js';

const CMD_TIMEOUT_MS = 12_000;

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
 * Never includes Bcc headers.
 */
export function buildFrozenRfc5322Message(msg: FrozenSmtpMessage, clientMessageId: string): Buffer {
  const sender = assertSafeAddress(msg.sender, '发件人');
  const envelope = msg.envelopeRecipients.map((addr) => assertSafeAddress(addr, '收件人'));
  if (!envelope.length) {
    throw new EmailProviderError('invalid_config', '至少需要一个实际信封收件人。');
  }
  const to = msg.to.map((addr) => assertSafeAddress(addr, 'To'));
  const cc = msg.cc.map((addr) => assertSafeAddress(addr, 'Cc'));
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

export function extractUpstreamSmtpReceiptId(
  reply: SmtpReply,
  clientMessageId: string,
): string | null {
  if (reply.code !== 250) return null;
  const joined = reply.lines.join(' ');
  const patterns: RegExp[] = [
    /\bqueued\s+as\s+([A-Za-z0-9][A-Za-z0-9._:@/-]{4,127})(?=$|[\s;,])/i,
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

function createNodemailerTransport(
  dest: ResolvedSmtpDestination,
  target: SmtpConnectionTarget,
  transport: SmtpTransport,
) {
  const servername = isIP(dest.hostname) === 0 ? dest.hostname : undefined;
  return nodemailer.createTransport({
    host: dest.address,
    port: target.smtpPort,
    secure: target.tlsMode === 'smtps',
    requireTLS: target.tlsMode === 'starttls',
    auth: {
      user: target.senderAddress.trim(),
      pass: target.password,
    },
    tls: {
      servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(transport.tlsCa
        ? { ca: Array.isArray(transport.tlsCa) ? [...transport.tlsCa] : [transport.tlsCa] }
        : {}),
    },
    connectionTimeout: CMD_TIMEOUT_MS,
    greetingTimeout: CMD_TIMEOUT_MS,
    socketTimeout: CMD_TIMEOUT_MS,
    // Never retry internally; each call is a single attempt.
    pool: false,
  });
}

function classifySmtpError(error: unknown): EmailProviderError {
  if (error instanceof EmailProviderError) return error;
  const err = error as { code?: string; responseCode?: number; command?: string; message?: string };
  if (err?.code === 'EAUTH' || err?.responseCode === 535 || err?.responseCode === 534) {
    return new EmailProviderError('authentication', 'SMTP 账号或授权码认证失败。');
  }
  if (err?.code === 'ETIMEDOUT' || (err?.code === 'ESOCKET' && err?.message?.includes('timeout'))) {
    return new EmailProviderError('timeout', 'SMTP 连接或响应超时。');
  }
  if (
    err?.code === 'ECONNECTION' ||
    err?.code === 'ECONNREFUSED' ||
    err?.code === 'ENOTFOUND' ||
    err?.code === 'EHOSTUNREACH'
  ) {
    return new EmailProviderError('connection', '无法连接到 SMTP 服务器。');
  }
  if (
    err?.message?.toLowerCase().includes('tls') ||
    err?.message?.toLowerCase().includes('ssl') ||
    err?.message?.toLowerCase().includes('certificate') ||
    err?.command === 'STARTTLS'
  ) {
    return new EmailProviderError('tls', 'SMTP STARTTLS / TLS 安全校验失败。');
  }
  return new EmailProviderError('protocol', 'SMTP 协议交互失败。');
}

/** Verify SMTP connectivity, TLS, and authentication via nodemailer (no mail sent). */
export async function probeSmtpConnection(
  target: SmtpConnectionTarget,
  options: { transport?: SmtpTransport; signal?: AbortSignal } = {},
): Promise<void> {
  const transport = options.transport ?? productionSmtpTransport;
  const sender = assertSafeAddress(target.senderAddress, '发件人邮箱');
  assertNoCtl(target.password, '授权码');
  const dest = await resolveAndValidateSmtpHost(
    target.smtpHost,
    target.smtpPort,
    transport,
    options.signal,
  );
  const mailer = createNodemailerTransport(dest, { ...target, senderAddress: sender }, transport);
  const onAbort = () => mailer.close();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await mailer.verify();
  } catch (error) {
    if (options.signal?.aborted) {
      throw new EmailProviderError('timeout', 'SMTP 连接已超时或被取消。');
    }
    throw classifySmtpError(error);
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    mailer.close();
  }
}

/**
 * Single-attempt SMTP delivery using a pre-resolved, SSRF-validated destination via nodemailer.
 * Classifies bare 250 without a verifiable upstream queue ID as `unknown`.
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

  const outcome = (async (): Promise<SmtpSendOutcome> => {
    let rfc5322: Buffer;
    let sender: string;
    let recipients: string[];
    try {
      rfc5322 = buildFrozenRfc5322Message(message, clientMessageId);
      sender = assertSafeAddress(message.sender, '发件人');
      recipients = message.envelopeRecipients.map((addr) => assertSafeAddress(addr, '收件人'));
    } catch (error) {
      endedDeferred.resolve({ proof: 'never_started' });
      return {
        kind: 'failed',
        reason: error instanceof EmailProviderError ? error.code : 'invalid_config',
      };
    }

    const mailer = createNodemailerTransport(dest, target, transport);
    const onAbort = () => mailer.close();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // Strip trailing `.\r\n` because nodemailer adds the SMTP DATA terminator itself.
      const rawWithoutDot = rfc5322.subarray(0, rfc5322.length - 3);
      const info = await mailer.sendMail({
        envelope: { from: sender, to: recipients },
        raw: rawWithoutDot,
      });
      if (Array.isArray(info.rejected) && info.rejected.length > 0) {
        return { kind: 'failed', reason: 'recipient_rejected' };
      }
      const responseText = typeof info.response === 'string' ? info.response : '';
      const codeMatch = /^(\d{3})/.exec(responseText.trim());
      const replyCode = codeMatch ? Number(codeMatch[1]) : 250;
      if (replyCode === 250) {
        const upstreamReceiptId = extractUpstreamSmtpReceiptId(
          { code: 250, lines: [responseText.replace(/^250[\s-]*/, '')] },
          clientMessageId,
        );
        if (upstreamReceiptId) {
          return {
            kind: 'executed',
            upstreamReceiptId,
            replyCode,
            clientMessageId,
            envelopeCount: recipients.length,
          };
        }
        return { kind: 'unknown', reason: 'missing_upstream_receipt_id' };
      }
      if (replyCode >= 400 && replyCode < 600) {
        return { kind: 'failed', reason: `smtp_${replyCode}` };
      }
      return { kind: 'unknown', reason: `unexpected_smtp_${replyCode}` };
    } catch (error) {
      const err = error as {
        code?: string;
        responseCode?: number;
        command?: string;
        rejected?: unknown[];
      };
      if (err?.code === 'EENVELOPE' || err?.command === 'RCPT TO') {
        return { kind: 'failed', reason: 'recipient_rejected' };
      }
      if (err?.command === 'MAIL FROM') {
        return { kind: 'failed', reason: 'mail_from_rejected' };
      }
      if (err?.responseCode && err.responseCode >= 400 && err.responseCode < 600) {
        return { kind: 'failed', reason: `smtp_${err.responseCode}` };
      }
      if (err?.command === 'DATA') {
        return { kind: 'unknown', reason: 'transport_lost_during_data' };
      }
      if (err?.code === 'EAUTH') {
        return { kind: 'failed', reason: 'authentication' };
      }
      return { kind: 'failed', reason: 'transport_failed_before_data' };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      mailer.close();
      endedDeferred.resolve({ proof: 'socket_closed' });
    }
  })();

  return { outcome, ended: endedDeferred.promise };
}
