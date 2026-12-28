import { lookup } from 'node:dns/promises';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { isPublicAddress } from '../../platform/public-address.js';
import { EmailProviderError } from './provider.js';

export interface ResolvedEmailDestination {
  address: string;
  family: number;
  hostname: string;
}

export type ResolvedDestination = ResolvedEmailDestination;
export type ResolvedSmtpDestination = ResolvedEmailDestination;

export interface EmailSocketTransport {
  resolve(hostname: string): Promise<{ address: string; family: number }[]>;
  /** Code-injected test seam only; production transport never permits loopback/private addresses. */
  readonly allowTestLoopback?: boolean;
  connectTls(options: {
    address: string;
    port: number;
    family: number;
    servername: string | undefined;
  }): TLSSocket;
  connectTcp(options: { address: string; port: number; family: number }): Socket;
  upgradeTls(options: { socket: Socket; servername: string | undefined }): TLSSocket;
}

export type ImapTransport = EmailSocketTransport;
export type SmtpTransport = EmailSocketTransport;

export const productionEmailTransport: EmailSocketTransport = {
  resolve: (hostname) => lookup(hostname, { all: true, verbatim: true }),
  connectTls: ({ address, port, family, servername }) =>
    tlsConnect({
      host: address,
      port,
      family,
      servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    }),
  connectTcp: ({ address, port, family }) => netConnect({ host: address, port, family }),
  upgradeTls: ({ socket, servername }) =>
    tlsConnect({
      socket,
      servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    }),
};

export const productionImapTransport: ImapTransport = productionEmailTransport;
export const productionSmtpTransport: SmtpTransport = productionEmailTransport;

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function normalizeEmailHost(rawHost: string, protocol: 'IMAP' | 'SMTP'): string {
  const trimmed = rawHost.trim().replace(/^\[|\]$/g, '');
  if (!trimmed || /[\s/\\@?#\0]/.test(trimmed)) {
    throw new EmailProviderError('invalid_config', `无效的 ${protocol} 主机地址。`);
  }
  if (isIP(trimmed) !== 0) return trimmed;
  if (trimmed.includes(':') || !HOSTNAME_RE.test(trimmed)) {
    throw new EmailProviderError('invalid_config', `无效的 ${protocol} 主机名。`);
  }
  return trimmed.toLowerCase();
}

// Allow operator-approved hostnames on local TUN/Fake-IP resolvers (198.18.0.0/15),
// mirroring MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS: raw IPs never match, TLS still
// authenticates the original hostname, and loopback/RFC1918/link-local/metadata stay blocked.
function isApprovedFakeDnsHost(hostname: string, address: string): boolean {
  if (isIP(hostname) !== 0 || isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  if (a !== 198 || (b !== 18 && b !== 19)) return false;
  return (process.env.EMAIL_CONNECTOR_ALLOWED_FAKE_DNS_HOSTS ?? '')
    .split(',')
    .some((entry) => entry.trim().toLowerCase() === hostname);
}

/**
 * Resolves all DNS answers, rejects if ANY answer is non-public (preventing DNS rebinding
 * and SSRF), and returns a single pinned IP alongside the original hostname for TLS SNI.
 */
async function resolveAndValidateEmailHost(
  rawHost: string,
  port: number,
  transport: EmailSocketTransport,
  protocol: 'IMAP' | 'SMTP',
  signal?: AbortSignal,
): Promise<ResolvedEmailDestination> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new EmailProviderError('invalid_config', `无效的 ${protocol} 端口。`);
  }
  const hostname = normalizeEmailHost(rawHost, protocol);
  const label = protocol === 'IMAP' ? '邮箱' : 'SMTP';
  if (signal?.aborted) {
    throw new EmailProviderError('timeout', `${label}连接已超时或被取消。`);
  }
  const ipFamily = isIP(hostname);
  let records: { address: string; family: number }[];
  try {
    if (ipFamily !== 0) {
      records = [{ address: hostname, family: ipFamily }];
    } else {
      const abort = Promise.withResolvers<never>();
      const onAbort = () => abort.reject(new EmailProviderError('timeout', '域名解析超时。'));
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        records = await Promise.race([transport.resolve(hostname), abort.promise]);
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }
  } catch (error) {
    if (error instanceof EmailProviderError) throw error;
    throw new EmailProviderError('connection', `无法解析 ${protocol} 主机地址。`);
  }

  const isAllowed = (address: string) =>
    isPublicAddress(address) ||
    isApprovedFakeDnsHost(hostname, address) ||
    (transport.allowTestLoopback === true && (address === '127.0.0.1' || address === '::1'));

  if (!records.length || records.some((record) => !isAllowed(record.address))) {
    throw new EmailProviderError(
      'blocked_address',
      `${label}主机地址未通过公网安全校验，已拒绝连接。`,
    );
  }
  const first = records[0]!;
  return { address: first.address, family: first.family, hostname };
}

export function normalizeImapHost(rawHost: string): string {
  return normalizeEmailHost(rawHost, 'IMAP');
}

export function normalizeSmtpHost(rawHost: string): string {
  return normalizeEmailHost(rawHost, 'SMTP');
}

export function resolveAndValidateImapHost(
  rawHost: string,
  port: number,
  transport: ImapTransport,
  signal?: AbortSignal,
): Promise<ResolvedDestination> {
  return resolveAndValidateEmailHost(rawHost, port, transport, 'IMAP', signal);
}

export function resolveAndValidateSmtpHost(
  rawHost: string,
  port: number,
  transport: SmtpTransport,
  signal?: AbortSignal,
): Promise<ResolvedSmtpDestination> {
  return resolveAndValidateEmailHost(rawHost, port, transport, 'SMTP', signal);
}
