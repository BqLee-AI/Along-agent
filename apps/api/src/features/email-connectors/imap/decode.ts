import PostalMime, { decodeWords } from 'postal-mime';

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
 * Encode a UTF-8 mailbox name into RFC 3501 §5.1.3 IMAP Modified UTF-7.
 */
export function encodeImapUtf7(value: string): string {
  let out = '';
  let buf = '';
  const flush = () => {
    if (!buf) return;
    const utf16be = Buffer.alloc(buf.length * 2);
    for (let i = 0; i < buf.length; i++) utf16be.writeUInt16BE(buf.charCodeAt(i), i * 2);
    const b64 = utf16be.toString('base64').replace(/=+$/g, '').replace(/\//g, ',');
    out += `&${b64}-`;
    buf = '';
  };
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += code === 0x26 ? '&-' : value[i]!;
    } else {
      buf += value[i]!;
    }
  }
  flush();
  return out;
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

/** Decode RFC 2047 encoded-word tokens (`=?charset?B|Q?text?=`) in mail headers via postal-mime. */
export function decodeMimeHeader(raw: string): string {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
  return decodeWords(unfolded).trim();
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

export function parseHeaderBlock(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const [key, values] of parseHeaderValues(raw)) {
    headers.set(key, values[0]!);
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

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export async function extractPlainTextBody(
  rawBody: Buffer | Uint8Array | string,
  contentTypeHeader: string | undefined,
  transferEncoding: string | undefined,
  maxChars = DEFAULT_EXCERPT_CHARS,
): Promise<{ text: string; truncated: boolean }> {
  const rawBytes =
    typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : Buffer.from(rawBody);
  const contentType = sanitizeHeaderValue(contentTypeHeader || 'text/plain; charset=utf-8');
  const headerLines = ['MIME-Version: 1.0', `Content-Type: ${contentType}`];
  if (transferEncoding) {
    headerLines.push(`Content-Transfer-Encoding: ${sanitizeHeaderValue(transferEncoding)}`);
  }
  const synthetic = Buffer.concat([
    Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'latin1'),
    rawBytes,
  ]);

  let extracted = '';
  try {
    const parsed = await PostalMime.parse(synthetic, {
      maxNestingDepth: 32,
      maxPartCount: 128,
      maxRfc822NestingDepth: 0,
    });
    if (parsed.text && parsed.text.trim()) {
      extracted = parsed.text;
    } else if (parsed.html) {
      extracted = stripHtml(parsed.html);
    }
  } catch {
    extracted = '';
  }

  const normalized = normalizeText(extracted);
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  return { text: `${normalized.slice(0, maxChars).trimEnd()}…`, truncated: true };
}
