// Multimodal chat attachment & bounded document slice contracts (#399 Phase 1).
// Postgres, R3 freezes, and v4 snapshots store only immutable metadata and bounded
// document previews — never raw image bytes or image base64.
import { z } from 'zod';

export const ATTACHMENT_MAX_COUNT = 5;
export const ATTACHMENT_MAX_IMAGES = 4;
export const ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_DOC_MAX_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_MAX_IMAGE_MODEL_BYTES = 512 * 1024;
export const ATTACHMENT_IMAGE_ESTIMATED_TOKENS = 1500;
export const ATTACHMENT_SLICE_MAX_BYTES = 16384;
export const ATTACHMENT_SLICE_MIN_LIMIT_BYTES = 1024;
export const ATTACHMENT_SUMMARY_DOC_MAX_BYTES = 4096;
export const ATTACHMENT_SUMMARY_TOTAL_MAX_BYTES = 12288;
export const ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_COUNT = 16;
export const ATTACHMENT_SUMMARY_HEADER_PREVIEW_MAX_BYTES = 64;

const uuid = z.string().uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const safe = z.number().int().nonnegative().safe();
const positive = z.number().int().positive().safe();
const utf8 = new TextEncoder();
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const boundedUtf8 = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !unpairedSurrogate.test(value) && utf8.encode(value).byteLength <= max, {
      message: `expected at most ${max} UTF-8 bytes of Unicode text`,
    });

const AttachmentKindSchema = z.enum(['image', 'pdf', 'xlsx', 'docx', 'csv']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const DocumentAttachmentKindSchema = z.enum(['pdf', 'xlsx', 'docx', 'csv']);
export type DocumentAttachmentKind = z.infer<typeof DocumentAttachmentKindSchema>;

export const CHAT_ATTACHMENT_FORMATS = {
  'image/png': { kind: 'image', extensions: ['.png'] },
  'image/jpeg': { kind: 'image', extensions: ['.jpg', '.jpeg'] },
  'image/webp': { kind: 'image', extensions: ['.webp'] },
  'application/pdf': { kind: 'pdf', extensions: ['.pdf'] },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': {
    kind: 'xlsx',
    extensions: ['.xlsx'],
  },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    kind: 'docx',
    extensions: ['.docx'],
  },
  'text/csv': { kind: 'csv', extensions: ['.csv'] },
} as const satisfies Record<string, { kind: AttachmentKind; extensions: readonly string[] }>;

type ChatAttachmentMime = keyof typeof CHAT_ATTACHMENT_FORMATS;
export type SupportedImageMime = {
  [Mime in ChatAttachmentMime]: (typeof CHAT_ATTACHMENT_FORMATS)[Mime]['kind'] extends 'image'
    ? Mime
    : never;
}[ChatAttachmentMime];

export function classifyAttachmentMime(contentType: string): AttachmentKind | null {
  return Object.hasOwn(CHAT_ATTACHMENT_FORMATS, contentType)
    ? CHAT_ATTACHMENT_FORMATS[contentType as ChatAttachmentMime].kind
    : null;
}

export function chatAttachmentUploadMaxBytes(kind: AttachmentKind): number {
  return kind === 'image' ? ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES : ATTACHMENT_DOC_MAX_BYTES;
}

const storageOnlyUploadMimes = {
  'image/gif': true,
  'text/plain': true,
  'text/markdown': true,
  'application/json': true,
  'application/zip': true,
  'application/octet-stream': true,
  'audio/mpeg': true,
  'audio/wav': true,
  'video/mp4': true,
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': true,
};

export function isStorageUploadMime(contentType: string): boolean {
  return (
    Object.hasOwn(CHAT_ATTACHMENT_FORMATS, contentType) ||
    Object.hasOwn(storageOnlyUploadMimes, contentType)
  );
}

const AttachmentParseStatusSchema = z.enum([
  'ready',
  'no_extractable_text',
  'failed',
  'not_applicable',
]);
export type AttachmentParseStatus = z.infer<typeof AttachmentParseStatusSchema>;

const AttachmentSheetSummarySchema = z
  .object({
    name: boundedUtf8(256),
    rows: safe,
    columns: safe,
    headers: z.array(boundedUtf8(256)).max(128).optional(),
  })
  .strict();
export type AttachmentSheetSummary = z.infer<typeof AttachmentSheetSummarySchema>;

export const AttachmentExtractedMetaSchema = z
  .object({
    width: positive.optional(),
    height: positive.optional(),
    page_count: safe.optional(),
    sheet_count: safe.optional(),
    sheets: z.array(AttachmentSheetSummarySchema).max(64).optional(),
    row_count: safe.optional(),
    column_count: safe.optional(),
    headers: z.array(boundedUtf8(256)).max(128).optional(),
    char_count: safe.optional(),
    byte_count: safe.optional(),
    truncated: z.boolean().optional(),
    summary_preview: boundedUtf8(ATTACHMENT_SUMMARY_DOC_MAX_BYTES).optional(),
    coverage_note: boundedUtf8(512).optional(),
    error_code: z.string().min(1).max(64).optional(),
  })
  .strict();
export type AttachmentExtractedMeta = z.infer<typeof AttachmentExtractedMetaSchema>;

/** Safe public DTO returned in conversation message history (never exposes storage_key or base64). */
export const MessageAttachmentViewSchema = z
  .object({
    attachment_id: uuid,
    filename: z.string().min(1).max(255),
    content_type: z.string().min(1).max(200),
    byte_size: safe,
    sha256,
    kind: AttachmentKindSchema,
    parse_status: AttachmentParseStatusSchema,
    width: positive.optional(),
    height: positive.optional(),
    page_count: safe.optional(),
    sheet_count: safe.optional(),
    sheet_names: z.array(boundedUtf8(256)).max(64).optional(),
    row_count: safe.optional(),
    truncated: z.boolean().optional(),
    error_code: z.string().min(1).max(64).optional(),
  })
  .strict();
export type MessageAttachmentView = z.infer<typeof MessageAttachmentViewSchema>;

/** Current-turn frozen attachment reference in R3 context (by reference only; zero image base64). */
export const R3InputAttachmentSchema = z
  .object({
    attachment_id: uuid,
    object_id: uuid,
    filename: z.string().min(1).max(255),
    content_type: z.string().min(1).max(200),
    byte_size: safe,
    sha256,
    kind: AttachmentKindSchema,
    parse_status: AttachmentParseStatusSchema,
    extracted_meta: AttachmentExtractedMetaSchema,
  })
  .strict();
export type R3InputAttachment = z.infer<typeof R3InputAttachmentSchema>;

/** Degraded historical-turn attachment metadata in R3 context (no object_id, no image bytes). */
export const R3HistoryAttachmentSchema = z
  .object({
    attachment_id: uuid,
    filename: z.string().min(1).max(255),
    content_type: z.string().min(1).max(200),
    byte_size: safe,
    sha256,
    kind: AttachmentKindSchema,
    parse_status: AttachmentParseStatusSchema,
  })
  .strict();
export type R3HistoryAttachment = z.infer<typeof R3HistoryAttachmentSchema>;

export const ReadAttachmentSliceInputSchema = z
  .object({
    attachment_id: uuid,
    page_start: positive.optional(),
    page_end: positive.optional(),
    sheet: z.string().min(1).max(256).optional(),
    row_start: positive.optional(),
    row_end: positive.optional(),
    offset: safe.optional(),
    limit_bytes: positive
      .min(ATTACHMENT_SLICE_MIN_LIMIT_BYTES)
      .max(ATTACHMENT_SLICE_MAX_BYTES)
      .optional(),
  })
  .strict()
  .refine(
    (v) => v.page_start === undefined || v.page_end === undefined || v.page_end >= v.page_start,
    {
      message: 'page_end must be >= page_start',
    },
  )
  .refine((v) => v.row_start === undefined || v.row_end === undefined || v.row_end >= v.row_start, {
    message: 'row_end must be >= row_start',
  });
export type ReadAttachmentSliceInput = z.infer<typeof ReadAttachmentSliceInputSchema>;

export const AttachmentSliceCoverageSchema = z.discriminatedUnion('unit', [
  z
    .object({
      unit: z.literal('pages'),
      page_start: positive,
      page_end: positive,
      total_pages: safe,
    })
    .strict(),
  z
    .object({
      unit: z.literal('rows'),
      sheet: boundedUtf8(256).optional(),
      row_start: positive,
      row_end: safe,
      total_rows: safe,
    })
    .strict(),
  z
    .object({
      unit: z.literal('utf8_bytes'),
      sheet: boundedUtf8(256).optional(),
      offset: safe,
      end: safe,
      total_bytes: safe,
    })
    .strict(),
  z.object({ unit: z.literal('none') }).strict(),
]);

/**
 * Canonical UTF-8 byte length of an accepted `read_attachment_slice` tool result.
 * Shared by slice generation, schema validation, and `accept.ts` so envelope overhead
 * and JSON string escaping can never cause a generated slice to fail acceptance.
 */
export function attachmentSliceResultBytes(payload: {
  kind: 'attachment_slice';
  [key: string]: unknown;
}): number {
  return utf8.encode(JSON.stringify({ status: 'ok', result: payload })).byteLength;
}

/**
 * Build the exact model-facing first-turn attachment summary envelope used by both
 * admission total-budget enforcement and runtime prompt assembly.
 */
export function buildModelAttachmentsPayload(
  attachments: ReadonlyArray<{
    attachment_id: string;
    filename: string;
    kind: AttachmentKind;
    content_type: string;
    byte_size: number;
    sha256: string;
    parse_status: AttachmentParseStatus;
    extracted_meta: AttachmentExtractedMeta;
  }>,
) {
  return {
    untrusted_source: 'user_attachment' as const,
    attachments: attachments.map((att) => ({
      attachment_id: att.attachment_id,
      filename: att.filename,
      kind: att.kind,
      content_type: att.content_type,
      byte_size: att.byte_size,
      sha256: att.sha256,
      parse_status: att.parse_status,
      ...(att.kind === 'image'
        ? {
            width: att.extracted_meta.width,
            height: att.extracted_meta.height,
          }
        : att.extracted_meta),
    })),
  };
}

export const AttachmentSlicePayloadSchema = z
  .object({
    kind: z.literal('attachment_slice'),
    attachment_id: uuid,
    sha256,
    document_kind: DocumentAttachmentKindSchema,
    parse_status: z.enum(['ready', 'no_extractable_text']),
    coverage: AttachmentSliceCoverageSchema,
    content: boundedUtf8(ATTACHMENT_SLICE_MAX_BYTES),
    content_total: safe,
    has_more: z.boolean(),
    untrusted_source: z.literal('user_attachment'),
    note: boundedUtf8(512).optional(),
  })
  .strict()
  .refine((payload) => attachmentSliceResultBytes(payload) <= ATTACHMENT_SLICE_MAX_BYTES, {
    message: `attachment_slice accepted result exceeds ${ATTACHMENT_SLICE_MAX_BYTES} UTF-8 bytes`,
  });
export type AttachmentSlicePayload = z.infer<typeof AttachmentSlicePayloadSchema>;
