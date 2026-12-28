// Attachment orchestration: pre-admission validation & document parsing (outside DB locks),
// owner-only download with safe headers, on-demand in-memory image assembly, and bounded slicing.
import type { Pool, PoolClient } from 'pg';
import type {
  AttachmentExtractedMeta,
  AttachmentKind,
  AttachmentParseStatus,
  AttachmentSlicePayload,
  ReadAttachmentSliceInput,
} from '@along/contracts';
import { withOwnerRead } from '../../../db/transaction.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  notReady,
  validationError,
} from '../../../platform/errors.js';
import { isActiveOwner } from '../../identity/public.js';
import {
  readStoredBytes,
  readUnboundAttachmentObjects,
  storageEnabled,
  type ClaimedAttachmentObject,
} from '../../storage/public.js';
import {
  ATTACHMENT_DOC_MAX_BYTES,
  ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_IMAGES,
  classifyAttachmentMime,
  isDocumentAttachmentKind,
  type SupportedImageMime,
} from './constants.js';
import { normalizeImageForModel, validateImageHeader } from './image.js';
import { boundAdmissionSummaryDtos, sliceParsedDocument } from './parse-document.js';
import { parseDocumentInWorker } from './worker-runner.js';
import {
  findBoundMessageAttachment,
  findRunBoundAttachment,
  type NewMessageAttachment,
} from './repository.js';

export interface PreparedAttachment {
  objectId: string;
  sha256: string;
  byteSize: number;
  filename: string;
  contentType: string;
  kind: AttachmentKind;
  parseStatus: AttachmentParseStatus;
  extractedMeta: AttachmentExtractedMeta;
}

/**
 * Inspect committed unbound attachment objects outside any write transaction so S3 IO
 * and document parsing never hold database row locks. Any security violation (magic
 * mismatch, pixel bomb, Zip Bomb, XXE) rejects immediately with 422.
 */
export async function prepareAttachmentsForAdmission(
  pool: Pool,
  ownerId: string,
  attachmentIds: readonly string[],
): Promise<Map<string, PreparedAttachment>> {
  if (!storageEnabled()) throw notReady('object storage unavailable');
  const objects = await withOwnerRead(pool, ownerId, (client) =>
    readUnboundAttachmentObjects(client, ownerId, attachmentIds),
  );
  // If any object is missing/foreign/already-bound, let the admission transaction's
  // atomic claimAttachmentObjects reject after idempotency replay checks run.
  if (objects.length !== attachmentIds.length) return new Map();

  if (objects.length > ATTACHMENT_MAX_COUNT) {
    throw validationError(`单条消息最多添加 ${ATTACHMENT_MAX_COUNT} 个附件。`);
  }

  // Pre-validate ALL attachment metadata (MIME, byte_size, counts) BEFORE downloading any
  // object bytes from S3 so an oversized (e.g. 1 GiB) object is rejected with zero storage IO.
  let imageCount = 0;
  const classified: Array<{ obj: (typeof objects)[number]; kind: AttachmentKind }> = [];
  for (const obj of objects) {
    const kind = classifyAttachmentMime(obj.content_type);
    if (!kind) {
      throw new ApplicationError(422, 'INVALID_ATTACHMENT', '不支持的聊天附件类型。', {
        reason: 'UNSUPPORTED_ATTACHMENT_MIME',
      });
    }
    const maxBytes =
      kind === 'image' ? ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES : ATTACHMENT_DOC_MAX_BYTES;
    if (!Number.isSafeInteger(obj.byte_size) || obj.byte_size < 1 || obj.byte_size > maxBytes) {
      throw new ApplicationError(
        422,
        'INVALID_ATTACHMENT',
        `附件大小须在 1 字节至 ${Math.round(maxBytes / (1024 * 1024))} MiB 之间。`,
        { reason: kind === 'image' ? 'IMAGE_SIZE_LIMIT' : 'DOC_SIZE_LIMIT' },
      );
    }
    if (kind === 'image') imageCount++;
    classified.push({ obj, kind });
  }
  if (imageCount > ATTACHMENT_MAX_IMAGES) {
    throw validationError(`单条消息最多附带 ${ATTACHMENT_MAX_IMAGES} 张图片。`);
  }

  const prepared: PreparedAttachment[] = [];
  for (const { obj, kind } of classified) {
    const bytes = await readStoredBytes(
      {
        status: 'committed',
        storage_key: obj.storage_key,
        sha256: obj.sha256,
        byte_size: String(obj.byte_size),
      },
      { version_sha256: obj.sha256, byte_size: String(obj.byte_size) },
    );
    const filename = (obj.original_filename?.trim() || `${obj.id}`).slice(0, 255);

    if (kind === 'image') {
      const info = validateImageHeader(bytes, obj.content_type);
      // Verify bounded normalization succeeds before admitting so oversized/corrupt images fail fast.
      await normalizeImageForModel(bytes, obj.content_type);
      prepared.push({
        objectId: obj.id,
        sha256: obj.sha256,
        byteSize: obj.byte_size,
        filename,
        contentType: obj.content_type,
        kind: 'image',
        parseStatus: 'not_applicable',
        extractedMeta: { width: info.width, height: info.height },
      });
    } else {
      const parsed = await parseDocumentInWorker(kind, bytes);
      if (parsed.parseStatus === 'failed' && parsed.securityViolation) {
        throw new ApplicationError(422, 'INVALID_ATTACHMENT', '附件未通过安全校验，已拒绝接纳。', {
          reason: parsed.errorCode,
        });
      }
      prepared.push({
        objectId: obj.id,
        sha256: obj.sha256,
        byteSize: obj.byte_size,
        filename,
        contentType: obj.content_type,
        kind,
        parseStatus: parsed.parseStatus,
        extractedMeta: parsed.meta,
      });
    }
  }

  // Enforce the 12 KiB total budget across the COMPLETE model-facing attachment DTO
  // (using a 36-char UUID placeholder for attachment_id before DB insert).
  boundAdmissionSummaryDtos(
    prepared.map((item) => ({
      attachment_id: item.objectId,
      filename: item.filename,
      kind: item.kind,
      content_type: item.contentType,
      byte_size: item.byteSize,
      sha256: item.sha256,
      parse_status: item.parseStatus,
      extracted_meta: item.extractedMeta,
    })),
  );
  return new Map(prepared.map((item) => [item.objectId, item]));
}

export function materializeClaimedAttachments(
  claimed: readonly ClaimedAttachmentObject[],
  prepared: ReadonlyMap<string, PreparedAttachment>,
): NewMessageAttachment[] {
  const result: NewMessageAttachment[] = [];
  for (let position = 0; position < claimed.length; position++) {
    const obj = claimed[position]!;
    const item = prepared.get(obj.id);
    if (!item || item.sha256 !== obj.sha256 || item.byteSize !== obj.byte_size) {
      throw new ApplicationError(409, 'STATE_CONFLICT', '附件预校验状态已变化，请重试。');
    }
    result.push({
      objectId: obj.id,
      position,
      filename: item.filename,
      contentType: item.contentType,
      byteSize: item.byteSize,
      sha256: item.sha256,
      kind: item.kind,
      parseStatus: item.parseStatus,
      extractedMeta: item.extractedMeta,
    });
  }
  return result;
}

/** Sanitize filename for ASCII Content-Disposition fallback and RFC 5987 UTF-8 encoding. */
export function buildAttachmentContentDisposition(filename: string): string {
  const cleaned = filename.replace(/[\r\n\0\\/"<>|:*?]/gu, '_').trim() || 'attachment';
  const ascii = cleaned.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\;]/gu, '_') || 'attachment';
  const encoded = encodeURIComponent(cleaned).replace(
    /['()*]/gu,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function downloadMessageAttachment(
  pool: Pool,
  args: {
    ownerId: string;
    conversationId: string;
    messageId: string;
    attachmentId: string;
  },
): Promise<{
  bytes: Buffer;
  contentType: string;
  contentDisposition: string;
  sha256: string;
}> {
  if (!storageEnabled()) throw notReady('object storage unavailable');
  const row = await withOwnerRead(pool, args.ownerId, async (client) => {
    if (!(await isActiveOwner(client, args.ownerId)))
      throw forbidden('owner authorization revoked');
    return findBoundMessageAttachment(client, args);
  });
  if (!row) throw notFound('attachment not found');
  const bytes = await readStoredBytes(
    {
      status: row.object_status,
      storage_key: row.storage_key,
      sha256: row.object_sha256,
      byte_size: row.object_byte_size,
    },
    { version_sha256: row.sha256, byte_size: String(row.byte_size) },
  );
  return {
    bytes,
    contentType: row.content_type,
    contentDisposition: buildAttachmentContentDisposition(row.filename),
    sha256: row.sha256,
  };
}

export interface LoadedTurnImage {
  attachmentId: string;
  filename: string;
  mediaType: SupportedImageMime;
  data: string;
  byteSize: number;
}

/**
 * Resolve current-turn image attachments from object storage on demand (never persisted as base64).
 * Re-verifies owner/conversation/run/message binding and SHA-256 before returning normalized bytes.
 */
export async function loadRunTurnImages(
  pool: Pool,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    attachmentIds: readonly string[];
  },
): Promise<LoadedTurnImage[]> {
  if (!args.attachmentIds.length) return [];
  if (!storageEnabled()) throw notReady('object storage unavailable');
  const rows = await withOwnerRead(pool, args.ownerId, async (client) => {
    const out = [];
    for (const attachmentId of args.attachmentIds) {
      const found = await findRunBoundAttachment(client, {
        ownerId: args.ownerId,
        conversationId: args.conversationId,
        runId: args.runId,
        attachmentId,
      });
      if (!found || found.kind !== 'image') throw notFound('run image attachment unavailable');
      out.push(found);
    }
    return out;
  });

  const images: LoadedTurnImage[] = [];
  for (const row of rows) {
    if (row.byte_size < 1 || row.byte_size > ATTACHMENT_IMAGE_MAX_UPLOAD_BYTES) {
      throw new ApplicationError(422, 'INVALID_ATTACHMENT', '图片大小超过安全上限。', {
        reason: 'IMAGE_SIZE_LIMIT',
      });
    }
    const rawBytes = await readStoredBytes(
      {
        status: row.object_status,
        storage_key: row.storage_key,
        sha256: row.object_sha256,
        byte_size: row.object_byte_size,
      },
      { version_sha256: row.sha256, byte_size: String(row.byte_size) },
    );
    const normalized = await normalizeImageForModel(rawBytes, row.content_type);
    images.push({
      attachmentId: row.id,
      filename: row.filename,
      mediaType: normalized.mediaType,
      data: normalized.bytes.toString('base64'),
      byteSize: normalized.bytes.length,
    });
  }
  return images;
}

/** Read and slice a document attachment bound strictly to the current Run. */
export async function readRunAttachmentSlice(
  pool: Pool,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    input: ReadAttachmentSliceInput;
  },
): Promise<
  | { status: 'ok'; payload: AttachmentSlicePayload }
  | { status: 'denied' }
  | { status: 'failed'; code: string; message: string }
> {
  if (!storageEnabled()) {
    return { status: 'failed', code: 'NOT_READY', message: '对象存储暂不可用。' };
  }
  const bound = await withOwnerRead(pool, args.ownerId, (client) =>
    findRunBoundAttachment(client, {
      ownerId: args.ownerId,
      conversationId: args.conversationId,
      runId: args.runId,
      attachmentId: args.input.attachment_id,
    }),
  );
  if (!bound || !isDocumentAttachmentKind(bound.kind)) {
    return { status: 'denied' };
  }
  if (bound.parse_status === 'failed') {
    return {
      status: 'failed',
      code: bound.extracted_meta.error_code ?? 'ATTACHMENT_PARSE_FAILED',
      message: '该文档在接纳时解析失败，无法读取切片。',
    };
  }
  if (bound.byte_size < 1 || bound.byte_size > ATTACHMENT_DOC_MAX_BYTES) {
    return {
      status: 'failed',
      code: 'DOC_SIZE_LIMIT',
      message: '附件大小超过文档解析上限。',
    };
  }
  const rawBytes = await readStoredBytes(
    {
      status: bound.object_status,
      storage_key: bound.storage_key,
      sha256: bound.object_sha256,
      byte_size: bound.object_byte_size,
    },
    { version_sha256: bound.sha256, byte_size: String(bound.byte_size) },
  );
  const parsed = await parseDocumentInWorker(bound.kind, rawBytes);
  const sliced = sliceParsedDocument(bound.id, bound.sha256, parsed, args.input);
  if ('error' in sliced) {
    return { status: 'failed', code: sliced.code, message: sliced.error };
  }
  return { status: 'ok', payload: sliced };
}

/** Verify an attachment_id belongs to the Run inside an existing transaction (no S3 IO). */
export async function hasRunBoundDocumentAttachment(
  client: Pick<PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    attachmentId: string;
    expectedSha256?: string;
  },
): Promise<boolean> {
  const { rows } = await client.query<{ sha256: string }>(
    `SELECT a.sha256
     FROM agent_runs r
     JOIN message_attachments a
       ON a.owner_id = r.owner_id
      AND a.conversation_id = r.conversation_id
      AND a.message_id = r.input_message_id
     WHERE r.owner_id = $1 AND r.conversation_id = $2 AND r.id = $3 AND a.id = $4
       AND a.kind IN ('pdf', 'xlsx', 'docx', 'csv')`,
    [args.ownerId, args.conversationId, args.runId, args.attachmentId],
  );
  const row = rows[0];
  if (!row) return false;
  return args.expectedSha256 === undefined || row.sha256 === args.expectedSha256;
}

/** Verify any attachment (image or document) belongs strictly to the Run inside an existing tx. */
export async function hasRunBoundAttachment(
  client: Pick<PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    attachmentId: string;
    expectedSha256?: string;
  },
): Promise<boolean> {
  const { rows } = await client.query<{ sha256: string }>(
    `SELECT a.sha256
     FROM agent_runs r
     JOIN message_attachments a
       ON a.owner_id = r.owner_id
      AND a.conversation_id = r.conversation_id
      AND a.message_id = r.input_message_id
     WHERE r.owner_id = $1 AND r.conversation_id = $2 AND r.id = $3 AND a.id = $4`,
    [args.ownerId, args.conversationId, args.runId, args.attachmentId],
  );
  const row = rows[0];
  if (!row) return false;
  return args.expectedSha256 === undefined || row.sha256 === args.expectedSha256;
}

/** Load raw bytes of a Run-bound attachment (image or document) for sandbox input mounting. */
export async function loadRunAttachmentBytes(
  pool: Pool,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    attachmentId: string;
    maxBytes: number;
  },
): Promise<{ filename: string; sha256: string; bytes: Buffer } | null> {
  if (!storageEnabled()) throw notReady('object storage unavailable');
  const bound = await withOwnerRead(pool, args.ownerId, (client) =>
    findRunBoundAttachment(client, {
      ownerId: args.ownerId,
      conversationId: args.conversationId,
      runId: args.runId,
      attachmentId: args.attachmentId,
    }),
  );
  if (!bound || bound.byte_size < 1 || bound.byte_size > args.maxBytes) return null;
  const bytes = await readStoredBytes(
    {
      status: bound.object_status,
      storage_key: bound.storage_key,
      sha256: bound.object_sha256,
      byte_size: bound.object_byte_size,
    },
    { version_sha256: bound.sha256, byte_size: String(bound.byte_size) },
  );
  return { filename: bound.filename, sha256: bound.sha256, bytes };
}
