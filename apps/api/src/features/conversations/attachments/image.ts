// Image magic-byte verification, header-only pixel-bomb protection, metadata
// stripping, and bounded model-payload normalization (<= 512 KiB).
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { ApplicationError } from '../../../platform/errors.js';
import {
  ATTACHMENT_IMAGE_MAX_EDGE,
  ATTACHMENT_IMAGE_MAX_PIXELS,
  ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES,
  ATTACHMENT_MAX_IMAGE_MODEL_BYTES,
  type SupportedImageMime,
} from './constants.js';

export interface ValidatedImageInfo {
  mediaType: SupportedImageMime;
  width: number;
  height: number;
}

export interface NormalizedModelImage {
  mediaType: SupportedImageMime;
  bytes: Buffer;
  width: number;
  height: number;
}

function invalidImage(message: string, reason: string): ApplicationError {
  return new ApplicationError(422, 'INVALID_ATTACHMENT', message, { reason });
}

export function detectImageMagic(bytes: Uint8Array): SupportedImageMime | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0;
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  // IHDR must be the first chunk right after the 8-byte PNG signature.
  if (bytes.length < 24) throw invalidImage('图片文件头损坏。', 'CORRUPT_PNG_HEADER');
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    throw invalidImage('PNG 缺少 IHDR 头。', 'CORRUPT_PNG_HEADER');
  }
  return { width: readUint32BE(bytes, 16), height: readUint32BE(bytes, 20) };
}

function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      throw invalidImage('JPEG 标记结构损坏。', 'CORRUPT_JPEG_HEADER');
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const length = readUint16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.length) {
      throw invalidImage('JPEG 分段长度异常。', 'CORRUPT_JPEG_HEADER');
    }
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (length < 7) throw invalidImage('JPEG 帧头长度不足。', 'CORRUPT_JPEG_HEADER');
      return {
        height: readUint16BE(bytes, offset + 3),
        width: readUint16BE(bytes, offset + 5),
      };
    }
    offset += length;
  }
  throw invalidImage('无法解析 JPEG 尺寸。', 'CORRUPT_JPEG_HEADER');
}

function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length < 30) throw invalidImage('WebP 文件头损坏。', 'CORRUPT_WEBP_HEADER');
  const fourcc = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (fourcc === 'VP8X') {
    const width = readUint24LE(bytes, 24) + 1;
    const height = readUint24LE(bytes, 27) + 1;
    return { width, height };
  }
  if (fourcc === 'VP8 ') {
    // Keyframe start code 9D 01 2A at byte 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      throw invalidImage('WebP VP8 帧头损坏。', 'CORRUPT_WEBP_HEADER');
    }
    const width = readUint16LE(bytes, 26) & 0x3fff;
    const height = readUint16LE(bytes, 28) & 0x3fff;
    return { width, height };
  }
  if (fourcc === 'VP8L') {
    if (bytes[20] !== 0x2f) throw invalidImage('WebP VP8L 帧头损坏。', 'CORRUPT_WEBP_HEADER');
    const bits = readUint32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw invalidImage('不支持的 WebP 编码格式。', 'CORRUPT_WEBP_HEADER');
}

/** Validate magic bytes, declared MIME match, and header dimensions BEFORE full decoding. */
export function validateImageHeader(
  bytes: Uint8Array,
  declaredContentType: string,
): ValidatedImageInfo {
  if (bytes.length === 0 || bytes.length > ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES) {
    throw invalidImage('图片大小超出安全限制。', 'IMAGE_SIZE_LIMIT');
  }
  const detected = detectImageMagic(bytes);
  if (!detected) {
    throw invalidImage(
      '仅支持 PNG、JPEG 或 WebP 图片，文件魔数校验未通过。',
      'IMAGE_MAGIC_INVALID',
    );
  }
  if (detected !== declaredContentType) {
    throw invalidImage('图片实际格式与声明类型不符。', 'IMAGE_MIME_MISMATCH');
  }
  const { width, height } =
    detected === 'image/png'
      ? parsePngDimensions(bytes)
      : detected === 'image/jpeg'
        ? parseJpegDimensions(bytes)
        : parseWebpDimensions(bytes);
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > ATTACHMENT_IMAGE_MAX_EDGE ||
    height > ATTACHMENT_IMAGE_MAX_EDGE ||
    width * height > ATTACHMENT_IMAGE_MAX_PIXELS
  ) {
    throw invalidImage('图片像素尺寸超出安全上限。', 'IMAGE_DIMENSIONS_EXCEEDED');
  }
  return { mediaType: detected, width, height };
}

/** Strip EXIF/text/comment chunks from PNG without re-encoding pixels. */
function stripPngMetadata(bytes: Buffer): Buffer {
  const safeChunks = new Set([
    'IHDR',
    'PLTE',
    'IDAT',
    'IEND',
    'tRNS',
    'gAMA',
    'cHRM',
    'sRGB',
    'iCCP',
  ]);
  const out: Buffer[] = [bytes.subarray(0, 8)];
  let offset = 8;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) throw invalidImage('PNG 数据块损坏。', 'CORRUPT_PNG_CHUNK');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (safeChunks.has(type)) {
      out.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  if (!sawIend) throw invalidImage('PNG 缺少 IEND 结束块。', 'CORRUPT_PNG_CHUNK');
  return Buffer.concat(out);
}

/** Strip APP1..APP15 (EXIF/XMP/IPTC) and COM segments from JPEG without re-encoding pixels. */
function stripJpegMetadata(bytes: Buffer): Buffer {
  const out: Buffer[] = [bytes.subarray(0, 2)];
  let offset = 2;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) throw invalidImage('JPEG 数据损坏。', 'CORRUPT_JPEG_DATA');
    const markerStart = offset;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++]!;
    if (marker === 0xda) {
      // SOS: rest of stream through EOI is entropy-coded scan data.
      out.push(bytes.subarray(markerStart));
      return Buffer.concat(out);
    }
    if (marker === 0xd9) {
      out.push(bytes.subarray(markerStart, offset));
      return Buffer.concat(out);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(bytes.subarray(markerStart, offset));
      continue;
    }
    if (offset + 2 > bytes.length) throw invalidImage('JPEG 分段损坏。', 'CORRUPT_JPEG_DATA');
    const length = readUint16BE(bytes, offset);
    const segEnd = offset + length;
    if (length < 2 || segEnd > bytes.length) {
      throw invalidImage('JPEG 分段长度越界。', 'CORRUPT_JPEG_DATA');
    }
    // Drop APP1..APP15 (0xE1..0xEF, containing EXIF/XMP/Adobe/ICC metadata) and COM (0xFE).
    const drop = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!drop) out.push(bytes.subarray(markerStart, segEnd));
    offset = segEnd;
  }
  throw invalidImage('JPEG 缺少结束标记。', 'CORRUPT_JPEG_DATA');
}

/** Strip EXIF/XMP metadata chunks from WebP RIFF container. */
function stripWebpMetadata(bytes: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let offset = 12;
  let hasVp8x = false;
  while (offset + 8 <= bytes.length) {
    const fourcc = bytes.toString('ascii', offset, offset + 4);
    const size = readUint32LE(bytes, offset + 4);
    const padded = size + (size % 2);
    const end = offset + 8 + padded;
    if (offset + 8 + size > bytes.length)
      throw invalidImage('WebP 块长度越界。', 'CORRUPT_WEBP_DATA');
    if (fourcc !== 'EXIF' && fourcc !== 'XMP ') {
      const slice = Buffer.from(bytes.subarray(offset, Math.min(end, bytes.length)));
      if (fourcc === 'VP8X' && slice.length >= 12) {
        hasVp8x = true;
        // Clear EXIF (bit 3) and XMP (bit 2) flags in VP8X header byte 8.
        slice[8] = slice[8]! & ~(0x08 | 0x04);
      }
      if (size % 2 === 1 && slice.length === 8 + size) {
        chunks.push(Buffer.concat([slice, Buffer.from([0])]));
      } else {
        chunks.push(slice);
      }
    }
    offset = end;
  }
  if (!chunks.length) throw invalidImage('WebP 缺少图像数据。', 'CORRUPT_WEBP_DATA');
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  void hasVp8x;
  return Buffer.concat([header, body]);
}

/** Downscale RGBA bitmap using area/bilinear sampling to fit within maxEdge. */
function downscaleRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  maxEdge: number,
): { data: Uint8Array; width: number; height: number } {
  const longest = Math.max(srcW, srcH);
  if (longest <= maxEdge) return { data: src, width: srcW, height: srcH };
  const scale = maxEdge / longest;
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const dst = new Uint8Array(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * yRatio));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * xRatio));
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      dst[di] = src[si]!;
      dst[di + 1] = src[si + 1]!;
      dst[di + 2] = src[si + 2]!;
      dst[di + 3] = src[si + 3]!;
    }
  }
  return { data: dst, width: dstW, height: dstH };
}

/**
 * Validate, strip EXIF/metadata, and normalize an image to <= 512 KiB for model dispatch.
 * Never persists output to Postgres; returned bytes live strictly in memory for the turn.
 */
export function normalizeImageForModel(
  bytes: Buffer,
  declaredContentType: string,
): NormalizedModelImage {
  const info = validateImageHeader(bytes, declaredContentType);
  const stripped =
    info.mediaType === 'image/png'
      ? stripPngMetadata(bytes)
      : info.mediaType === 'image/jpeg'
        ? stripJpegMetadata(bytes)
        : stripWebpMetadata(bytes);

  if (stripped.length <= ATTACHMENT_MAX_IMAGE_MODEL_BYTES) {
    return {
      mediaType: info.mediaType,
      bytes: stripped,
      width: info.width,
      height: info.height,
    };
  }

  // Re-encode oversized PNG/JPEG by bounded downscaling + JPEG compression.
  if (info.mediaType === 'image/webp') {
    throw invalidImage(
      'WebP 图片去除元数据后仍超过 512 KiB 送模上限，请压缩或转为 PNG/JPEG 后重试。',
      'IMAGE_PAYLOAD_TOO_LARGE',
    );
  }

  let rgba: Uint8Array;
  let width = info.width;
  let height = info.height;
  try {
    if (info.mediaType === 'image/png') {
      const decoded = PNG.sync.read(stripped);
      rgba = decoded.data;
      width = decoded.width;
      height = decoded.height;
    } else {
      const decoded = jpeg.decode(stripped, {
        useTArray: true,
        formatAsRGBA: true,
        maxResolutionInMP: 34,
        maxMemoryUsageInMB: 256,
      });
      rgba = decoded.data;
      width = decoded.width;
      height = decoded.height;
    }
  } catch {
    throw invalidImage('图片解码失败，无法规范化压缩。', 'IMAGE_DECODE_FAILED');
  }

  const attempts: ReadonlyArray<{ maxEdge: number; quality: number }> = [
    { maxEdge: 2048, quality: 82 },
    { maxEdge: 1536, quality: 72 },
    { maxEdge: 1280, quality: 62 },
    { maxEdge: 1024, quality: 52 },
    { maxEdge: 768, quality: 45 },
  ];
  for (const { maxEdge, quality } of attempts) {
    const resized = downscaleRgba(rgba, width, height, maxEdge);
    const encoded = jpeg.encode(
      { data: resized.data, width: resized.width, height: resized.height },
      quality,
    );
    if (encoded.data.length <= ATTACHMENT_MAX_IMAGE_MODEL_BYTES) {
      return {
        mediaType: 'image/jpeg',
        bytes: Buffer.from(encoded.data),
        width: resized.width,
        height: resized.height,
      };
    }
  }
  throw invalidImage('图片压缩后仍超过 512 KiB 送模上限。', 'IMAGE_PAYLOAD_TOO_LARGE');
}
