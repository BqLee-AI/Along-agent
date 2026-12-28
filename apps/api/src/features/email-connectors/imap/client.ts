import { isIP, type Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { normalizeEmailAddressIdentity } from '../crypto.js';
import {
  EmailProviderError,
  type EmailConnectionTarget,
  type EmailFolderInfo,
  type EmailFolderReadResult,
  type EmailMessageSummary,
  type EmailOperationOptions,
  type EmailReadProvider,
} from '../provider.js';
import {
  decodeImapUtf7,
  decodeMimeHeader,
  extractPlainTextBody,
  parseHeaderBlock,
  parseHeaderValues,
  parseImapInternalDate,
  parseMessageIdHeader,
  parseMessageIdListHeader,
} from './decode.js';
import {
  productionImapTransport,
  resolveAndValidateImapHost,
  type ImapTransport,
} from '../transport.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 12_000;
const MAX_LINE_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB single-socket buffer cap
const MAX_COMMAND_BYTES = 2 * 1024 * 1024; // 2 MiB cumulative per-command response cap
const MAX_COMMAND_FRAMES = 2_000; // Cumulative untagged frame cap per command
const MAX_LIST_FOLDERS = 500; // Max mailboxes accepted from LIST
const MAX_SEARCH_UIDS = 5_000; // Max candidate UIDs evaluated per folder search
const METADATA_FETCH_CHUNK = 200;
const MAX_TEXT_FETCH_BYTES = 16_384; // 16 KiB partial BODY.PEEK[TEXT] ceiling
const MAX_LOOKBACK_DAYS = 30;
const MAX_MESSAGES_CAP = 20;

const ALLOWED_TOP_COMMANDS = new Set([
  'CAPABILITY',
  'STARTTLS',
  'ID',
  'LOGIN',
  'LIST',
  'EXAMINE',
  'UID',
  'LOGOUT',
]);

/**
 * Protocol-level hard read-only gate. Every outgoing IMAP command must pass this
 * allowlist before hitting the socket so no write/flag/delete command can ever be emitted.
 */
export function assertReadOnlyImapCommand(command: string): void {
  const trimmed = command.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new EmailProviderError('write_forbidden', '拒绝发送非法或包含控制字符的 IMAP 命令。');
  }
  const match = /^([A-Za-z]+)(?:\s+(.*))?$/.exec(trimmed);
  if (!match) {
    throw new EmailProviderError('write_forbidden', '拒绝发送未知的 IMAP 命令。');
  }
  const verb = match[1]!.toUpperCase();
  const rest = (match[2] ?? '').trim();
  if (!ALLOWED_TOP_COMMANDS.has(verb)) {
    throw new EmailProviderError('write_forbidden', `只读邮箱连接器禁止执行 ${verb} 命令。`);
  }
  if (verb === 'UID') {
    const subMatch = /^([A-Za-z]+)(?:\s+(.*))?$/.exec(rest);
    const sub = subMatch?.[1]?.toUpperCase() ?? '';
    const subRest = subMatch?.[2] ?? '';
    if (sub === 'SEARCH') return;
    if (sub === 'FETCH') {
      // Strictly forbid BODY[...] without .PEEK and forbid RFC822* which implicitly set \Seen.
      if (/\bBODY\s*\[/i.test(subRest) || /\bRFC822(?:\.(?:TEXT|HEADER))?\b/i.test(subRest)) {
        throw new EmailProviderError(
          'write_forbidden',
          '只读邮箱连接器必须使用 BODY.PEEK 拉取邮件，禁止修改邮件阅读标记。',
        );
      }
      return;
    }
    throw new EmailProviderError('write_forbidden', `只读邮箱连接器禁止执行 UID ${sub} 命令。`);
  }
}

function quoteImapString(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new EmailProviderError('invalid_config', '输入包含非法换行或控制字符。');
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const IMAP_MONTHS = [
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

function formatImapDate(date: Date): string {
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = IMAP_MONTHS[date.getUTCMonth()]!;
  const year = date.getUTCFullYear();
  return `${day}-${month}-${year}`;
}

interface ImapFrame {
  line: string;
  literals: Buffer[];
  byteLength: number;
}

interface ParsedImapResponse {
  tag: string;
  status: 'OK' | 'NO' | 'BAD';
  text: string;
  untagged: ImapFrame[];
}

function isTlsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code ?? '';
  const msg = error.message.toLowerCase();
  return (
    code.startsWith('ERR_TLS') ||
    code.includes('CERT') ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'HOSTNAME_MISMATCH' ||
    msg.includes('certificate') ||
    msg.includes('tls') ||
    msg.includes('ssl') ||
    msg.includes('altnames')
  );
}

/**
 * Binary-safe IMAP line & literal frame reader over a single TCP/TLS socket.
 * Properly handles `{N}\r\n<exact N bytes>` literals across arbitrary TCP chunks,
 * enforces fixed per-command deadlines and cumulative byte/frame limits, and
 * rejects buffered plaintext smuggling across STARTTLS upgrades.
 */
class ImapSession {
  private socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private pendingFrames: ImapFrame[] = [];
  private currentLineParts: string[] = [];
  private currentLiterals: Buffer[] = [];
  private currentByteLength = 0;
  private awaitingLiteralBytes = 0;
  private waiter: {
    resolve: (frame: ImapFrame) => void;
    reject: (err: Error) => void;
  } | null = null;
  private closedError: Error | null = null;
  private tagCounter = 0;

  constructor(
    socket: Socket,
    private readonly commandTimeoutMs: number,
    private readonly maxCommandBytes: number,
    private readonly maxCommandFrames: number,
    private readonly signal?: AbortSignal,
  ) {
    this.socket = socket;
    this.attachSocketListeners(socket);
  }

  private readonly onData = (chunk: Buffer) => {
    if (this.buffer.length + chunk.length > MAX_LINE_BUFFER_BYTES) {
      this.fail(new EmailProviderError('protocol', 'IMAP 响应体超过安全上限。'));
      this.socket.destroy();
      return;
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    this.drainBuffer();
  };

  private readonly onError = (error: Error) => {
    this.fail(
      isTlsError(error)
        ? new EmailProviderError('tls', 'IMAP TLS 证书或加密握手校验失败。')
        : new EmailProviderError('connection', 'IMAP 连接异常中断。'),
    );
  };

  private readonly onClose = () => {
    this.fail(new EmailProviderError('connection', 'IMAP 服务器提前关闭了连接。'));
  };

  private attachSocketListeners(socket: Socket) {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private detachSocketListeners(socket: Socket) {
    socket.off('data', this.onData);
    socket.off('error', this.onError);
    socket.off('close', this.onClose);
  }

  /**
   * Reject any pipelined/smuggled plaintext bytes before upgrading to TLS
   * (CVE-2021-33503 STARTTLS response injection defense).
   */
  assertCleanForStarttls() {
    if (
      this.buffer.length > 0 ||
      this.pendingFrames.length > 0 ||
      this.currentLineParts.length > 0 ||
      this.currentLiterals.length > 0 ||
      this.awaitingLiteralBytes > 0
    ) {
      this.destroy();
      throw new EmailProviderError(
        'tls',
        'STARTTLS 握手前检测到异常明文残余数据，已拒绝继续连接。',
      );
    }
  }

  /** Detach the plaintext socket before TLS negotiation and wipe all parser state. */
  detachForTlsUpgrade() {
    this.assertCleanForStarttls();
    this.detachSocketListeners(this.socket);
    this.buffer = Buffer.alloc(0);
    this.pendingFrames = [];
    this.pendingFrameBytes = 0;
    this.currentLineParts = [];
    this.currentLiterals = [];
    this.currentByteLength = 0;
    this.awaitingLiteralBytes = 0;
    this.waiter = null;
    this.closedError = null;
  }

  attachUpgradedTlsSocket(upgraded: TLSSocket) {
    this.socket = upgraded;
    this.buffer = Buffer.alloc(0);
    this.pendingFrames = [];
    this.pendingFrameBytes = 0;
    this.currentLineParts = [];
    this.currentLiterals = [];
    this.currentByteLength = 0;
    this.awaitingLiteralBytes = 0;
    this.waiter = null;
    this.closedError = null;
    this.attachSocketListeners(upgraded);
  }

  private fail(error: Error) {
    if (this.closedError) return;
    this.closedError = error;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(error);
    }
  }

  private pendingFrameBytes = 0;

  private pushFrame(frame: ImapFrame) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(frame);
    } else {
      if (
        this.pendingFrames.length >= this.maxCommandFrames ||
        this.pendingFrameBytes + frame.byteLength > this.maxCommandBytes
      ) {
        this.fail(new EmailProviderError('protocol', 'IMAP 未处理响应帧数或字节数超过安全上限。'));
        this.socket.destroy();
        return;
      }
      this.pendingFrameBytes += frame.byteLength;
      this.pendingFrames.push(frame);
    }
  }

  private drainBuffer() {
    while (true) {
      if (this.awaitingLiteralBytes > 0) {
        if (this.buffer.length < this.awaitingLiteralBytes) return;
        const literal = Buffer.from(this.buffer.subarray(0, this.awaitingLiteralBytes));
        this.buffer = this.buffer.subarray(this.awaitingLiteralBytes);
        this.awaitingLiteralBytes = 0;
        this.currentByteLength += literal.length;
        if (this.currentByteLength > this.maxCommandBytes) {
          this.fail(new EmailProviderError('protocol', 'IMAP 单条命令累计响应字节超过安全上限。'));
          this.socket.destroy();
          return;
        }
        this.currentLiterals.push(literal);
        this.currentLineParts.push(`{LITERAL_${this.currentLiterals.length - 1}}`);
        continue;
      }

      const crlf = this.buffer.indexOf('\r\n');
      if (crlf === -1) return;
      const lineStr = this.buffer.subarray(0, crlf).toString('latin1');
      this.buffer = this.buffer.subarray(crlf + 2);
      this.currentByteLength += crlf + 2;
      if (this.currentByteLength > this.maxCommandBytes) {
        this.fail(new EmailProviderError('protocol', 'IMAP 单条命令累计响应字节超过安全上限。'));
        this.socket.destroy();
        return;
      }

      const litMatch = /\{(\d+)\}$/.exec(lineStr);
      if (litMatch) {
        const size = Number(litMatch[1]);
        if (
          !Number.isSafeInteger(size) ||
          size > MAX_LINE_BUFFER_BYTES ||
          this.currentByteLength + size > this.maxCommandBytes
        ) {
          this.fail(new EmailProviderError('protocol', 'IMAP 响应字面量大小超过安全上限。'));
          this.socket.destroy();
          return;
        }
        this.currentLineParts.push(lineStr.slice(0, litMatch.index));
        // RFC 3501 permits zero-length literals (`{0}\r\n`); record an empty Buffer immediately
        // instead of dropping the literal token on the next loop iteration.
        if (size === 0) {
          this.currentLiterals.push(Buffer.alloc(0));
          this.currentLineParts.push(`{LITERAL_${this.currentLiterals.length - 1}}`);
          continue;
        }
        this.awaitingLiteralBytes = size;
        continue;
      }

      this.currentLineParts.push(lineStr);
      const frame: ImapFrame = {
        line: this.currentLineParts.join(''),
        literals: this.currentLiterals,
        byteLength: this.currentByteLength,
      };
      this.currentLineParts = [];
      this.currentLiterals = [];
      this.currentByteLength = 0;
      this.pushFrame(frame);
    }
  }

  async readFrameUntil(deadlineAt: number): Promise<ImapFrame> {
    if (this.pendingFrames.length > 0) {
      const next = this.pendingFrames.shift()!;
      this.pendingFrameBytes = Math.max(0, this.pendingFrameBytes - next.byteLength);
      return next;
    }
    if (this.closedError) throw this.closedError;
    if (this.signal?.aborted) {
      throw new EmailProviderError('timeout', '邮箱操作已超时或被取消。');
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      this.socket.destroy();
      throw new EmailProviderError('timeout', '等待 IMAP 服务器响应超时。');
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          this.socket.destroy();
          reject(new EmailProviderError('timeout', '等待 IMAP 服务器响应超时。'));
        }
      }, remainingMs);
      const onAbort = () => {
        clearTimeout(timer);
        if (this.waiter) {
          this.waiter = null;
          this.socket.destroy();
          reject(new EmailProviderError('timeout', '邮箱操作已超时或被取消。'));
        }
      };
      this.signal?.addEventListener('abort', onAbort, { once: true });
      this.waiter = {
        resolve: (frame) => {
          clearTimeout(timer);
          this.signal?.removeEventListener('abort', onAbort);
          resolve(frame);
        },
        reject: (err) => {
          clearTimeout(timer);
          this.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
    });
  }

  async readGreeting(): Promise<string> {
    const frame = await this.readFrameUntil(Date.now() + this.commandTimeoutMs);
    if (!frame.line.startsWith('* OK') && !frame.line.startsWith('* PREAUTH')) {
      throw new EmailProviderError('protocol', 'IMAP 服务器未返回预期的欢迎响应。');
    }
    return frame.line;
  }

  async command(
    rawCommand: string,
    timeoutMs = this.commandTimeoutMs,
  ): Promise<ParsedImapResponse> {
    assertReadOnlyImapCommand(rawCommand);
    if (this.closedError) throw this.closedError;
    if (this.signal?.aborted) {
      throw new EmailProviderError('timeout', '邮箱操作已超时或被取消。');
    }
    const deadlineAt = Date.now() + timeoutMs;
    const tag = `A${String(++this.tagCounter).padStart(4, '0')}`;
    this.socket.write(`${tag} ${rawCommand}\r\n`);
    const untagged: ImapFrame[] = [];
    let cumulativeBytes = 0;

    while (true) {
      const frame = await this.readFrameUntil(deadlineAt);
      cumulativeBytes += frame.byteLength;
      if (cumulativeBytes > this.maxCommandBytes) {
        this.destroy();
        throw new EmailProviderError('protocol', 'IMAP 单条命令累计响应字节超过安全上限。');
      }
      if (frame.line.startsWith(`${tag} `)) {
        const rest = frame.line.slice(tag.length + 1);
        const statusMatch = /^(OK|NO|BAD)(?:\s+(.*))?$/i.exec(rest);
        if (!statusMatch) {
          throw new EmailProviderError('protocol', 'IMAP 服务器返回了无法解析的命令状态。');
        }
        return {
          tag,
          status: statusMatch[1]!.toUpperCase() as 'OK' | 'NO' | 'BAD',
          text: statusMatch[2] ?? '',
          untagged,
        };
      }
      if (untagged.length >= this.maxCommandFrames) {
        this.destroy();
        throw new EmailProviderError('protocol', 'IMAP 单条命令返回响应帧数超过安全上限。');
      }
      untagged.push(frame);
    }
  }

  destroy() {
    this.detachSocketListeners(this.socket);
    this.socket.destroy();
  }
}

function parseCapabilities(frames: readonly ImapFrame[]): Set<string> {
  const tokens = new Set<string>();
  for (const frame of frames) {
    const match = /^\* CAPABILITY\s+(.+)$/i.exec(frame.line);
    if (!match) continue;
    for (const token of match[1]!.trim().split(/\s+/)) {
      if (token) tokens.add(token.toUpperCase());
    }
  }
  return tokens;
}

function parseListFrame(frame: ImapFrame): EmailFolderInfo | null {
  const match = /^\* LIST \(([^)]*)\) (NIL|"(?:[^"\\]|\\.)*") (.+)$/i.exec(frame.line);
  if (!match) return null;
  const rawFlags = match[1]!.trim();
  const flags = rawFlags ? rawFlags.split(/\s+/).map((f) => f.toLowerCase()) : [];
  const delimToken = match[2]!;
  const delimiter =
    delimToken.toUpperCase() === 'NIL' ? null : delimToken.slice(1, -1).replace(/\\(["\\])/g, '$1');
  const rawNameToken = match[3]!.trim();
  let rawName: string;
  const litMatch = /^\{LITERAL_(\d+)\}$/.exec(rawNameToken);
  if (litMatch) {
    rawName = (frame.literals[Number(litMatch[1])] ?? Buffer.alloc(0)).toString('utf8');
  } else if (rawNameToken.startsWith('"') && rawNameToken.endsWith('"')) {
    rawName = rawNameToken.slice(1, -1).replace(/\\(["\\])/g, '$1');
  } else {
    rawName = rawNameToken;
  }
  if (!rawName) return null;
  return {
    name: rawName,
    displayName: decodeImapUtf7(rawName),
    delimiter,
    selectable: !flags.includes('\\noselect'),
  };
}

/**
 * Extract an IMAP `nstring` (`{LITERAL_N}` | `"quoted-string"` | `NIL`) following
 * a matched section prefix inside a FETCH response line.
 */
function extractImapNstringAfter(
  frame: ImapFrame,
  prefixPattern: RegExp,
): { present: true; bytes: Buffer } | { present: false } {
  const match = prefixPattern.exec(frame.line);
  if (!match) return { present: false };
  let cursor = match.index + match[0].length;
  while (cursor < frame.line.length && frame.line[cursor] === ' ') cursor++;
  const rest = frame.line.slice(cursor);

  const lit = /^\{LITERAL_(\d+)\}/.exec(rest);
  if (lit) {
    const idx = Number(lit[1]);
    return { present: true, bytes: frame.literals[idx] ?? Buffer.alloc(0) };
  }
  if (/^NIL(?:\s|\)|$)/i.test(rest)) {
    return { present: true, bytes: Buffer.alloc(0) };
  }
  if (rest[0] === '"') {
    let i = 1;
    let out = '';
    while (i < rest.length) {
      const ch = rest[i]!;
      if (ch === '\\' && i + 1 < rest.length) {
        out += rest[i + 1]!;
        i += 2;
      } else if (ch === '"') {
        return { present: true, bytes: Buffer.from(out, 'latin1') };
      } else {
        out += ch;
        i += 1;
      }
    }
  }
  return { present: false };
}

interface MergedFetchRecord {
  uid: number;
  flags?: string[];
  internalDate?: string;
  headerBytes?: Buffer;
  bodyBytes?: Buffer;
}

function mergeFetchFrames(
  frames: readonly ImapFrame[],
  requestedUids: ReadonlySet<number>,
): Map<number, MergedFetchRecord> {
  const merged = new Map<number, MergedFetchRecord>();
  for (const frame of frames) {
    if (!/^\* \d+ FETCH \(/i.test(frame.line)) continue;
    const uidMatch = /\bUID\s+(\d+)/i.exec(frame.line);
    if (!uidMatch) continue;
    const uid = Number(uidMatch[1]);
    // Ignore unsolicited server FETCH notifications for other UIDs.
    if (!requestedUids.has(uid)) continue;

    let record = merged.get(uid);
    if (!record) {
      record = { uid };
      merged.set(uid, record);
    }

    const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(frame.line);
    if (flagsMatch) {
      record.flags = flagsMatch[1]!.trim() ? flagsMatch[1]!.trim().split(/\s+/) : [];
    }

    const internalDateMatch = /\bINTERNALDATE\s+"([^"]*)"/i.exec(frame.line);
    if (internalDateMatch) {
      record.internalDate = internalDateMatch[1]!;
    }

    const headerVal = extractImapNstringAfter(frame, /BODY\[HEADER\.FIELDS\s+\([^)]*\)\]\s+/i);
    if (headerVal.present) {
      record.headerBytes = headerVal.bytes;
    }

    const bodyVal = extractImapNstringAfter(frame, /BODY\[TEXT\](?:<\d+>)?\s+/i);
    if (bodyVal.present) {
      record.bodyBytes = bodyVal.bytes;
    }
  }
  return merged;
}

async function buildMessageSummary(
  folder: string,
  record: MergedFetchRecord,
): Promise<EmailMessageSummary> {
  const rawHeader = (record.headerBytes ?? Buffer.alloc(0)).toString('latin1');
  const rawBodyBuf = record.bodyBytes ?? Buffer.alloc(0);

  const headers = parseHeaderBlock(rawHeader);
  const headerValues = parseHeaderValues(rawHeader);
  const from = decodeMimeHeader(headers.get('from') ?? '(未知发件人)');
  const subject = decodeMimeHeader(headers.get('subject') ?? '(无主题)');
  const parsedMessageId = parseMessageIdHeader(headerValues.get('message-id'));
  const parsedInReplyTo = parseMessageIdListHeader(headerValues.get('in-reply-to'));
  const parsedReferences = parseMessageIdListHeader(headerValues.get('references'));
  const messageId = parsedMessageId.messageId;
  const headerStatus =
    parsedMessageId.status === 'ambiguous' ||
    parsedInReplyTo.ambiguous ||
    parsedReferences.ambiguous
      ? 'ambiguous'
      : parsedMessageId.status;
  const rawDate = headers.get('date');
  let dateIso: string | null = null;
  if (rawDate) {
    const parsed = Date.parse(rawDate);
    if (!Number.isNaN(parsed)) dateIso = new Date(parsed).toISOString();
  }
  if (!dateIso && record.internalDate) {
    const parsedInternal = parseImapInternalDate(record.internalDate);
    if (parsedInternal) dateIso = parsedInternal.toISOString();
  }

  // Pass raw Buffer directly so 8bit GBK/GB18030/ISO-8859-1 bodies decode cleanly.
  const { text, truncated } = await extractPlainTextBody(
    rawBodyBuf,
    headers.get('content-type'),
    headers.get('content-transfer-encoding'),
  );

  return {
    folder,
    uid: record.uid,
    messageId,
    inReplyTo: parsedInReplyTo.ids,
    references: parsedReferences.ids,
    headerStatus,
    from,
    subject,
    date: dateIso,
    internalDate: record.internalDate ?? null,
    flags: record.flags ?? [],
    textExcerpt: text,
    truncated: truncated || rawBodyBuf.length >= MAX_TEXT_FETCH_BYTES,
  };
}

async function waitForConnect(
  socket: Socket,
  event: 'connect' | 'secureConnect',
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    socket.destroy();
    throw new EmailProviderError('timeout', '邮箱连接已超时或被取消。');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new EmailProviderError('timeout', '连接 IMAP 服务器超时。'));
    }, timeoutMs);
    const onAbort = () => {
      cleanup();
      socket.destroy();
      reject(new EmailProviderError('timeout', '邮箱连接已超时或被取消。'));
    };
    const onOk = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      socket.destroy();
      reject(
        isTlsError(err)
          ? new EmailProviderError('tls', 'IMAP TLS 证书或加密握手校验失败。')
          : new EmailProviderError('connection', '无法连接到 IMAP 服务器。'),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.off(event, onOk);
      socket.off('error', onError);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once(event, onOk);
    socket.once('error', onError);
  });
}

function parseUidValidity(frames: readonly ImapFrame[]): number | null {
  for (const frame of frames) {
    const m = /\[UIDVALIDITY\s+(\d+)\]/i.exec(frame.line);
    if (m) return Number(m[1]);
  }
  return null;
}

export function createImapReadProvider(
  options: {
    transport?: ImapTransport;
    commandTimeoutMs?: number;
    maxCommandBytes?: number;
    maxCommandFrames?: number;
  } = {},
): EmailReadProvider {
  const transport = options.transport ?? productionImapTransport;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const maxCommandBytes = options.maxCommandBytes ?? MAX_COMMAND_BYTES;
  const maxCommandFrames = options.maxCommandFrames ?? MAX_COMMAND_FRAMES;

  async function withAuthenticatedSession<T>(
    target: EmailConnectionTarget,
    opOptions: EmailOperationOptions | undefined,
    run: (session: ImapSession) => Promise<T>,
  ): Promise<T> {
    const signal = opOptions?.signal;
    const assertPermitted = opOptions?.assertPermitted;
    const loginIdentity = normalizeEmailAddressIdentity(target.emailAddress);
    if (!loginIdentity || !target.password) {
      throw new EmailProviderError('invalid_config', '邮箱地址与授权码不能为空。');
    }

    await assertPermitted?.();
    const destination = await resolveAndValidateImapHost(
      target.imapHost,
      target.imapPort,
      transport,
      signal,
    );
    // Re-check pause/revocation AFTER DNS resolution and BEFORE opening any TCP/TLS socket.
    await assertPermitted?.();

    const servername = isIP(destination.hostname) === 0 ? destination.hostname : undefined;
    let session: ImapSession | undefined;
    try {
      if (target.tlsMode === 'imaps') {
        const tlsSocket = transport.connectTls({
          address: destination.address,
          port: target.imapPort,
          family: destination.family,
          servername,
        });
        await waitForConnect(tlsSocket, 'secureConnect', commandTimeoutMs, signal);
        if (!tlsSocket.authorized) {
          tlsSocket.destroy();
          throw new EmailProviderError('tls', 'IMAP TLS 证书校验未通过。');
        }
        session = new ImapSession(
          tlsSocket,
          commandTimeoutMs,
          maxCommandBytes,
          maxCommandFrames,
          signal,
        );
        await session.readGreeting();
      } else {
        const tcpSocket = transport.connectTcp({
          address: destination.address,
          port: target.imapPort,
          family: destination.family,
        });
        await waitForConnect(tcpSocket, 'connect', commandTimeoutMs, signal);
        session = new ImapSession(
          tcpSocket,
          commandTimeoutMs,
          maxCommandBytes,
          maxCommandFrames,
          signal,
        );
        await session.readGreeting();

        // Mandatory STARTTLS upgrade: never send credentials in plaintext.
        const cap = await session.command('CAPABILITY');
        const preTlsCaps = parseCapabilities(cap.untagged);
        if (!preTlsCaps.has('STARTTLS')) {
          throw new EmailProviderError(
            'tls',
            'IMAP 服务器未声明 STARTTLS 能力，已拒绝明文降级连接。',
          );
        }
        const starttls = await session.command('STARTTLS');
        if (starttls.status !== 'OK') {
          throw new EmailProviderError('tls', 'IMAP STARTTLS 升级被拒绝，已拒绝明文传输凭据。');
        }
        // Reject any buffered/pipelined plaintext residue and wipe parser state completely.
        session.detachForTlsUpgrade();
        const upgraded = transport.upgradeTls({ socket: tcpSocket, servername });
        await waitForConnect(upgraded, 'secureConnect', commandTimeoutMs, signal);
        if (!upgraded.authorized) {
          upgraded.destroy();
          throw new EmailProviderError('tls', 'IMAP STARTTLS 证书校验未通过。');
        }
        session.attachUpgradedTlsSocket(upgraded);
      }

      // Always re-query CAPABILITY strictly over the authenticated TLS channel.
      const capAfterTls = await session.command('CAPABILITY');
      const postTlsCaps = parseCapabilities(capAfterTls.untagged);
      if (postTlsCaps.has('LOGINDISABLED')) {
        throw new EmailProviderError(
          'authentication',
          '该 IMAP 服务器已禁用密码/授权码登录（LOGINDISABLED），需要 OAuth2 等其他认证方式，暂不支持当前只读连接器。',
        );
      }

      await assertPermitted?.();
      const login = await session.command(
        `LOGIN ${quoteImapString(loginIdentity)} ${quoteImapString(target.password)}`,
      );
      if (login.status !== 'OK') {
        throw new EmailProviderError(
          'authentication',
          '邮箱登录认证失败，请检查邮箱地址与授权码/应用专用密码。',
        );
      }

      // Send RFC 2971 ID when advertised (required by NetEase 163/126 before EXAMINE/LIST).
      if (postTlsCaps.has('ID')) {
        await session
          .command('ID ("name" "Along" "version" "1.0" "vendor" "Along")')
          .catch(() => undefined);
      }

      return await run(session);
    } finally {
      if (session) {
        try {
          await session.command('LOGOUT', 1500);
        } catch {
          // Best-effort clean logout; socket is always destroyed below.
        }
        session.destroy();
      }
    }
  }

  return {
    kind: 'imap',

    async probeAndListFolders(target, opOptions) {
      return withAuthenticatedSession(target, opOptions, async (session) => {
        await opOptions?.assertPermitted?.();
        const res = await session.command('LIST "" "*"');
        if (res.status !== 'OK') {
          throw new EmailProviderError('protocol', '无法读取邮箱文件夹列表。');
        }
        const seen = new Set<string>();
        const folders: EmailFolderInfo[] = [];
        for (const frame of res.untagged) {
          const parsed = parseListFrame(frame);
          if (!parsed || seen.has(parsed.name)) continue;
          if (folders.length >= MAX_LIST_FOLDERS) {
            throw new EmailProviderError('protocol', '邮箱文件夹数量超过单次读取安全上限。');
          }
          seen.add(parsed.name);
          folders.push(parsed);
        }
        folders.sort((a, b) => {
          if (a.name.toUpperCase() === 'INBOX') return -1;
          if (b.name.toUpperCase() === 'INBOX') return 1;
          return a.displayName.localeCompare(b.displayName, 'zh-CN');
        });
        return { folders };
      });
    },

    async verifyFoldersAccessible(target, folders, opOptions) {
      if (!folders.length) {
        throw new EmailProviderError('invalid_config', '请至少选择一个允许读取的文件夹。');
      }
      return withAuthenticatedSession(target, opOptions, async (session) => {
        const uidValidities: Record<string, number | null> = {};
        for (const folderName of folders) {
          await opOptions?.assertPermitted?.();
          const examine = await session.command(`EXAMINE ${quoteImapString(folderName)}`);
          if (examine.status !== 'OK') {
            throw new EmailProviderError(
              'folder_unavailable',
              '选定的邮箱文件夹不存在或无只读访问权限。',
            );
          }
          const uidValidity = parseUidValidity(examine.untagged);
          const expected = opOptions?.expectedUidValidity?.[folderName];
          if (expected !== undefined && expected !== null) {
            if (uidValidity === null) {
              throw new EmailProviderError(
                'protocol',
                '邮箱服务器未返回文件夹标识（UIDVALIDITY），当前暂不可核验是否仍为同一只读范围。',
              );
            }
            if (uidValidity !== expected) {
              throw new EmailProviderError(
                'folder_unavailable',
                '邮箱文件夹标识（UIDVALIDITY）已变化，无法确认仍为同一只读范围。',
              );
            }
          }
          uidValidities[folderName] = uidValidity;
        }
        return { uidValidities };
      });
    },

    async readFolders(
      target,
      {
        folders,
        lookbackDays,
        maxMessages,
        now = new Date(),
        signal,
        assertPermitted,
        resolveReadBounds,
      },
    ) {
      if (!folders.length) {
        throw new EmailProviderError('invalid_config', '未指定任何允许读取的文件夹。');
      }
      const boundedDays = Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.trunc(lookbackDays)));
      const boundedMax = Math.min(MAX_MESSAGES_CAP, Math.max(0, Math.trunc(maxMessages)));
      const cutoffMs = now.getTime() - boundedDays * 86_400_000;
      // Pad IMAP SINCE by 1 day because RFC 3501 SINCE ignores time-of-day and timezone;
      // exact cutoff enforcement happens below using each message's INTERNALDATE.
      const searchSinceStr = formatImapDate(new Date(cutoffMs - 86_400_000));

      return withAuthenticatedSession(target, { signal, assertPermitted }, async (session) => {
        const results: EmailFolderReadResult[] = [];
        let remainingBudget = boundedMax;
        let fetchedAcrossFolders = 0;

        for (const folder of folders) {
          await assertPermitted?.();
          const examine = await session.command(`EXAMINE ${quoteImapString(folder.name)}`);
          if (examine.status !== 'OK') {
            throw new EmailProviderError(
              'folder_unavailable',
              '已确认的邮箱文件夹不存在或无法只读打开。',
            );
          }
          const uidValidity = parseUidValidity(examine.untagged);

          await assertPermitted?.();
          const search = await session.command(`UID SEARCH SINCE ${searchSinceStr}`);
          if (search.status !== 'OK') {
            throw new EmailProviderError('protocol', '邮箱文件夹检索失败，未能完成核对。');
          }
          let sawSearchResponse = false;
          const rawUids: number[] = [];
          for (const frame of search.untagged) {
            const m = /^\* SEARCH(?:\s+(.*))?$/i.exec(frame.line);
            if (!m) continue;
            sawSearchResponse = true;
            const payload = m[1]?.trim() ?? '';
            if (!payload) continue;
            for (const token of payload.split(/\s+/)) {
              if (!/^[1-9]\d*$/.test(token)) {
                throw new EmailProviderError(
                  'protocol',
                  'IMAP SEARCH 响应包含非法的邮件 UID，拒绝按空结果继续。',
                );
              }
              const uid = Number(token);
              if (!Number.isSafeInteger(uid) || uid <= 0) {
                throw new EmailProviderError(
                  'protocol',
                  'IMAP SEARCH 响应包含越界的邮件 UID，拒绝按空结果继续。',
                );
              }
              rawUids.push(uid);
            }
          }
          if (!sawSearchResponse) {
            throw new EmailProviderError(
              'protocol',
              'IMAP SEARCH 响应缺少检索数据，拒绝伪装为无新邮件。',
            );
          }
          const candidateUids = [...new Set(rawUids)].sort((a, b) => b - a);
          if (candidateUids.length > MAX_SEARCH_UIDS) {
            throw new EmailProviderError('protocol', '候选邮件数量超过单次检索安全上限。');
          }

          // Step 1: Fetch UID + INTERNALDATE metadata for exact time-window filtering.
          const inWindow: { uid: number; internalDateMs: number }[] = [];
          for (let offset = 0; offset < candidateUids.length; offset += METADATA_FETCH_CHUNK) {
            const chunk = candidateUids.slice(offset, offset + METADATA_FETCH_CHUNK);
            const chunkSet = new Set(chunk);
            await assertPermitted?.();
            const metaFetch = await session.command(
              `UID FETCH ${chunk.join(',')} (UID INTERNALDATE)`,
            );
            if (metaFetch.status !== 'OK') {
              throw new EmailProviderError('protocol', '拉取邮件时间元数据失败，未能完成核对。');
            }
            const mergedMeta = mergeFetchFrames(metaFetch.untagged, chunkSet);
            for (const uid of chunk) {
              const rec = mergedMeta.get(uid);
              const parsed = rec?.internalDate ? parseImapInternalDate(rec.internalDate) : null;
              if (!parsed) {
                throw new EmailProviderError(
                  'protocol',
                  '部分候选邮件缺少有效 INTERNALDATE 元数据，未能完整核对。',
                );
              }
              if (parsed.getTime() >= cutoffMs) {
                inWindow.push({ uid, internalDateMs: parsed.getTime() });
              }
            }
          }

          // Re-check live bounds immediately before BODY.PEEK so any mid-read narrowing
          // of lookbackDays or maxMessages takes effect before fetching message bodies.
          let activeCutoffMs = cutoffMs;
          let activeRemainingBudget = remainingBudget;
          if (resolveReadBounds) {
            const latest = await resolveReadBounds();
            const activeDays = Math.min(
              boundedDays,
              Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.trunc(latest.lookbackDays))),
            );
            const latestMax = Math.min(
              MAX_MESSAGES_CAP,
              Math.max(0, Math.trunc(latest.maxMessages)),
            );
            activeCutoffMs = now.getTime() - activeDays * 86_400_000;
            activeRemainingBudget = Math.min(
              activeRemainingBudget,
              Math.max(0, latestMax - fetchedAcrossFolders),
            );
          } else {
            await assertPermitted?.();
          }

          const narrowedInWindow = inWindow
            .filter((item) => item.internalDateMs >= activeCutoffMs)
            .sort((a, b) => b.internalDateMs - a.internalDateMs || b.uid - a.uid);
          const selectedUids = narrowedInWindow
            .slice(0, activeRemainingBudget)
            .map((item) => item.uid);
          const truncatedByLimit = narrowedInWindow.length > selectedUids.length;

          // Step 2: Fetch bounded headers + BODY.PEEK[TEXT] strictly for in-window budgeted UIDs.
          const messages: EmailMessageSummary[] = [];
          if (selectedUids.length > 0) {
            const selectedSet = new Set(selectedUids);
            const fetch = await session.command(
              `UID FETCH ${selectedUids.join(',')} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.${MAX_TEXT_FETCH_BYTES}>)`,
            );
            if (fetch.status !== 'OK') {
              throw new EmailProviderError('protocol', '拉取邮件内容失败，未能完成核对。');
            }
            const mergedBodies = mergeFetchFrames(fetch.untagged, selectedSet);
            for (const uid of selectedUids) {
              const rec = mergedBodies.get(uid);
              if (
                !rec ||
                rec.headerBytes === undefined ||
                rec.bodyBytes === undefined ||
                !rec.internalDate
              ) {
                throw new EmailProviderError(
                  'protocol',
                  '部分目标邮件在拉取期间缺失或返回不完整，拒绝伪装为完整核对。',
                );
              }
              messages.push(await buildMessageSummary(folder.name, rec));
            }
            fetchedAcrossFolders += messages.length;
            remainingBudget = Math.max(0, activeRemainingBudget - messages.length);
          }

          results.push({
            folder: folder.name,
            displayName: folder.displayName,
            uidValidity,
            totalMatched: narrowedInWindow.length,
            returnedCount: messages.length,
            truncatedByLimit,
            messages,
          });
        }
        return { results };
      });
    },
  };
}
