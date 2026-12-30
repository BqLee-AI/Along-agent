// Two-stage binary attachment upload helper for chat messages (#399 Phase 1).
// Reuses features/storage presigned PUT + commit; never embeds base64 into chat JSON.
import {
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_IMAGES,
  CHAT_ATTACHMENT_FORMATS,
  chatAttachmentUploadMaxBytes,
  classifyAttachmentMime,
  type AttachmentKind,
} from '@along/contracts';
import { z } from 'zod';
import { readEnvelope } from '@/shared/http/client';
import { writeOptions } from '@/shared/http/eden';
import { sha256HexFromFile } from '@/features/materials/model/sha256';

type ChatAttachmentType = { contentType: string; kind: AttachmentKind };

const EXT_TO_META = new Map<string, ChatAttachmentType>();
const acceptedImageMimes: string[] = [];
for (const [contentType, { kind, extensions }] of Object.entries(CHAT_ATTACHMENT_FORMATS)) {
  const metadata = { contentType, kind };
  if (kind === 'image') acceptedImageMimes.push(contentType);
  for (const extension of extensions) EXT_TO_META.set(extension, metadata);
}

export const chatBinaryAttachmentAccept = [...acceptedImageMimes, ...EXT_TO_META.keys()].join(',');

const storageUrlSchema = z
  .string()
  .url()
  .refine((url) => /^https?:\/\//i.test(url));

const reservationSchema = z.object({
  object_id: z.string().uuid(),
  upload_url: storageUrlSchema,
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()),
});

export interface StagedChatAttachment {
  objectId: string;
  filename: string;
  contentType: string;
  byteSize: number;
  kind: AttachmentKind;
  /** Local browser object URL for image thumbnail preview only; revoked on remove/unmount. */
  previewUrl?: string;
}

export function resolveBinaryAttachmentType(
  file: Pick<File, 'name' | 'type'>,
): ChatAttachmentType | null {
  const extIdx = file.name.lastIndexOf('.');
  const byExtension =
    extIdx >= 0 ? EXT_TO_META.get(file.name.slice(extIdx).toLowerCase()) : undefined;
  if (byExtension) return byExtension;
  const kind = classifyAttachmentMime(file.type);
  return kind ? { contentType: file.type, kind } : null;
}

export function isBinaryOnlyChatFile(file: Pick<File, 'name' | 'type'>): boolean {
  const resolved = resolveBinaryAttachmentType(file);
  return Boolean(resolved && resolved.kind !== 'csv');
}

export function messageAttachmentDownloadUrl(
  conversationId: string,
  messageId: string,
  attachmentId: string,
): string {
  return `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export async function uploadChatAttachment(
  file: File,
  csrf: string | null,
  signal?: AbortSignal,
  fetchAction: typeof fetch = fetch,
): Promise<StagedChatAttachment> {
  const resolved = resolveBinaryAttachmentType(file);
  if (!resolved) {
    throw new Error(
      `“${file.name}”不是受支持的附件格式。支持 PNG、JPEG、WebP 图片以及 PDF、XLSX、DOCX、CSV 文档。`,
    );
  }
  if (!file.name.trim() || file.name.length > 255 || /[\\/\p{Cc}\p{Cs}]/u.test(file.name)) {
    throw new Error(`“${file.name}”文件名不合法。`);
  }
  const maxBytes = chatAttachmentUploadMaxBytes(resolved.kind);
  if (file.size <= 0 || file.size > maxBytes) {
    throw new Error(`“${file.name}”大小须在 1 字节至 ${maxBytes / (1024 * 1024)} MiB 之间。`);
  }

  const sha256 = await sha256HexFromFile(file, signal);
  const reserveOpts = writeOptions(csrf, signal);
  const reserveRes = await fetchAction('/api/v1/storage/uploads', {
    method: 'POST',
    cache: 'no-store',
    ...reserveOpts.fetch,
    headers: { ...reserveOpts.headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      category: 'attachment',
      filename: file.name.trim(),
      content_type: resolved.contentType,
      byte_size: file.size,
      sha256,
    }),
  });
  const reservation = reservationSchema.parse(await readEnvelope(reserveRes));

  try {
    signal?.throwIfAborted();
    const putRes = await fetchAction(reservation.upload_url, {
      method: 'PUT',
      headers: reservation.headers,
      body: file,
      signal,
    });
    if (!putRes.ok) {
      throw new Error(`上传“${file.name}”到对象存储失败（HTTP ${putRes.status}）。`);
    }

    const commitOpts = writeOptions(csrf, signal);
    const commitRes = await fetchAction(
      `/api/v1/storage/uploads/${encodeURIComponent(reservation.object_id)}/commit`,
      {
        method: 'POST',
        cache: 'no-store',
        ...commitOpts.fetch,
        headers: commitOpts.headers,
      },
    );
    await readEnvelope(commitRes);
    signal?.throwIfAborted();
  } catch (error) {
    // Commit may have landed without a reply. No draft owns this reservation yet.
    void deleteUnboundChatAttachment(reservation.object_id, csrf, fetchAction);
    throw error;
  }

  return {
    objectId: reservation.object_id,
    filename: file.name.trim(),
    contentType: resolved.contentType,
    byteSize: file.size,
    kind: resolved.kind,
  };
}

export async function deleteUnboundChatAttachment(
  objectId: string,
  csrf: string | null,
  fetchAction: typeof fetch = fetch,
): Promise<void> {
  const opts = writeOptions(csrf);
  await fetchAction(`/api/v1/storage/objects/${encodeURIComponent(objectId)}`, {
    method: 'DELETE',
    cache: 'no-store',
    ...opts.fetch,
    headers: opts.headers,
  }).catch(() => undefined);
}

export function validateAttachmentBatchCounts(
  existing: readonly StagedChatAttachment[],
  incoming: readonly File[],
): void {
  if (existing.length + incoming.length > ATTACHMENT_MAX_COUNT) {
    throw new Error(`单条消息最多添加 ${ATTACHMENT_MAX_COUNT} 个附件。`);
  }
  let imageCount = existing.filter((item) => item.kind === 'image').length;
  for (const file of incoming) {
    const resolved = resolveBinaryAttachmentType(file);
    if (!resolved) {
      throw new Error(
        `“${file.name}”不是受支持的附件格式。支持 PNG、JPEG、WebP 图片以及 PDF、XLSX、DOCX、CSV 文档。`,
      );
    }
    if (resolved.kind === 'image') imageCount++;
  }
  if (imageCount > ATTACHMENT_MAX_IMAGES) {
    throw new Error(`单条消息最多附带 ${ATTACHMENT_MAX_IMAGES} 张图片。`);
  }
}
