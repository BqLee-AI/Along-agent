import { isIP, type Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import {
  EmailProviderError,
  type EmailConnectionTarget,
  type EmailFolderInfo,
  type EmailFolderReadResult,
  type EmailMessageSummary,
  type EmailReadProvider,
} from '../provider.js';
import {
  decodeImapUtf7,
  decodeMimeHeader,
  extractPlainTextBody,
  parseHeaderBlock,
} from './decode.js';
import {
  productionImapTransport,
  resolveAndValidateImapHost,
  type ImapTransport,
} from './transport.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 12_000;
const MAX_LINE_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per session buffer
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

interface ParsedImapResponse {
  tag: string;
  status: 'OK' | 'NO' | 'BAD';
  text: string;
  untagged: { line: string; literals: Buffer[] }[];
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
 * Properly handles `{N}\r\n<exact N bytes>` literals even across arbitrary TCP chunks.
 */
class ImapSession {
  private socket: Socket;
  private buffer: Buffer = Buffer.alloc(0);
  private pendingFrames: { line: string; literals: Buffer[] }[] = [];
  private currentLineParts: string[] = [];
  private currentLiterals: Buffer[] = [];
  private awaitingLiteralBytes = 0;
  private waiter: {
    resolve: (frame: { line: string; literals: Buffer[] }) => void;
    reject: (err: Error) => void;
  } | null = null;
  private closedError: Error | null = null;
  private tagCounter = 0;

  constructor(
    socket: Socket,
    private readonly commandTimeoutMs: number,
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

  replaceSocket(upgraded: TLSSocket) {
    this.detachSocketListeners(this.socket);
    this.socket = upgraded;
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

  private pushFrame(frame: { line: string; literals: Buffer[] }) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(frame);
    } else {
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
        this.currentLiterals.push(literal);
        this.currentLineParts.push(`{LITERAL_${this.currentLiterals.length - 1}}`);
        continue;
      }

      const crlf = this.buffer.indexOf('\r\n');
      if (crlf === -1) return;
      const lineStr = this.buffer.subarray(0, crlf).toString('latin1');
      this.buffer = this.buffer.subarray(crlf + 2);

      const litMatch = /\{(\d+)\}$/.exec(lineStr);
      if (litMatch) {
        const size = Number(litMatch[1]);
        if (!Number.isSafeInteger(size) || size > MAX_LINE_BUFFER_BYTES) {
          this.fail(new EmailProviderError('protocol', 'IMAP 响应字面量大小超限。'));
          this.socket.destroy();
          return;
        }
        this.currentLineParts.push(lineStr.slice(0, litMatch.index));
        this.awaitingLiteralBytes = size;
        continue;
      }

      this.currentLineParts.push(lineStr);
      const frame = {
        line: this.currentLineParts.join(''),
        literals: this.currentLiterals,
      };
      this.currentLineParts = [];
      this.currentLiterals = [];
      this.pushFrame(frame);
    }
  }

  async readFrame(
    timeoutMs = this.commandTimeoutMs,
  ): Promise<{ line: string; literals: Buffer[] }> {
    if (this.pendingFrames.length > 0) {
      return this.pendingFrames.shift()!;
    }
    if (this.closedError) throw this.closedError;
    if (this.signal?.aborted) {
      throw new EmailProviderError('timeout', '邮箱操作已超时或被取消。');
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter) {
          this.waiter = null;
          this.socket.destroy();
          reject(new EmailProviderError('timeout', '等待 IMAP 服务器响应超时。'));
        }
      }, timeoutMs);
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
    const frame = await this.readFrame();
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
    const tag = `A${String(++this.tagCounter).padStart(4, '0')}`;
    this.socket.write(`${tag} ${rawCommand}\r\n`);
    const untagged: { line: string; literals: Buffer[] }[] = [];
    while (true) {
      const frame = await this.readFrame(timeoutMs);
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
      untagged.push(frame);
    }
  }

  destroy() {
    this.detachSocketListeners(this.socket);
    this.socket.destroy();
  }
}

function parseListFrame(frame: { line: string; literals: Buffer[] }): EmailFolderInfo | null {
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

function parseFetchFrame(
  folder: string,
  frame: { line: string; literals: Buffer[] },
): EmailMessageSummary | null {
  if (!/^\* \d+ FETCH \(/i.test(frame.line)) return null;
  const uidMatch = /\bUID\s+(\d+)/i.exec(frame.line);
  if (!uidMatch) return null;
  const uid = Number(uidMatch[1]);
  const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(frame.line);
  const flags = flagsMatch?.[1]?.trim() ? flagsMatch[1].trim().split(/\s+/) : [];
  const internalDateMatch = /\bINTERNALDATE\s+"([^"]*)"/i.exec(frame.line);
  const internalDate = internalDateMatch?.[1] ?? null;

  const headerLitMatch = /BODY\[HEADER\.FIELDS\s+\([^)]*\)\]\s+\{LITERAL_(\d+)\}/i.exec(frame.line);
  const textLitMatch = /BODY\[TEXT\](?:<\d+>)?\s+\{LITERAL_(\d+)\}/i.exec(frame.line);

  const rawHeader = headerLitMatch
    ? (frame.literals[Number(headerLitMatch[1])] ?? Buffer.alloc(0)).toString('latin1')
    : '';
  const rawBodyBuf = textLitMatch
    ? (frame.literals[Number(textLitMatch[1])] ?? Buffer.alloc(0))
    : Buffer.alloc(0);
  const rawBody = rawBodyBuf.toString('utf8');

  const headers = parseHeaderBlock(rawHeader);
  const from = decodeMimeHeader(headers.get('from') ?? '(未知发件人)');
  const subject = decodeMimeHeader(headers.get('subject') ?? '(无主题)');
  const messageId = headers.get('message-id')?.trim() || null;
  const rawDate = headers.get('date');
  let dateIso: string | null = null;
  if (rawDate) {
    const parsed = Date.parse(rawDate);
    if (!Number.isNaN(parsed)) dateIso = new Date(parsed).toISOString();
  }

  const { text, truncated } = extractPlainTextBody(
    rawBody,
    headers.get('content-type'),
    headers.get('content-transfer-encoding'),
  );

  return {
    folder,
    uid,
    messageId,
    from,
    subject,
    date: dateIso,
    internalDate,
    flags,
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

export function createImapReadProvider(
  options: {
    transport?: ImapTransport;
    commandTimeoutMs?: number;
  } = {},
): EmailReadProvider {
  const transport = options.transport ?? productionImapTransport;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

  async function withAuthenticatedSession<T>(
    target: EmailConnectionTarget,
    signal: AbortSignal | undefined,
    run: (session: ImapSession) => Promise<T>,
  ): Promise<T> {
    if (!target.emailAddress.trim() || !target.password) {
      throw new EmailProviderError('invalid_config', '邮箱地址与授权码不能为空。');
    }
    const destination = await resolveAndValidateImapHost(
      target.imapHost,
      target.imapPort,
      transport,
      signal,
    );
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
        session = new ImapSession(tlsSocket, commandTimeoutMs, signal);
        await session.readGreeting();
      } else {
        const tcpSocket = transport.connectTcp({
          address: destination.address,
          port: target.imapPort,
          family: destination.family,
        });
        await waitForConnect(tcpSocket, 'connect', commandTimeoutMs, signal);
        session = new ImapSession(tcpSocket, commandTimeoutMs, signal);
        await session.readGreeting();

        // Mandatory STARTTLS upgrade: never send credentials in plaintext.
        const cap = await session.command('CAPABILITY');
        const capText = cap.untagged.map((f) => f.line.toUpperCase()).join(' ');
        if (!capText.includes('STARTTLS')) {
          throw new EmailProviderError(
            'tls',
            'IMAP 服务器未声明 STARTTLS 能力，已拒绝明文降级连接。',
          );
        }
        const starttls = await session.command('STARTTLS');
        if (starttls.status !== 'OK') {
          throw new EmailProviderError('tls', 'IMAP STARTTLS 升级被拒绝，已拒绝明文传输凭据。');
        }
        const upgraded = transport.upgradeTls({ socket: tcpSocket, servername });
        await waitForConnect(upgraded, 'secureConnect', commandTimeoutMs, signal);
        if (!upgraded.authorized) {
          upgraded.destroy();
          throw new EmailProviderError('tls', 'IMAP STARTTLS 证书校验未通过。');
        }
        session.replaceSocket(upgraded);
      }

      const capAfterTls = await session.command('CAPABILITY');
      const capsUpper = capAfterTls.untagged.map((f) => f.line.toUpperCase()).join(' ');

      const login = await session.command(
        `LOGIN ${quoteImapString(target.emailAddress.trim())} ${quoteImapString(target.password)}`,
      );
      if (login.status !== 'OK') {
        throw new EmailProviderError(
          'authentication',
          '邮箱登录认证失败，请检查邮箱地址与授权码/应用专用密码。',
        );
      }

      // Send RFC 2971 ID when advertised (required by NetEase 163/126 before EXAMINE/LIST).
      if (capsUpper.includes(' ID') || capsUpper.endsWith('ID')) {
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

    async probeAndListFolders(target, signal) {
      return withAuthenticatedSession(target, signal, async (session) => {
        const res = await session.command('LIST "" "*"');
        if (res.status !== 'OK') {
          throw new EmailProviderError('protocol', '无法读取邮箱文件夹列表。');
        }
        const seen = new Set<string>();
        const folders: EmailFolderInfo[] = [];
        for (const frame of res.untagged) {
          const parsed = parseListFrame(frame);
          if (!parsed || seen.has(parsed.name)) continue;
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

    async verifyFoldersAccessible(target, folders, signal) {
      if (!folders.length) {
        throw new EmailProviderError('invalid_config', '请至少选择一个允许读取的文件夹。');
      }
      await withAuthenticatedSession(target, signal, async (session) => {
        for (const folderName of folders) {
          const examine = await session.command(`EXAMINE ${quoteImapString(folderName)}`);
          if (examine.status !== 'OK') {
            throw new EmailProviderError(
              'folder_unavailable',
              '选定的邮箱文件夹不存在或无只读访问权限。',
            );
          }
        }
      });
    },

    async readFolders(target, { folders, lookbackDays, maxMessages, now = new Date() }, signal) {
      if (!folders.length) {
        throw new EmailProviderError('invalid_config', '未指定任何允许读取的文件夹。');
      }
      const boundedDays = Math.min(MAX_LOOKBACK_DAYS, Math.max(1, Math.trunc(lookbackDays)));
      const boundedMax = Math.min(MAX_MESSAGES_CAP, Math.max(1, Math.trunc(maxMessages)));
      const since = new Date(now.getTime() - boundedDays * 86_400_000);
      const sinceStr = formatImapDate(since);

      return withAuthenticatedSession(target, signal, async (session) => {
        const results: EmailFolderReadResult[] = [];
        for (const folder of folders) {
          const examine = await session.command(`EXAMINE ${quoteImapString(folder.name)}`);
          if (examine.status !== 'OK') {
            throw new EmailProviderError(
              'folder_unavailable',
              '已确认的邮箱文件夹不存在或无法只读打开。',
            );
          }
          let uidValidity: number | null = null;
          for (const frame of examine.untagged) {
            const m = /\[UIDVALIDITY\s+(\d+)\]/i.exec(frame.line);
            if (m) {
              uidValidity = Number(m[1]);
              break;
            }
          }

          const search = await session.command(`UID SEARCH SINCE ${sinceStr}`);
          if (search.status !== 'OK') {
            throw new EmailProviderError('protocol', '邮箱文件夹检索失败，未能完成核对。');
          }
          const uids: number[] = [];
          for (const frame of search.untagged) {
            const m = /^\* SEARCH(?:\s+(.*))?$/i.exec(frame.line);
            if (!m || !m[1]) continue;
            for (const token of m[1].trim().split(/\s+/)) {
              const uid = Number(token);
              if (Number.isInteger(uid) && uid > 0) uids.push(uid);
            }
          }
          const uniqueUids = [...new Set(uids)].sort((a, b) => b - a);
          const selectedUids = uniqueUids.slice(0, boundedMax);

          const messages: EmailMessageSummary[] = [];
          if (selectedUids.length > 0) {
            const uidSet = selectedUids.join(',');
            const fetch = await session.command(
              `UID FETCH ${uidSet} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.${MAX_TEXT_FETCH_BYTES}>)`,
            );
            if (fetch.status !== 'OK') {
              throw new EmailProviderError('protocol', '拉取邮件内容失败，未能完成核对。');
            }
            for (const frame of fetch.untagged) {
              const msg = parseFetchFrame(folder.name, frame);
              if (msg) messages.push(msg);
            }
            messages.sort((a, b) => b.uid - a.uid);
          }

          results.push({
            folder: folder.name,
            displayName: folder.displayName,
            uidValidity,
            totalMatched: uniqueUids.length,
            returnedCount: messages.length,
            truncatedByLimit: uniqueUids.length > boundedMax,
            messages,
          });
        }
        return { results };
      });
    },
  };
}
