'use client';

import type { Dispatch, SetStateAction } from 'react';
import { RunViewSchema } from '@along/contracts';
import type { DocumentApprovalDetail, RunView } from '@along/contracts';
import type { Me } from '@/shared/session/identity';
import { readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import {
  readRun,
  requestUserPause,
  runPath,
  userPauseCanContinue,
} from '@/features/conversations/model/conversation-run';
import type { ResumeRequest } from '@/features/conversations/model/conversation-run';
import { selectResumeRequest } from '@/features/conversations/model/task';
import {
  confirmInlineDocument,
  inlineDocumentWaiting,
} from '@/features/approvals/model/inline-document';
import { postBrowserTask } from '../model/browser-task';
import type { BrowserCommand, BrowserTaskState } from '../model/browser-task';
import type {
  ConversationIdentity,
  ConversationTaskError,
  ConversationTaskRefs,
} from './conversation-task-types';

export function useConversationRunActions({
  refs,
  run,
  retryResume,
  setRetryResume,
  setRun,
  setError,
  setBusy,
  setStopping,
  setPauseBusy,
  setDocumentResults,
  setDocumentError,
  loadMe,
  recordWechatReceipts,
  stream,
  refresh,
}: {
  refs: ConversationTaskRefs;
  run: RunView | null;
  retryResume: ResumeRequest | null;
  setRetryResume: Dispatch<SetStateAction<ResumeRequest | null>>;
  setRun: Dispatch<SetStateAction<RunView | null>>;
  setError: Dispatch<SetStateAction<ConversationTaskError>>;
  setBusy: Dispatch<SetStateAction<boolean>>;
  setStopping: Dispatch<SetStateAction<boolean>>;
  setPauseBusy: Dispatch<SetStateAction<boolean>>;
  setDocumentResults: Dispatch<SetStateAction<Record<string, DocumentApprovalDetail>>>;
  setDocumentError: Dispatch<SetStateAction<{ approvalId: string; message: string } | null>>;
  loadMe: (signal?: AbortSignal) => Promise<Me>;
  recordWechatReceipts: (
    cid: string,
    observations: readonly Pick<RunView, 'run_id' | 'wechat_delivery'>[],
  ) => void;
  stream: (
    url: string,
    body: object,
    text?: string,
    idempotencyKey?: string,
    onAdmitted?: () => void,
  ) => Promise<void>;
  refresh: (clearError?: boolean) => Promise<void>;
}) {
  async function resume(expected?: {
    target: ConversationIdentity;
    checkpointId: string;
    approvalId: string;
    kind: 'document' | 'browser' | 'desktop';
  }) {
    const target = refs.selected.current;
    if (!target || refs.busy.current || refs.stop.current || refs.unknown.current) return;
    if (
      expected &&
      (target.conversationId !== expected.target.conversationId ||
        target.runId !== expected.target.runId)
    )
      return;
    const version = refs.selectionVersion.current;
    refs.busy.current = true;
    setBusy(true);
    setError(null);
    const requestController = new AbortController();
    refs.read.current?.abort();
    refs.receiptPoll.current?.abort();
    refs.read.current = requestController;
    try {
      const current = await readRun(target.conversationId, target.runId, requestController.signal);
      if (
        !refs.mounted.current ||
        requestController.signal.aborted ||
        version !== refs.selectionVersion.current
      )
        return;
      if (current.conversation_id !== target.conversationId || current.run_id !== target.runId)
        throw new Error('运行身份不匹配。');
      recordWechatReceipts(target.conversationId, [current]);
      setRun(current);
      if (
        expected &&
        (!(expected.kind === 'browser'
          ? current.browser_use &&
            current.status === 'suspended_approval' &&
            current.waiting &&
            'approval_kind' in current.waiting &&
            current.waiting.approval_kind === 'browser' &&
            current.waiting.approval_id === expected.approvalId
          : expected.kind === 'desktop'
            ? current.status === 'suspended_approval' &&
              current.waiting &&
              'approval_kind' in current.waiting &&
              current.waiting.approval_kind === 'desktop' &&
              current.waiting.approval_id === expected.approvalId
            : inlineDocumentWaiting(current, expected.approvalId)) ||
          current.waiting?.checkpoint_id !== expected.checkpointId)
      ) {
        setError('授权已记录，但原等待点已变化；本次未继续，请读取最新状态。');
        await refresh(false);
        return;
      }
      if (expected && !current.can_resume) {
        setError('授权已记录，但当前等待点不可继续；本次未继续。');
        return;
      }
      const request = selectResumeRequest(current, retryResume);
      if (!request) {
        setError('当前不可继续，请读取最新状态。此资格值不表示尚未批准。');
        return;
      }
      sessionStorage.setItem(
        `run-resume:${target.conversationId}:${target.runId}`,
        JSON.stringify(request),
      );
      setRetryResume(request);
      await stream(`${runPath(target.conversationId, target.runId)}/actions/resume`, request);
    } catch (failure) {
      if (
        refs.mounted.current &&
        !requestController.signal.aborted &&
        version === refs.selectionVersion.current
      )
        setError(failure instanceof Error ? failure.message : '继续结果待确认，请读取原运行。');
    } finally {
      if (refs.read.current === requestController) refs.read.current = null;
      refs.busy.current = false;
      if (refs.mounted.current && version === refs.selectionVersion.current) setBusy(false);
    }
  }

  async function confirmDocument(detail: DocumentApprovalDetail) {
    const target = refs.selected.current;
    const waiting = run?.waiting;
    if (
      !target ||
      !waiting ||
      !inlineDocumentWaiting(run, detail.approval_id) ||
      target.conversationId !== detail.conversation_id ||
      target.runId !== detail.run_id ||
      refs.busy.current ||
      refs.stop.current ||
      refs.unknown.current ||
      refs.stream.current
    )
      return;
    const version = refs.selectionVersion.current;
    const controller = new AbortController();
    refs.reminderController.current = controller;
    refs.busy.current = true;
    setBusy(true);
    setDocumentError(null);
    let confirmed = false;
    const valid = () =>
      refs.mounted.current &&
      !controller.signal.aborted &&
      version === refs.selectionVersion.current &&
      !refs.stop.current &&
      !refs.unknown.current;
    try {
      const current = await readRun(target.conversationId, target.runId, controller.signal);
      if (!valid()) return;
      if (
        current.conversation_id !== target.conversationId ||
        current.run_id !== target.runId ||
        !inlineDocumentWaiting(current, detail.approval_id) ||
        current.waiting?.checkpoint_id !== waiting.checkpoint_id
      )
        throw new Error('原文档等待点已改变；未提交授权。');
      const me = await loadMe(controller.signal);
      if (!valid()) return;
      const approved = await confirmInlineDocument({
        initial: detail,
        run: current,
        csrf: me.csrf_token,
        signal: controller.signal,
      });
      if (!valid()) return;
      setDocumentResults((previous) => ({ ...previous, [detail.approval_id]: approved }));
      confirmed = true;
    } catch (failure) {
      if (valid())
        setDocumentError({
          approvalId: detail.approval_id,
          message: `${failure instanceof Error ? failure.message : '授权结果尚未核验。'} 请读取原批准；重试只核对原请求，不换键。`,
        });
    } finally {
      if (refs.reminderController.current === controller) refs.reminderController.current = null;
      refs.busy.current = false;
      if (refs.mounted.current && version === refs.selectionVersion.current) setBusy(false);
    }
    if (confirmed && valid())
      await resume({
        target,
        checkpointId: waiting.checkpoint_id,
        approvalId: detail.approval_id,
        kind: 'document',
      });
  }

  async function pause() {
    const target = refs.selected.current;
    if (
      !target ||
      refs.pauseAction.current ||
      refs.stop.current ||
      run?.status !== 'running' ||
      !run.can_pause ||
      run.pause
    )
      return;
    refs.pauseAction.current = true;
    setPauseBusy(true);
    setError(null);
    const version = refs.selectionVersion.current;
    const controller = new AbortController();
    refs.pauseController.current = controller;
    const valid = () =>
      refs.mounted.current &&
      !controller.signal.aborted &&
      version === refs.selectionVersion.current;
    try {
      const me = await loadMe(controller.signal);
      if (!valid()) return;
      const storageKey = `run-pause:${target.conversationId}:${target.runId}:${run.attempt_id}`;
      const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      await requestUserPause(
        target.conversationId,
        target.runId,
        key,
        me.csrf_token,
        controller.signal,
      );
      if (valid()) await refresh();
    } catch (failure) {
      if (valid()) {
        setError(
          `${failure instanceof Error ? failure.message : '暂停请求失败。'} 请读取运行状态，重试使用原请求键。`,
        );
        await refresh();
      }
    } finally {
      if (refs.pauseController.current === controller) {
        refs.pauseController.current = null;
        refs.pauseAction.current = false;
        if (refs.mounted.current && version === refs.selectionVersion.current) setPauseBusy(false);
      }
    }
  }

  async function continuePaused() {
    const target = refs.selected.current;
    if (
      !target ||
      refs.busy.current ||
      refs.pauseAction.current ||
      refs.stop.current ||
      refs.unknown.current ||
      refs.stream.current ||
      !userPauseCanContinue(run)
    )
      return;
    refs.busy.current = true;
    setBusy(true);
    setError(null);
    const version = refs.selectionVersion.current;
    const controller = new AbortController();
    refs.pauseController.current = controller;
    const valid = () =>
      refs.mounted.current &&
      !controller.signal.aborted &&
      version === refs.selectionVersion.current;
    try {
      const current = await readRun(target.conversationId, target.runId, controller.signal);
      if (!valid()) return;
      if (
        current.conversation_id !== target.conversationId ||
        current.run_id !== target.runId ||
        !userPauseCanContinue(current) ||
        current.pause?.pause_id !== run?.pause?.pause_id
      )
        throw new Error('暂停点已变化或不可继续，请读取最新状态。');
      setRun(current);
      const pauseId = current.pause!.pause_id;
      const storageKey = `run-continue:${target.conversationId}:${target.runId}:${pauseId}`;
      const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      await stream(
        `${runPath(target.conversationId, target.runId)}/actions/continue`,
        { pause_id: pauseId },
        undefined,
        key,
      );
    } catch (failure) {
      if (valid())
        setError(`${failure instanceof Error ? failure.message : '继续失败。'} 请读取原运行状态。`);
    } finally {
      if (refs.pauseController.current === controller) {
        refs.pauseController.current = null;
        refs.busy.current = false;
        if (refs.mounted.current && version === refs.selectionVersion.current) setBusy(false);
      }
    }
  }

  async function stop() {
    const target = refs.selected.current;
    if (!target || refs.stop.current) return;
    refs.stop.current = true;
    setStopping(true);
    setError(null);
    const version = refs.selectionVersion.current;
    const request = new AbortController();
    refs.cancel.current = request;
    try {
      const me = await loadMe(request.signal);
      if (
        !refs.mounted.current ||
        request.signal.aborted ||
        version !== refs.selectionVersion.current
      )
        return;
      const storageKey = `run-cancel:${target.conversationId}:${target.runId}`;
      const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      const cancelled = RunViewSchema.parse(
        await readEnvelope(
          await api.api.v1
            .conversations({ id: encodeURIComponent(target.conversationId) })
            .runs({ run: encodeURIComponent(target.runId) })
            .actions.cancel.post(
              { idempotency_key: key, reason: 'user_requested' },
              writeOptions(me.csrf_token, request.signal),
            ),
        ),
      );
      if (
        !refs.mounted.current ||
        request.signal.aborted ||
        version !== refs.selectionVersion.current
      )
        return;
      if (cancelled.conversation_id !== target.conversationId || cancelled.run_id !== target.runId)
        throw new Error('停止回执身份不匹配。');
      setRun(cancelled);
      // Abort only after the server accepts cancellation, never as a fake receipt.
      refs.pauseController.current?.abort();
      refs.reminderController.current?.abort();
      refs.follow.current?.abort();
      refs.stream.current?.abort();
      await refresh();
    } catch (failure) {
      if (
        refs.mounted.current &&
        !request.signal.aborted &&
        version === refs.selectionVersion.current
      )
        setError(
          `${failure instanceof Error ? failure.message : '停止响应丢失。'} 停止结果待确认，请读取原运行。`,
        );
    } finally {
      refs.stop.current = false;
      if (refs.mounted.current && version === refs.selectionVersion.current) setStopping(false);
    }
  }

  async function controlBrowser(
    target: ConversationIdentity,
    action: BrowserCommand,
    signal: AbortSignal,
  ): Promise<BrowserTaskState> {
    const version = refs.selectionVersion.current;
    const me = await loadMe(signal);
    signal.throwIfAborted();
    if (
      !refs.mounted.current ||
      version !== refs.selectionVersion.current ||
      target.conversationId !== refs.selected.current?.conversationId ||
      target.runId !== refs.selected.current?.runId ||
      refs.stop.current
    )
      throw new Error('浏览器任务已切换或正在停止，未发送操作。');
    return postBrowserTask(target.runId, action, me.csrf_token, signal);
  }

  return {
    resume,
    confirmDocument,
    pause,
    continuePaused,
    stop,
    controlBrowser,
  };
}
