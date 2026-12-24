const DEFAULT_EXCERPT_CHARS = 1500;

const IMAP_MONTH_INDEX: Readonly<Record<string, number>> = {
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

/**
 * Parse RFC 3501 INTERNALDATE (e.g. `13-Dec-2026 09:00:00 +0800` or ` 5-Dec-2026 09:00:00 -0500`)
 * into an exact UTC Date instance. Returns null if malformed.
 */
export function parseImapInternalDate(raw: string): Date | null {
  const match =
    /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})\s+([+-])(\d{2})(\d{2})\s*$/.exec(
      raw,
    );
  if (!match) return null;
  const day = Number(match[1]);
  const month = IMAP_MONTH_INDEX[match[2]!.toLowerCase()];
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const sign = match[7] === '-' ? -1 : 1;
  const tzHours = Number(match[8]);
  const tzMinutes = Number(match[9]);
  if (
    month === undefined ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    tzHours > 23 ||
    tzMinutes > 59
  ) {
    return null;
  }
  const offsetMs = sign * (tzHours * 60 + tzMinutes) * 60_000;
  const utcMs = Date.UTC(year, month, day, hour, minute, Math.min(second, 59)) - offsetMs;
  const date = new Date(utcMs);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Decode RFC 3501 §5.1.3 IMAP Modified UTF-7 mailbox names into UTF-8 strings.
 * Unrecognized or malformed sequences are left intact rather than throwing.
 */
export function decodeImapUtf7(name: string): string {
  let out = '';
  let i = 0;
  while (i < name.length) {
    const ch = name[i]!;
    if (ch !== '&') {
      out += ch;
      i += 1;
      continue;
    }
    const end = name.indexOf('-', i + 1);
    if (end === -1) {
      out += name.slice(i);
      break;
    }
    if (end === i + 1) {
      out += '&';
      i = end + 1;
      continue;
    }
    const encoded = name.slice(i + 1, end).replace(/,/g, '/');
    try {
      const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
      const bytes = Buffer.from(padded, 'base64');
      let decoded = '';
      for (let offset = 0; offset + 1 < bytes.length; offset += 2) {
        decoded += String.fromCharCode((bytes[offset]! << 8) | bytes[offset + 1]!);
      }
      out += decoded;
    } catch {
      out += name.slice(i, end + 1);
    }
    i = end + 1;
  }
  return out;
}

function decodeCharsetBytes(bytes: Uint8Array, charset: string): string {
  const normalized = charset
    .trim()
    .toLowerCase()
    .replace(/^["']|["']$/g, '');
  const label =
    normalized === 'gb2312' || normalized === 'gbk' || normalized === 'cp936'
      ? 'gb18030'
      : normalized === 'latin1' ||
          normalized === 'iso-8859-1' ||
          normalized === 'iso_8859-1' ||
          normalized === 'us-ascii' ||
          normalized === 'ascii'
        ? 'iso-8859-1'
        : normalized || 'utf-8';
  try {
    return new (TextDecoder as unknown as new (
      encoding: string,
      options?: { fatal?: boolean },
    ) => TextDecoder)(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function decodeQuotedPrintable(input: string, headerMode: boolean): Uint8Array {
  const cleaned = headerMode ? input.replace(/_/g, ' ') : input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length) {
      const hex = cleaned.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(cleaned.charCodeAt(i) & 0xff);
  }
  return Uint8Array.from(bytes);
}

/** Decode RFC 2047 encoded-word tokens (`=?charset?B|Q?text?=`) in mail headers. */
export function decodeMimeHeader(raw: string): string {
  // Collapse whitespace strictly between adjacent encoded words per RFC 2047 §6.2.
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ').replace(/\?=\s+=\?/g, '?==?');
  return unfolded
    .replace(
      /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
      (_match, charset: string, enc: string, text: string) => {
        try {
          const bytes =
            enc.toUpperCase() === 'B'
              ? Buffer.from(text, 'base64')
              : decodeQuotedPrintable(text, true);
          return decodeCharsetBytes(bytes, charset);
        } catch {
          return text;
        }
      },
    )
    .trim();
}

export function parseHeaderBlock(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!headers.has(key)) headers.set(key, value);
  }
  return headers;
}

/** Collect every raw occurrence of each header so duplicate Message-ID lines are detectable. */
export function parseHeaderValues(raw: string): Map<string, string[]> {
  const headers = new Map<string, string[]>();
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const existing = headers.get(key);
    if (existing) existing.push(value);
    else headers.set(key, [value]);
  }
  return headers;
}

// RFC 5322 msg-id identifier: preserve case of local-part and domain-literal identity.
const MSG_ID_TOKEN_RE = /<([^<>\s\r\n\0]+)>/g;
const VALID_MSG_ID_INNER_RE = /^[^<>\s\r\n\0@]+@[^<>\s\r\n\0@]+$/;

function normalizeSingleMsgIdToken(inner: string): string | null {
  const trimmed = inner.trim();
  if (trimmed.length < 3 || trimmed.length > 998) return null;
  if (!VALID_MSG_ID_INNER_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Strictly parse RFC 5322 `Message-ID` header values without lowercasing.
 * Duplicate headers, multiple tokens, or malformed values resolve to `ambiguous`.
 */
export function parseMessageIdHeader(rawValues: readonly string[] | undefined): {
  messageId: string | null;
  status: 'valid' | 'missing' | 'ambiguous';
} {
  if (!rawValues || rawValues.length === 0) return { messageId: null, status: 'missing' };
  const nonEmpty = rawValues.map((v) => v.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return { messageId: null, status: 'missing' };
  if (nonEmpty.length > 1) return { messageId: null, status: 'ambiguous' };
  const raw = nonEmpty[0]!;
  const bracketed = [...raw.matchAll(MSG_ID_TOKEN_RE)];
  if (bracketed.length > 0) {
    if (bracketed.length !== 1) return { messageId: null, status: 'ambiguous' };
    const remainder = raw.replace(MSG_ID_TOKEN_RE, '').trim();
    if (remainder.length > 0) return { messageId: null, status: 'ambiguous' };
    const id = normalizeSingleMsgIdToken(bracketed[0]![1]!);
    return id ? { messageId: id, status: 'valid' } : { messageId: null, status: 'ambiguous' };
  }
  const bare = normalizeSingleMsgIdToken(raw);
  return bare ? { messageId: bare, status: 'valid' } : { messageId: null, status: 'ambiguous' };
}

/**
 * Parse RFC 5322 `In-Reply-To` / `References` msg-id lists preserving exact identifier case.
 * Duplicate lines or malformed content return an empty list marked `ambiguous`.
 */
export function parseMessageIdListHeader(rawValues: readonly string[] | undefined): {
  ids: string[];
  ambiguous: boolean;
} {
  if (!rawValues || rawValues.length === 0) return { ids: [], ambiguous: false };
  const nonEmpty = rawValues.map((v) => v.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return { ids: [], ambiguous: false };
  if (nonEmpty.length > 1) return { ids: [], ambiguous: true };
  const raw = nonEmpty[0]!;
  const bracketed = [...raw.matchAll(MSG_ID_TOKEN_RE)];
  if (bracketed.length > 0) {
    const remainder = raw.replace(MSG_ID_TOKEN_RE, '').trim();
    if (remainder.length > 0) return { ids: [], ambiguous: true };
    const ids: string[] = [];
    for (const m of bracketed) {
      const id = normalizeSingleMsgIdToken(m[1]!);
      if (!id) return { ids: [], ambiguous: true };
      if (!ids.includes(id)) ids.push(id);
    }
    return { ids: ids.slice(0, 32), ambiguous: false };
  }
  const parts = raw.split(/\s+/).filter(Boolean);
  const ids: string[] = [];
  for (const part of parts) {
    const id = normalizeSingleMsgIdToken(part);
    if (!id) return { ids: [], ambiguous: true };
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids: ids.slice(0, 32), ambiguous: false };
}

function parseContentType(header: string | undefined): {
  mime: string;
  charset: string;
  boundary: string | null;
} {
  const value = header ?? 'text/plain; charset=utf-8';
  const [mimePart = 'text/plain', ...params] = value.split(';');
  let charset = 'utf-8';
  let boundary: string | null = null;
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq <= 0) continue;
    const k = param.slice(0, eq).trim().toLowerCase();
    const v = param
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1');
    if (k === 'charset' && v) charset = v;
    if (k === 'boundary' && v) boundary = v;
  }
  return { mime: mimePart.trim().toLowerCase(), charset, boundary };
}

function decodeTransferBytes(
  rawBytes: Uint8Array,
  encoding: string | undefined,
  charset: string,
): string {
  const mode = (encoding ?? '').trim().toLowerCase();
  if (mode === 'base64') {
    const compact = Buffer.from(rawBytes)
      .toString('latin1')
      .replace(/[^A-Za-z0-9+/=]/g, '');
    return decodeCharsetBytes(Buffer.from(compact, 'base64'), charset);
  }
  if (mode === 'quoted-printable') {
    const rawLatin1 = Buffer.from(rawBytes).toString('latin1');
    return decodeCharsetBytes(decodeQuotedPrintable(rawLatin1, false), charset);
  }
  // Preserve exact 8-bit/7-bit octets and decode once using the declared charset
  // (e.g. GBK, GB18030, ISO-8859-1, UTF-8) instead of pre-decoding as UTF-8.
  return decodeCharsetBytes(rawBytes, charset);
}

function stripHtml(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : ' ';
    });
}

function normalizeText(value: string): string {
  return value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function extractFromMultipart(
  rawLatin1: string,
  boundary: string,
): {
  text: string;
  isHtml: boolean;
} {
  const parts = rawLatin1.split(`--${boundary}`);
  let htmlFallback: string | null = null;
  for (const part of parts.slice(1)) {
    const trimmed = part.replace(/^\r?\n/, '');
    if (trimmed.startsWith('--')) break;
    const split = trimmed.indexOf('\r\n\r\n');
    const lfSplit = split === -1 ? trimmed.indexOf('\n\n') : -1;
    const sep = split !== -1 ? split : lfSplit;
    const sepLen = split !== -1 ? 4 : 2;
    if (sep === -1) continue;
    const partHeaders = parseHeaderBlock(trimmed.slice(0, sep));
    const bodyLatin1 = trimmed.slice(sep + sepLen).replace(/\r?\n$/, '');
    const ct = parseContentType(partHeaders.get('content-type'));
    const cte = partHeaders.get('content-transfer-encoding');
    if (ct.mime.startsWith('multipart/') && ct.boundary) {
      const nested = extractFromMultipart(bodyLatin1, ct.boundary);
      if (nested.text) return nested;
      continue;
    }
    const partBytes = Buffer.from(bodyLatin1, 'latin1');
    if (ct.mime === 'text/plain') {
      const decoded = decodeTransferBytes(partBytes, cte, ct.charset);
      if (decoded.trim()) return { text: decoded, isHtml: false };
    } else if (ct.mime === 'text/html' && htmlFallback === null) {
      htmlFallback = decodeTransferBytes(partBytes, cte, ct.charset);
    }
  }
  if (htmlFallback !== null) return { text: htmlFallback, isHtml: true };
  return { text: '', isHtml: false };
}

export function extractPlainTextBody(
  rawBody: Buffer | Uint8Array | string,
  contentTypeHeader: string | undefined,
  transferEncoding: string | undefined,
  maxChars = DEFAULT_EXCERPT_CHARS,
): { text: string; truncated: boolean } {
  const rawBytes =
    typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  const ct = parseContentType(contentTypeHeader);
  let text = '';
  let isHtml = ct.mime === 'text/html';

  if (ct.mime.startsWith('multipart/') && ct.boundary) {
    // Latin-1 preserves raw octets 1:1 during ASCII boundary framing.
    const extracted = extractFromMultipart(rawBytes.toString('latin1'), ct.boundary);
    text = extracted.text;
    isHtml = extracted.isHtml;
  } else {
    text = decodeTransferBytes(rawBytes, transferEncoding, ct.charset);
  }

  const normalized = normalizeText(isHtml ? stripHtml(text) : text);
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  return { text: `${normalized.slice(0, maxChars).trimEnd()}…`, truncated: true };
}
