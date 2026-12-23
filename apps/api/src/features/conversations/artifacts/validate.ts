// Strong allowlist and magic-byte verification for `sandbox_run` outputs (#399 Phase 2).
// Rejects active/scriptable content (HTML, SVG, JS), executables (ELF, PE, Mach-O), and mismatching magic.
import path from 'node:path';
import type { SandboxAllowedArtifactMime, SandboxArtifactKind } from '@along/contracts';
import { detectImageMagic, validateImageHeader } from '../attachments/image.js';
import { openBoundedZip } from '../attachments/zip.js';

export interface ValidatedSandboxArtifact {
  filename: string;
  contentType: SandboxAllowedArtifactMime;
  kind: SandboxArtifactKind;
}

export type ArtifactRejectionReason =
  | 'disallowed_type'
  | 'magic_mismatch'
  | 'invalid_utf8'
  | 'symlink_or_special'
  | 'size_limit';

const EXT_TO_META = new Map<
  string,
  { contentType: SandboxAllowedArtifactMime; kind: SandboxArtifactKind }
>([
  ['.png', { contentType: 'image/png', kind: 'image' }],
  ['.jpg', { contentType: 'image/jpeg', kind: 'image' }],
  ['.jpeg', { contentType: 'image/jpeg', kind: 'image' }],
  ['.csv', { contentType: 'text/csv', kind: 'data' }],
  [
    '.xlsx',
    {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'spreadsheet',
    },
  ],
  [
    '.docx',
    {
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      kind: 'document',
    },
  ],
  ['.pdf', { contentType: 'application/pdf', kind: 'document' }],
  ['.json', { contentType: 'application/json', kind: 'data' }],
  ['.md', { contentType: 'text/markdown', kind: 'text' }],
  ['.txt', { contentType: 'text/plain', kind: 'text' }],
]);

const DISALLOWED_EXECUTABLE_MAGICS = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0x4d, 0x5a], // MZ / PE
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O universal / Java class
];

function sanitizeOutputFilename(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n\0\\/"<>|:*?]/gu, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 255) return null;
  return cleaned;
}

function isExecutableMagic(bytes: Uint8Array): boolean {
  return DISALLOWED_EXECUTABLE_MAGICS.some(
    (sig) => bytes.length >= sig.length && sig.every((byte, idx) => bytes[idx] === byte),
  );
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

function looksLikeActiveMarkup(text: string): boolean {
  const head = text.trimStart().slice(0, 512).toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<svg') ||
    head.includes('<script')
  );
}

export function validateSandboxArtifact(
  rawName: string,
  bytes: Buffer,
): { ok: true; meta: ValidatedSandboxArtifact } | { ok: false; reason: ArtifactRejectionReason } {
  const filename = sanitizeOutputFilename(rawName);
  if (!filename) return { ok: false, reason: 'disallowed_type' };
  const ext = path.extname(filename).toLowerCase();
  const target = EXT_TO_META.get(ext);
  if (!target) return { ok: false, reason: 'disallowed_type' };
  if (bytes.length === 0) return { ok: false, reason: 'size_limit' };
  if (isExecutableMagic(bytes)) return { ok: false, reason: 'disallowed_type' };

  if (target.contentType === 'image/png' || target.contentType === 'image/jpeg') {
    const detected = detectImageMagic(bytes);
    if (detected !== target.contentType) return { ok: false, reason: 'magic_mismatch' };
    try {
      validateImageHeader(bytes, target.contentType);
    } catch {
      return { ok: false, reason: 'magic_mismatch' };
    }
    return { ok: true, meta: { filename, ...target } };
  }

  if (target.contentType === 'application/pdf') {
    if (bytes.length < 5 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return { ok: false, reason: 'magic_mismatch' };
    }
    return { ok: true, meta: { filename, ...target } };
  }

  if (
    target.contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    target.contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    if (!isZipMagic(bytes)) return { ok: false, reason: 'magic_mismatch' };
    try {
      const archive = openBoundedZip(bytes);
      const hasContentTypes = archive.entries.has('[Content_Types].xml');
      const prefix = target.kind === 'spreadsheet' ? 'xl/' : 'word/';
      const hasCoreDir = [...archive.entries.keys()].some((key) => key.startsWith(prefix));
      if (!hasContentTypes || !hasCoreDir) return { ok: false, reason: 'magic_mismatch' };
    } catch {
      return { ok: false, reason: 'magic_mismatch' };
    }
    return { ok: true, meta: { filename, ...target } };
  }

  // Text-based allowlisted types: strict UTF-8, zero NUL bytes, no HTML/SVG sniffing payloads.
  if (bytes.includes(0)) return { ok: false, reason: 'invalid_utf8' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  }
  if (target.contentType === 'application/json') {
    try {
      JSON.parse(text);
    } catch {
      return { ok: false, reason: 'magic_mismatch' };
    }
  } else if (looksLikeActiveMarkup(text)) {
    return { ok: false, reason: 'disallowed_type' };
  }
  return { ok: true, meta: { filename, ...target } };
}
