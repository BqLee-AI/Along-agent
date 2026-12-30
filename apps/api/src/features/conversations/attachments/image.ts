// Image magic-byte verification, header-only pixel-bomb protection, metadata
// stripping, and bounded model-payload normalization (<= 512 KiB) via sharp.
import {
  ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES,
  ATTACHMENT_MAX_IMAGE_MODEL_BYTES,
  type SupportedImageMime,
} from '@along/contracts';
import sharp from 'sharp';
import { ApplicationError } from '../../../platform/errors.js';
import { ATTACHMENT_IMAGE_MAX_EDGE, ATTACHMENT_IMAGE_MAX_PIXELS } from './constants.js';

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

const DOWNSCALE_ATTEMPTS: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 2048, quality: 82 },
  { maxEdge: 1536, quality: 72 },
  { maxEdge: 1280, quality: 62 },
  { maxEdge: 1024, quality: 52 },
  { maxEdge: 768, quality: 45 },
];

/**
 * Validate, strip EXIF/XMP/IPTC metadata, and normalize PNG/JPEG/WebP to <= 512 KiB
 * for model dispatch. Never persists output to Postgres; returned bytes live in memory.
 */
export async function normalizeImageForModel(
  bytes: Buffer,
  declaredContentType: string,
): Promise<NormalizedModelImage> {
  const info = validateImageHeader(bytes, declaredContentType);
  const sharpOpts = { limitInputPixels: ATTACHMENT_IMAGE_MAX_PIXELS, failOn: 'error' as const };

  try {
    // Re-encode once in the original format without `.keepMetadata()`, stripping all
    // EXIF/XMP/IPTC/text chunks while honoring EXIF orientation via `.rotate()`.
    const base = sharp(bytes, sharpOpts).rotate();
    const sameFormat =
      info.mediaType === 'image/png'
        ? await base.png().toBuffer({ resolveWithObject: true })
        : info.mediaType === 'image/jpeg'
          ? await base.jpeg({ quality: 88 }).toBuffer({ resolveWithObject: true })
          : await base.webp({ quality: 88 }).toBuffer({ resolveWithObject: true });

    if (sameFormat.data.length <= ATTACHMENT_MAX_IMAGE_MODEL_BYTES) {
      return {
        mediaType: info.mediaType,
        bytes: sameFormat.data,
        width: sameFormat.info.width,
        height: sameFormat.info.height,
      };
    }

    // Re-encode oversized PNG/JPEG/WebP by bounded downscaling + JPEG compression.
    for (const { maxEdge, quality } of DOWNSCALE_ATTEMPTS) {
      const encoded = await sharp(bytes, sharpOpts)
        .rotate()
        .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer({ resolveWithObject: true });
      if (encoded.data.length <= ATTACHMENT_MAX_IMAGE_MODEL_BYTES) {
        return {
          mediaType: 'image/jpeg',
          bytes: encoded.data,
          width: encoded.info.width,
          height: encoded.info.height,
        };
      }
    }
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw invalidImage('图片解码失败，无法规范化压缩。', 'IMAGE_DECODE_FAILED');
  }

  throw invalidImage('图片压缩后仍超过 512 KiB 送模上限。', 'IMAGE_PAYLOAD_TOO_LARGE');
}
