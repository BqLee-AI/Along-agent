const DEFAULT_EXCERPT_CHARS = 1500;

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
      : normalized === 'latin1' || normalized === 'us-ascii' || normalized === 'ascii'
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

function decodeTransferText(raw: string, encoding: string | undefined, charset: string): string {
  const mode = (encoding ?? '').trim().toLowerCase();
  if (mode === 'base64') {
    const compact = raw.replace(/[^A-Za-z0-9+/=]/g, '');
    return decodeCharsetBytes(Buffer.from(compact, 'base64'), charset);
  }
  if (mode === 'quoted-printable') {
    return decodeCharsetBytes(decodeQuotedPrintable(raw, false), charset);
  }
  if (charset.toLowerCase() !== 'utf-8') {
    return decodeCharsetBytes(Buffer.from(raw, 'latin1'), charset);
  }
  return raw;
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
  rawBody: string,
  boundary: string,
): {
  text: string;
  isHtml: boolean;
} {
  const parts = rawBody.split(`--${boundary}`);
  let htmlFallback: string | null = null;
  for (const part of parts.slice(1)) {
    const trimmed = part.trimStart();
    if (trimmed.startsWith('--')) break;
    const split = trimmed.indexOf('\r\n\r\n');
    const lfSplit = split === -1 ? trimmed.indexOf('\n\n') : -1;
    const sep = split !== -1 ? split : lfSplit;
    const sepLen = split !== -1 ? 4 : 2;
    if (sep === -1) continue;
    const partHeaders = parseHeaderBlock(trimmed.slice(0, sep));
    const body = trimmed.slice(sep + sepLen).trim();
    const ct = parseContentType(partHeaders.get('content-type'));
    const cte = partHeaders.get('content-transfer-encoding');
    if (ct.mime.startsWith('multipart/') && ct.boundary) {
      const nested = extractFromMultipart(body, ct.boundary);
      if (nested.text) return nested;
      continue;
    }
    if (ct.mime === 'text/plain') {
      const decoded = decodeTransferText(body, cte, ct.charset);
      if (decoded.trim()) return { text: decoded, isHtml: false };
    } else if (ct.mime === 'text/html' && htmlFallback === null) {
      htmlFallback = decodeTransferText(body, cte, ct.charset);
    }
  }
  if (htmlFallback !== null) return { text: htmlFallback, isHtml: true };
  return { text: '', isHtml: false };
}

export function extractPlainTextBody(
  rawBody: string,
  contentTypeHeader: string | undefined,
  transferEncoding: string | undefined,
  maxChars = DEFAULT_EXCERPT_CHARS,
): { text: string; truncated: boolean } {
  const ct = parseContentType(contentTypeHeader);
  let text = '';
  let isHtml = ct.mime === 'text/html';

  if (ct.mime.startsWith('multipart/') && ct.boundary) {
    const extracted = extractFromMultipart(rawBody, ct.boundary);
    text = extracted.text;
    isHtml = extracted.isHtml;
  } else {
    text = decodeTransferText(rawBody, transferEncoding, ct.charset);
  }

  const normalized = normalizeText(isHtml ? stripHtml(text) : text);
  if (normalized.length <= maxChars) {
    return { text: normalized, truncated: false };
  }
  return { text: `${normalized.slice(0, maxChars).trimEnd()}…`, truncated: true };
}
