import {
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_IMAGE_MODEL_BYTES,
  ATTACHMENT_MAX_IMAGES,
  ATTACHMENT_SLICE_MAX_BYTES,
  ATTACHMENT_SUMMARY_DOC_MAX_BYTES,
  ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES,
  type AttachmentKind,
  type DocumentAttachmentKind,
} from '@along/contracts';

export {
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_IMAGE_MODEL_BYTES,
  ATTACHMENT_MAX_IMAGES,
  ATTACHMENT_SLICE_MAX_BYTES,
  ATTACHMENT_SUMMARY_DOC_MAX_BYTES,
  ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES,
};

export const ATTACHMENT_IMAGE_MAX_EDGE = 8192;
export const ATTACHMENT_IMAGE_MAX_PIXELS = 33_554_432;
export const ATTACHMENT_PDF_MAX_PAGES = 200;
export const ATTACHMENT_PARSE_TIMEOUT_MS = 10_000;
export const ATTACHMENT_PARSE_MAX_CONCURRENCY = 4;

export const ATTACHMENT_ZIP_MAX_ENTRIES = 512;
export const ATTACHMENT_ZIP_MAX_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
export const ATTACHMENT_ZIP_MAX_TOTAL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const ATTACHMENT_ZIP_MAX_RATIO = 100;
/** Allow small valid XML entries (<= 64 KiB) to compress heavily without false positives. */
export const ATTACHMENT_ZIP_RATIO_FLOOR_BYTES = 64 * 1024;

export const ATTACHMENT_XML_MAX_DEPTH = 64;
export const ATTACHMENT_XML_MAX_NODES = 250_000;

export const ATTACHMENT_CSV_MAX_ROWS = 50_000;
export const ATTACHMENT_CSV_MAX_COLUMNS = 256;
export const ATTACHMENT_XLSX_MAX_SHEETS = 64;
export const ATTACHMENT_XLSX_MAX_ROWS_PER_SHEET = 50_000;

export function isDocumentAttachmentKind(kind: AttachmentKind): kind is DocumentAttachmentKind {
  return kind === 'pdf' || kind === 'xlsx' || kind === 'docx' || kind === 'csv';
}
