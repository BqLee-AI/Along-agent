'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { chatMessageLimit, encodeChatMessage } from '@along/contracts';
import type { ChatFile } from '@along/contracts';
import { z } from 'zod';
import type { Me } from '@/shared/session/identity';
import type { TaskIntent } from '@/features/conversations/model/task';
import {
  deleteUnboundChatAttachment,
  isBinaryOnlyChatFile,
  uploadChatAttachment,
  validateAttachmentBatchCounts,
  type StagedChatAttachment,
} from '../model/chat-attachments';
import { readChatFiles } from '../model/chat-files';
import type { ConversationTask, ConversationTaskRefs } from './conversation-task-types';

export function useConversationAttachments({
  refs,
  input,
  intent,
  setIntent,
  storageEnabled,
  pendingNewsEditionIdRef,
  sendUncertain,
  loadMe,
  clearAmbiguous,
}: {
  refs: ConversationTaskRefs;
  input: string;
  intent: TaskIntent;
  setIntent: (value: TaskIntent) => void;
  storageEnabled: boolean;
  pendingNewsEditionIdRef: MutableRefObject<string | null>;
  sendUncertain: boolean;
  loadMe: (signal?: AbortSignal) => Promise<Me>;
  clearAmbiguous: () => void;
}) {
  const [files, setFiles] = useState<ChatFile[]>([]);
  const [attachments, setAttachments] = useState<StagedChatAttachment[]>([]);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [liveAttachments, setLiveAttachments] = useState<StagedChatAttachment[]>([]);
  const attachmentsRef = useRef<StagedChatAttachment[]>([]);
  attachmentsRef.current = attachments;
  const liveAttachmentsRef = useRef<StagedChatAttachment[]>([]);
  liveAttachmentsRef.current = liveAttachments;
  const attachmentUpload = useRef<AbortController | null>(null);
  const [fileError, setFileError] = useState<ConversationTask['fileError']>(null);
  const [readingFiles, setReadingFiles] = useState(false);
  const fileRead = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!fileError) return;
    const timeout = window.setTimeout(() => {
      setFileError((current) => (current === fileError ? null : current));
    }, 5000);
    return () => window.clearTimeout(timeout);
  }, [fileError]);

  function revokeAttachmentPreviews(
    items: readonly StagedChatAttachment[],
    keepUrls?: ReadonlySet<string>,
  ) {
    for (const item of items) {
      if (item.previewUrl && !keepUrls?.has(item.previewUrl)) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
  }

  /** Object IDs currently held by an uncertain pending send awaiting same-key idempotent retry. */
  function pendingSendAttachmentIds(): Set<string> {
    const parsed = z
      .array(z.string().uuid())
      .safeParse(refs.pendingSend.current?.body.attachment_ids);
    return new Set(parsed.success ? parsed.data : []);
  }

  function abandonUnboundAttachments(
    items: readonly StagedChatAttachment[],
    csrf: string | null = refs.me.current?.csrf_token ?? null,
  ) {
    if (!items.length) return;
    const protectedIds = pendingSendAttachmentIds();
    for (const item of items) {
      // Never delete an object that may still be claimed by an uncertain send's same-key retry.
      if (protectedIds.has(item.objectId)) continue;
      void deleteUnboundChatAttachment(item.objectId, csrf);
    }
  }

  function replaceLiveAttachments(next: StagedChatAttachment[]) {
    const keep = new Set(next.map((item) => item.previewUrl).filter(Boolean) as string[]);
    revokeAttachmentPreviews(liveAttachmentsRef.current, keep);
    liveAttachmentsRef.current = next;
    setLiveAttachments(next);
  }

  function clearAttachments(options?: { keepPreviews?: boolean; deleteUnbound?: boolean }) {
    attachmentUpload.current?.abort();
    attachmentUpload.current = null;
    setUploadingAttachments(false);
    const current = attachmentsRef.current;
    if (!options?.keepPreviews) revokeAttachmentPreviews(current);
    if (options?.deleteUnbound) abandonUnboundAttachments(current);
    attachmentsRef.current = [];
    setAttachments([]);
  }

  function clearFiles(options?: { deleteUnboundAttachments?: boolean; keepPreviews?: boolean }) {
    fileRead.current?.abort();
    fileRead.current = null;
    setReadingFiles(false);
    setFiles([]);
    clearAttachments({
      keepPreviews: options?.keepPreviews,
      deleteUnbound: options?.deleteUnboundAttachments,
    });
    setFileError(null);
  }

  async function addAttachments(incoming: readonly File[]) {
    if (
      !incoming.length ||
      attachmentUpload.current ||
      fileRead.current ||
      refs.busy.current ||
      sendUncertain
    )
      return;
    if (!storageEnabled) {
      setFileError({ message: '当前部署未启用对象存储，暂不支持上传图片或办公文档。' });
      return;
    }
    if (files.length > 0) {
      setFileError({
        message: '图片或办公文档附件不能与旧版内联文本文件同时发送，请先移除已有文件。',
      });
      return;
    }
    if (intent === 'browser') {
      setFileError({ message: '浏览器任务不能添加附件。' });
      return;
    }
    if (intent === 'document') {
      setFileError({ message: '使用已登记资料时不能添加附件，请切换到普通对话后再添加。' });
      return;
    }
    if (pendingNewsEditionIdRef.current) {
      setFileError({ message: '附上新闻简报的首条消息不能同时添加附件。' });
      return;
    }
    try {
      validateAttachmentBatchCounts(attachmentsRef.current, incoming);
    } catch (error) {
      setFileError({ message: error instanceof Error ? error.message : '附件校验失败。' });
      return;
    }
    const upload = new AbortController();
    const uploadConversationId = refs.conversation.current;
    const uploadVersion = refs.selectionVersion.current;
    attachmentUpload.current = upload;
    setUploadingAttachments(true);
    setFileError(null);
    const uploaded: StagedChatAttachment[] = [];
    let batchCsrf: string | null = refs.me.current?.csrf_token ?? null;
    const isStale = () =>
      !refs.mounted.current ||
      upload.signal.aborted ||
      attachmentUpload.current !== upload ||
      refs.conversation.current !== uploadConversationId ||
      refs.selectionVersion.current !== uploadVersion;
    try {
      const me = await loadMe(upload.signal);
      batchCsrf = me.csrf_token;
      if (isStale()) return;
      for (const file of incoming) {
        if (isStale()) break;
        const staged = await uploadChatAttachment(file, me.csrf_token, upload.signal);
        if (isStale()) {
          void deleteUnboundChatAttachment(staged.objectId, me.csrf_token);
          break;
        }
        if (staged.kind === 'image') {
          staged.previewUrl = URL.createObjectURL(file);
        }
        uploaded.push(staged);
      }
      if (isStale()) {
        revokeAttachmentPreviews(uploaded);
        abandonUnboundAttachments(uploaded, batchCsrf);
        return;
      }
      const next = [...attachmentsRef.current, ...uploaded];
      attachmentsRef.current = next;
      setAttachments(next);
      setIntent('chat');
      clearAmbiguous();
    } catch (error) {
      // Check abort & conversation/selection identity before staging partial results (P2-1).
      if (isStale()) {
        revokeAttachmentPreviews(uploaded);
        abandonUnboundAttachments(uploaded, batchCsrf);
        return;
      }
      if (uploaded.length) {
        const next = [...attachmentsRef.current, ...uploaded];
        attachmentsRef.current = next;
        setAttachments(next);
      }
      setFileError({ message: error instanceof Error ? error.message : '附件上传失败。' });
    } finally {
      if (attachmentUpload.current === upload) {
        attachmentUpload.current = null;
        if (refs.mounted.current) setUploadingAttachments(false);
      }
    }
  }

  async function addFiles(incoming: readonly File[]) {
    if (
      !incoming.length ||
      fileRead.current ||
      attachmentUpload.current ||
      refs.busy.current ||
      sendUncertain
    )
      return;
    // Route drag-and-drop binary files (images / PDF / XLSX / DOCX) to storage upload when enabled.
    if (
      storageEnabled &&
      (attachmentsRef.current.length > 0 || incoming.some(isBinaryOnlyChatFile))
    ) {
      await addAttachments(incoming);
      return;
    }
    if (attachmentsRef.current.length > 0) {
      setFileError({
        message: '已添加图片或办公文档附件，不能与旧版内联文本文件同时发送；请先移除已有附件。',
      });
      return;
    }
    if (intent === 'browser') {
      setFileError({ message: '浏览器任务不能添加本地文件。' });
      return;
    }
    if (intent === 'document') {
      setFileError({ message: '使用已登记资料时不能添加本地文件，请切换到普通对话后再添加。' });
      return;
    }
    if (pendingNewsEditionIdRef.current) {
      setFileError({ message: '附上新闻简报的首条消息不能同时添加本地文件。' });
      return;
    }
    const read = new AbortController();
    fileRead.current = read;
    setReadingFiles(true);
    setFileError(null);
    try {
      const next = await readChatFiles(incoming, files);
      if (read.signal.aborted) return;
      setFiles(next);
      setIntent('chat');
      clearAmbiguous();
    } catch (error) {
      if (!read.signal.aborted)
        setFileError({ message: error instanceof Error ? error.message : '文件读取失败。' });
    } finally {
      if (fileRead.current === read) {
        fileRead.current = null;
        setReadingFiles(false);
      }
    }
  }

  function removeFile(index: number) {
    if (fileRead.current || refs.busy.current || sendUncertain) return;
    setFiles((draft) => draft.filter((_, i) => i !== index));
    setFileError(null);
  }

  function removeAttachment(index: number) {
    if (attachmentUpload.current || refs.busy.current || sendUncertain) return;
    const target = attachmentsRef.current[index];
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    if (target) abandonUnboundAttachments([target]);
    const next = attachmentsRef.current.filter((_, i) => i !== index);
    attachmentsRef.current = next;
    setAttachments(next);
    setFileError(null);
  }

  function cleanupOnUnmount() {
    fileRead.current?.abort();
    attachmentUpload.current?.abort();
    revokeAttachmentPreviews(attachmentsRef.current);
    revokeAttachmentPreviews(liveAttachmentsRef.current);
    abandonUnboundAttachments(attachmentsRef.current);
  }

  const filePayloadLength = useMemo(
    () => (files.length ? encodeChatMessage('', files).length : 0),
    [files],
  );
  const fileBlockedReason = readingFiles
    ? '正在读取文件。'
    : uploadingAttachments
      ? '正在上传附件。'
      : filePayloadLength && filePayloadLength + JSON.stringify(input).length - 2 > chatMessageLimit
        ? '消息和文件内容超出单条消息的容量。'
        : null;
  const hasAnyFiles = files.length > 0 || attachments.length > 0;

  return {
    files,
    setFiles,
    attachments,
    uploadingAttachments,
    liveAttachments,
    fileError,
    setFileError,
    fileBlockedReason,
    hasAnyFiles,
    addFiles,
    removeFile,
    addAttachments,
    removeAttachment,
    replaceLiveAttachments,
    clearFiles,
    cleanupOnUnmount,
  };
}
