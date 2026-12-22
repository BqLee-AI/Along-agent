// Bounded pure-TypeScript ZIP archive reader with deterministic Zip Bomb protection.
// Uses node:zlib.inflateRawSync(..., { maxOutputLength }) so a deceptive header cannot
// cause unbounded memory allocation before rejection.
import { inflateRawSync } from 'node:zlib';
import {
  ATTACHMENT_ZIP_MAX_ENTRIES,
  ATTACHMENT_ZIP_MAX_ENTRY_UNCOMPRESSED_BYTES,
  ATTACHMENT_ZIP_MAX_RATIO,
  ATTACHMENT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES,
  ATTACHMENT_ZIP_RATIO_FLOOR_BYTES,
} from './constants.js';

export class ZipSecurityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export interface BoundedZipArchive {
  entries: ReadonlyMap<string, ZipEntryMeta>;
  readEntry(name: string): Buffer;
  readText(name: string): string;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export function hasZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

function normalizeEntryName(raw: string): string {
  const normalized = raw.replace(/\\/gu, '/').replace(/^\/+/u, '');
  if (
    !normalized ||
    normalized.includes('\0') ||
    normalized.split('/').some((part) => part === '..')
  ) {
    throw new ZipSecurityError('ZIP_INVALID_PATH', '压缩包包含非法路径。');
  }
  return normalized;
}

function assertRatioSafe(compressed: number, uncompressed: number): void {
  if (uncompressed <= ATTACHMENT_ZIP_RATIO_FLOOR_BYTES) return;
  if (compressed <= 0 || uncompressed / compressed > ATTACHMENT_ZIP_MAX_RATIO) {
    throw new ZipSecurityError('ZIP_BOMB_DETECTED', '压缩包展开比超过安全上限。');
  }
}

export function openBoundedZip(buffer: Buffer): BoundedZipArchive {
  if (!hasZipMagic(buffer)) {
    throw new ZipSecurityError('ZIP_MAGIC_INVALID', '文件魔数不是合法 ZIP/OOXML 包。');
  }
  // Locate End of Central Directory (up to 65557 bytes from end).
  const minEocd = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocd; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new ZipSecurityError('ZIP_CORRUPT', '压缩包缺少中央目录结束记录。');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries > ATTACHMENT_ZIP_MAX_ENTRIES) {
    throw new ZipSecurityError('ZIP_TOO_MANY_ENTRIES', '压缩包条目数量超出安全上限。');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipSecurityError('ZIP_CORRUPT', '压缩包中央目录越界。');
  }

  const entries = new Map<string, ZipEntryMeta>();
  let declaredTotal = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize || buffer.readUInt32LE(pos) !== CD_SIG) {
      throw new ZipSecurityError('ZIP_CORRUPT', '压缩包中央目录项损坏。');
    }
    const compressionMethod = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    const nextPos = nameEnd + extraLen + commentLen;
    if (nextPos > cdOffset + cdSize) {
      throw new ZipSecurityError('ZIP_CORRUPT', '压缩包条目头越界。');
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new ZipSecurityError('ZIP_UNSUPPORTED_ZIP64', '不支持超大 ZIP64 文档。');
    }
    if (uncompressedSize > ATTACHMENT_ZIP_MAX_ENTRY_UNCOMPRESSED_BYTES) {
      throw new ZipSecurityError('ZIP_BOMB_DETECTED', '单文件解压体积超过安全上限。');
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > ATTACHMENT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipSecurityError('ZIP_BOMB_DETECTED', '压缩包总解压体积超过安全上限。');
    }
    assertRatioSafe(compressedSize, uncompressedSize);

    const rawName = buffer.toString('utf8', pos + 46, nameEnd);
    if (!rawName.endsWith('/')) {
      const name = normalizeEntryName(rawName);
      if (entries.has(name)) {
        throw new ZipSecurityError('ZIP_DUPLICATE_ENTRY', '压缩包包含重复条目。');
      }
      entries.set(name, {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
    pos = nextPos;
  }

  let actualTotalExpanded = 0;
  const cache = new Map<string, Buffer>();

  function readEntry(name: string): Buffer {
    const key = normalizeEntryName(name);
    const cached = cache.get(key);
    if (cached) return cached;
    const meta = entries.get(key);
    if (!meta) throw new ZipSecurityError('ZIP_ENTRY_NOT_FOUND', `缺少文档内部条目：${key}`);
    const off = meta.localHeaderOffset;
    if (off + 30 > buffer.length || buffer.readUInt32LE(off) !== LFH_SIG) {
      throw new ZipSecurityError('ZIP_CORRUPT', '压缩包本地文件头损坏。');
    }
    const localNameLen = buffer.readUInt16LE(off + 26);
    const localExtraLen = buffer.readUInt16LE(off + 28);
    const dataStart = off + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + meta.compressedSize;
    if (dataEnd > buffer.length) {
      throw new ZipSecurityError('ZIP_CORRUPT', '压缩包数据段越界。');
    }
    const slice = buffer.subarray(dataStart, dataEnd);
    const remainingBudget = Math.min(
      ATTACHMENT_ZIP_MAX_ENTRY_UNCOMPRESSED_BYTES,
      ATTACHMENT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES - actualTotalExpanded,
    );
    if (remainingBudget < 0) {
      throw new ZipSecurityError('ZIP_BOMB_DETECTED', '压缩包总解压体积超出安全预算。');
    }

    let expanded: Buffer;
    if (meta.compressionMethod === 0) {
      if (slice.length > remainingBudget) {
        throw new ZipSecurityError('ZIP_BOMB_DETECTED', '压缩包解压体积超限。');
      }
      expanded = Buffer.from(slice);
    } else if (meta.compressionMethod === 8) {
      try {
        // Hard kernel-enforced output cap prevents deceptive-header Zip Bomb OOM.
        expanded = inflateRawSync(slice, { maxOutputLength: remainingBudget });
      } catch {
        throw new ZipSecurityError('ZIP_BOMB_DETECTED', '压缩包解压失败或触发安全展开上限。');
      }
    } else {
      throw new ZipSecurityError('ZIP_UNSUPPORTED_METHOD', '压缩包使用了不支持的压缩算法。');
    }

    assertRatioSafe(meta.compressedSize, expanded.length);
    actualTotalExpanded += expanded.length;
    if (actualTotalExpanded > ATTACHMENT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipSecurityError('ZIP_BOMB_DETECTED', '压缩包累计解压体积超过安全上限。');
    }
    cache.set(key, expanded);
    return expanded;
  }

  function readText(name: string): string {
    return new TextDecoder('utf-8', { fatal: true }).decode(readEntry(name));
  }

  return { entries, readEntry, readText };
}
