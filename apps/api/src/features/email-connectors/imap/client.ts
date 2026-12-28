import { isIP } from 'node:net';
import { ImapFlow } from 'imapflow';
import { ApplicationError } from '../../../platform/errors.js';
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
  encodeImapUtf7,
  extractPlainTextBody,
  parseHeaderBlock,
  parseHeaderValues,
  parseMessageIdHeader,
  parseMessageIdListHeader,
} from './decode.js';
import {
  productionImapTransport,
  resolveAndValidateImapHost,
  type ImapTransport,
} from '../transport.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 12_000;
const MAX_LIST_FOLDERS = 500;
const MAX_SEARCH_UIDS = 5_000;
const MAX_TEXT_FETCH_BYTES = 16_384;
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

/** Protocol-level read-only command allowlist check. */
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

function classifyImapError(
  error: unknown,
  fallback: EmailProviderError['code'] = 'protocol',
): EmailProviderError {
  if (error instanceof EmailProviderError) return error;
  const err = error as {
    authenticationFailed?: boolean;
    code?: string;
    responseStatus?: string;
    message?: string;
  };
  if (err?.authenticationFailed || err?.code === 'AUTHENTICATIONFAILED') {
    return new EmailProviderError('authentication', '邮箱账号或授权码认证失败。');
  }
  if (err?.code === 'ETIMEDOUT' || err?.message?.toLowerCase().includes('timeout')) {
    return new EmailProviderError('timeout', '邮箱连接或响应超时。');
  }
  if (
    err?.code === 'ECONNREFUSED' ||
    err?.code === 'ECONNRESET' ||
    err?.code === 'ENOTFOUND' ||
    err?.code === 'EHOSTUNREACH' ||
    err?.code === 'NoConnection'
  ) {
    return new EmailProviderError('connection', '无法连接到 IMAP 服务器。');
  }
  if (
    err?.message?.toLowerCase().includes('tls') ||
    err?.message?.toLowerCase().includes('ssl') ||
    err?.message?.toLowerCase().includes('certificate')
  ) {
    return new EmailProviderError('tls', 'IMAP TLS 安全校验失败。');
  }
  return new EmailProviderError(fallback, 'IMAP 协议交互失败。');
}

async function withImapClient<T>(
  target: EmailConnectionTarget,
  transport: ImapTransport,
  commandTimeoutMs: number,
  options: EmailOperationOptions | undefined,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  if (/[\r\n\0]/.test(target.emailAddress) || /[\r\n\0]/.test(target.password)) {
    throw new EmailProviderError('invalid_config', '邮箱配置包含非法控制字符。');
  }
  await options?.assertPermitted?.();
  const dest = await resolveAndValidateImapHost(
    target.imapHost,
    target.imapPort,
    transport,
    options?.signal,
  );
  await options?.assertPermitted?.();

  const servername = isIP(dest.hostname) === 0 ? dest.hostname : undefined;
  const client = new ImapFlow({
    host: dest.address,
    port: target.imapPort,
    secure: target.tlsMode === 'imaps',
    doSTARTTLS: target.tlsMode === 'starttls',
    auth: {
      user: target.emailAddress.trim(),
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
    clientInfo: {
      name: 'Along-Agent',
      version: '1.0',
      vendor: 'Along',
    },
    logger: false,
    connectionTimeout: commandTimeoutMs,
    greetingTimeout: commandTimeoutMs,
    socketTimeout: commandTimeoutMs,
  });

  const deadlineSignal = AbortSignal.timeout(commandTimeoutMs);
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, deadlineSignal])
    : deadlineSignal;
  const onAbort = () => client.close();
  combinedSignal.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect();
    return await fn(client);
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    if (combinedSignal.aborted) {
      throw new EmailProviderError('timeout', '邮箱连接已超时或被取消。');
    }
    throw classifyImapError(error);
  } finally {
    combinedSignal.removeEventListener('abort', onAbort);
    await client.logout().catch(() => client.close());
  }
}

export function createImapReadProvider(
  options: { transport?: ImapTransport; commandTimeoutMs?: number } = {},
): EmailReadProvider {
  const transport = options.transport ?? productionImapTransport;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  return {
    kind: 'imap',

    async probeAndListFolders(target, opOptions) {
      return withImapClient(target, transport, commandTimeoutMs, opOptions, async (client) => {
        await opOptions?.assertPermitted?.();
        const mailboxes = await client.list();
        await opOptions?.assertPermitted?.();
        const folders: EmailFolderInfo[] = [];
        for (const box of mailboxes.slice(0, MAX_LIST_FOLDERS)) {
          const flags = new Set([...(box.flags ?? [])].map((f) => f.toLowerCase()));
          const selectable = !flags.has('\\noselect') && !flags.has('\\nonexistent');
          folders.push({
            name: encodeImapUtf7(box.path),
            displayName: decodeImapUtf7(box.name || box.path),
            delimiter: box.delimiter || null,
            selectable,
          });
        }
        return { folders };
      });
    },

    async verifyFoldersAccessible(target, folders, opOptions) {
      return withImapClient(target, transport, commandTimeoutMs, opOptions, async (client) => {
        const uidValidities: Record<string, number | null> = {};
        for (const folder of folders) {
          await opOptions?.assertPermitted?.();
          let lock;
          try {
            lock = await client.getMailboxLock(decodeImapUtf7(folder), { readOnly: true });
          } catch {
            throw new EmailProviderError('folder_unavailable', `无法访问邮箱文件夹 ${folder}。`);
          }
          try {
            const rawVal =
              client.mailbox && typeof client.mailbox === 'object'
                ? client.mailbox.uidValidity
                : undefined;
            const uidValidity =
              rawVal !== undefined && rawVal !== null && Number(rawVal) > 0 ? Number(rawVal) : null;
            const expected = opOptions?.expectedUidValidity?.[folder];
            if (expected !== undefined && expected !== null) {
              if (uidValidity === null) {
                throw new EmailProviderError(
                  'protocol',
                  `邮箱文件夹 ${folder} 未返回有效的 UIDVALIDITY。`,
                );
              }
              if (uidValidity !== expected) {
                throw new EmailProviderError(
                  'folder_unavailable',
                  `邮箱文件夹 ${folder} 的 UIDVALIDITY 已变化，需重新确认授权。`,
                );
              }
            }
            uidValidities[folder] = uidValidity;
          } finally {
            lock.release();
          }
        }
        return { uidValidities };
      });
    },

    async readFolders(target, opOptions) {
      const now = opOptions.now ?? new Date();
      const boundedDays = Math.min(
        MAX_LOOKBACK_DAYS,
        Math.max(1, Math.trunc(opOptions.lookbackDays)),
      );
      const boundedMax = Math.min(MAX_MESSAGES_CAP, Math.max(0, Math.trunc(opOptions.maxMessages)));
      const cutoffDate = new Date(now.getTime() - boundedDays * 86_400_000);

      return withImapClient(target, transport, commandTimeoutMs, opOptions, async (client) => {
        const results: EmailFolderReadResult[] = [];
        let fetchedAcrossFolders = 0;
        let remainingBudget = boundedMax;

        for (const folder of opOptions.folders) {
          await opOptions.assertPermitted?.();
          let lock;
          try {
            lock = await client.getMailboxLock(decodeImapUtf7(folder.name), { readOnly: true });
          } catch {
            throw new EmailProviderError(
              'folder_unavailable',
              `无法访问邮箱文件夹 ${folder.name}。`,
            );
          }

          try {
            const rawVal =
              client.mailbox && typeof client.mailbox === 'object'
                ? client.mailbox.uidValidity
                : undefined;
            const uidValidity = rawVal !== undefined ? Number(rawVal) : null;

            // Search UIDs since cutoff date (IMAP SINCE is date-granular; we filter exact timestamp below).
            const searchSince = new Date(cutoffDate.getTime() - 86_400_000);
            const rawUids = await client.search({ since: searchSince }, { uid: true });
            const candidateUids = (Array.isArray(rawUids) ? rawUids : [])
              .filter((u) => Number.isSafeInteger(u) && u > 0)
              .sort((a, b) => b - a);
            if (candidateUids.length > MAX_SEARCH_UIDS) {
              throw new EmailProviderError('protocol', '候选邮件数量超过单次检索安全上限。');
            }

            // Re-check live bounds before fetching message bodies.
            let activeCutoffMs = cutoffDate.getTime();
            let activeRemainingBudget = remainingBudget;
            if (opOptions.resolveReadBounds) {
              const latest = await opOptions.resolveReadBounds();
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
              await opOptions.assertPermitted?.();
            }

            const inWindow: Array<{ uid: number; internalDateMs: number }> = [];
            if (candidateUids.length > 0) {
              const candidateSet = new Set(candidateUids);
              const seenMetadataUids = new Set<number>();
              for await (const msg of client.fetch(
                candidateUids,
                { uid: true, internalDate: true },
                { uid: true },
              )) {
                if (!candidateSet.has(msg.uid)) continue;
                seenMetadataUids.add(msg.uid);
                const dateObj =
                  msg.internalDate instanceof Date
                    ? msg.internalDate
                    : msg.internalDate
                      ? new Date(msg.internalDate)
                      : null;
                if (!dateObj || Number.isNaN(dateObj.getTime())) continue;
                if (dateObj.getTime() >= activeCutoffMs) {
                  inWindow.push({ uid: msg.uid, internalDateMs: dateObj.getTime() });
                }
              }
              if (seenMetadataUids.size !== candidateSet.size) {
                throw new EmailProviderError('protocol', 'IMAP 服务器未返回全部候选邮件元数据。');
              }
            }

            inWindow.sort((a, b) => b.internalDateMs - a.internalDateMs || b.uid - a.uid);
            const selectedUids = inWindow.slice(0, activeRemainingBudget).map((x) => x.uid);
            const selectedOrder = new Map(selectedUids.map((uid, idx) => [uid, idx]));
            const truncatedByLimit = inWindow.length > selectedUids.length;

            const messages: EmailMessageSummary[] = [];
            if (selectedUids.length > 0) {
              for await (const msg of client.fetch(
                selectedUids,
                {
                  uid: true,
                  flags: true,
                  internalDate: true,
                  headers: [
                    'from',
                    'subject',
                    'date',
                    'message-id',
                    'in-reply-to',
                    'references',
                    'content-type',
                    'content-transfer-encoding',
                  ],
                  bodyParts: [{ key: 'TEXT', start: 0, maxLength: MAX_TEXT_FETCH_BYTES }],
                },
                { uid: true },
              )) {
                if (!selectedOrder.has(msg.uid)) continue;
                const headerRaw = msg.headers ? msg.headers.toString('utf8') : '';
                const headerValues = parseHeaderValues(headerRaw);
                const headers = parseHeaderBlock(headerRaw);
                const parsedMsgId = parseMessageIdHeader(headerValues.get('message-id'));
                const parsedInReplyTo = parseMessageIdListHeader(headerValues.get('in-reply-to'));
                const parsedReferences = parseMessageIdListHeader(headerValues.get('references'));
                const headerStatus =
                  parsedMsgId.status === 'ambiguous' ||
                  parsedInReplyTo.ambiguous ||
                  parsedReferences.ambiguous
                    ? 'ambiguous'
                    : parsedMsgId.status;
                const rawBody =
                  msg.bodyParts?.get('text') ??
                  msg.bodyParts?.get('TEXT') ??
                  [...(msg.bodyParts?.values() ?? [])][0];
                const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.alloc(0);
                const excerpt = await extractPlainTextBody(
                  bodyBuf,
                  headers.get('content-type'),
                  headers.get('content-transfer-encoding'),
                );
                const internalDateObj =
                  msg.internalDate instanceof Date
                    ? msg.internalDate
                    : msg.internalDate
                      ? new Date(msg.internalDate)
                      : null;
                messages.push({
                  folder: folder.name,
                  uid: msg.uid,
                  messageId: parsedMsgId.messageId,
                  inReplyTo: parsedInReplyTo.ids,
                  references: parsedReferences.ids,
                  headerStatus,
                  from: decodeMimeHeader(headers.get('from') ?? ''),
                  subject: decodeMimeHeader(headers.get('subject') ?? ''),
                  date: headers.get('date') ?? null,
                  internalDate:
                    internalDateObj && !Number.isNaN(internalDateObj.getTime())
                      ? internalDateObj.toISOString()
                      : null,
                  flags: [...(msg.flags ?? [])],
                  textExcerpt: excerpt.text,
                  truncated: excerpt.truncated || bodyBuf.length >= MAX_TEXT_FETCH_BYTES,
                });
              }
              if (messages.length !== selectedUids.length) {
                throw new EmailProviderError('protocol', 'IMAP 服务器未返回全部请求的邮件。');
              }
              messages.sort(
                (a, b) => (selectedOrder.get(a.uid) ?? 0) - (selectedOrder.get(b.uid) ?? 0),
              );
              fetchedAcrossFolders += messages.length;
              remainingBudget = Math.max(0, activeRemainingBudget - messages.length);
            }

            results.push({
              folder: folder.name,
              displayName: folder.displayName,
              uidValidity,
              totalMatched: inWindow.length,
              returnedCount: messages.length,
              truncatedByLimit,
              messages,
            });
          } finally {
            lock.release();
          }
        }
        return { results };
      });
    },
  };
}
