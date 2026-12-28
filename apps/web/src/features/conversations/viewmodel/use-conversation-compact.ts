'use client';

import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { RunView } from '@along/contracts';
import type { Me } from '@/shared/session/identity';
import { ApiReadError } from '@/shared/http/client';
import {
  CompactRequestSchema,
  compactIsFinal,
  compactRetryEligible,
  handoffCompactStreams,
  postCompact,
  readCompact,
} from '@/features/conversations/model/conversation-run';
import type {
  CompactReceipt,
  CompactRequest,
} from '@/features/conversations/model/conversation-run';
import { compactCommand } from '@/features/conversations/model/task';
import type {
  ConversationIdentity,
  ConversationTask,
  ConversationTaskError,
  ConversationTaskRefs,
} from './conversation-task-types';

export function useConversationCompact({
  refs,
  conversationId,
  runId,
  run,
  selected,
  streaming,
  stopping,
  pauseBusy,
  sendUncertain,
  effectsUnknown,
  loadMe,
  setInput,
  setError,
  setFollowGeneration,
  refresh,
}: {
  refs: ConversationTaskRefs;
  conversationId: string;
  runId: string | null;
  run: RunView | null;
  selected: ConversationIdentity | null;
  streaming: boolean;
  stopping: boolean;
  pauseBusy: boolean;
  sendUncertain: boolean;
  effectsUnknown: boolean;
  loadMe: (signal?: AbortSignal) => Promise<Me>;
  setInput: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<ConversationTaskError>>;
  setFollowGeneration: Dispatch<SetStateAction<number>>;
  refresh: (clearError?: boolean) => Promise<void>;
}) {
  const [compactStatus, setCompactStatus] = useState<ConversationTask['compactStatus']>(null);
  const [compactGeneration, setCompactGeneration] = useState(0);
  const compactRequest = useRef<CompactRequest | null>(null);
  const compactController = useRef<AbortController | null>(null);
  const compactLock = useRef(false);

  function finishCompact(request: CompactRequest, receipt: CompactReceipt) {
    if (request.runId && request.runId !== receipt.run_id)
      throw new Error('压缩回执与原运行不匹配。');
    sessionStorage.removeItem(`conversation-compact:${request.conversationId}`);
    compactRequest.current = null;
    setCompactStatus({ phase: 'done', receipt, message: null });
    if (
      handoffCompactStreams(
        request,
        receipt,
        refs.selected.current,
        refs.stream.current,
        refs.follow.current,
      )
    ) {
      // Reconnect read-only from the persisted cursor after dropping the old attempt.
      refs.followed.current = null;
      setFollowGeneration((generation) => generation + 1);
    }
    void refresh();
  }

  async function compact(retry = false) {
    const cid = refs.conversation.current;
    if (!cid || compactLock.current || refs.stop.current || refs.unknown.current || sendUncertain) {
      if (!cid) setError('请先打开一个已有会话，再使用 /compact。');
      return;
    }
    if (retry && !compactRetryEligible(compactRequest.current)) return;
    if (!retry && compactRequest.current) return;
    const selectedTarget = refs.selected.current;
    const targetRunId =
      selectedTarget && (refs.stream.current || run?.status === 'running')
        ? selectedTarget.runId
        : null;
    const request = retry
      ? compactRequest.current!
      : {
          conversationId: cid,
          runId: targetRunId,
          key: crypto.randomUUID(),
          receipt: null,
        };
    if (request.conversationId !== cid) return;
    const storageKey = `conversation-compact:${cid}`;
    compactRequest.current = request;
    sessionStorage.setItem(storageKey, JSON.stringify(request));
    compactLock.current = true;
    const controller = new AbortController();
    compactController.current = controller;
    const version = refs.selectionVersion.current;
    const valid = () =>
      refs.mounted.current &&
      !controller.signal.aborted &&
      refs.conversation.current === cid &&
      refs.selectionVersion.current === version;
    setCompactStatus({ phase: 'submitting', receipt: null, message: null });
    setError(null);
    try {
      const me = await loadMe(controller.signal);
      if (!valid()) return;
      const receipt = await postCompact(request, me.csrf_token, controller.signal);
      if (!valid()) return;
      const next = { ...request, receipt };
      compactRequest.current = next;
      sessionStorage.setItem(storageKey, JSON.stringify(next));
      if (compactIsFinal(receipt)) {
        finishCompact(request, receipt);
      } else setCompactStatus({ phase: 'waiting', receipt, message: null });
      setInput((draft) => (compactCommand(draft) === 'compact' ? '' : draft));
    } catch (failure) {
      if (!valid()) return;
      const rejected =
        failure instanceof ApiReadError && [400, 401, 403, 404, 409, 422].includes(failure.status);
      if (rejected) {
        sessionStorage.removeItem(storageKey);
        compactRequest.current = null;
      }
      setCompactStatus({
        phase: rejected ? 'done' : 'uncertain',
        receipt: null,
        message: `${failure instanceof Error ? failure.message : '压缩请求结果未知。'}${rejected ? '' : ' 原请求结果未知，请勿发起新请求。'}`,
      });
    } finally {
      if (compactController.current === controller) {
        compactController.current = null;
        compactLock.current = false;
      }
    }
  }

  useEffect(() => {
    compactController.current?.abort();
    compactController.current = null;
    compactLock.current = false;
    compactRequest.current = null;
    setCompactStatus(null);
    const stored = sessionStorage.getItem(`conversation-compact:${conversationId}`);
    if (!stored) return;
    try {
      const request = CompactRequestSchema.parse(JSON.parse(stored));
      if (request.conversationId !== conversationId) throw new Error('压缩请求会话不匹配。');
      if (request.runId && request.receipt && request.runId !== request.receipt.run_id)
        throw new Error('压缩回执与原运行不匹配。');
      if (request.receipt && compactIsFinal(request.receipt)) {
        finishCompact(request, request.receipt);
      } else {
        compactRequest.current = request;
        setCompactStatus(
          request.receipt
            ? { phase: 'waiting', receipt: request.receipt, message: null }
            : { phase: 'uncertain', receipt: null, message: '原压缩请求结果未知；不会自动重试。' },
        );
      }
    } catch {
      setCompactStatus({
        phase: 'uncertain',
        receipt: null,
        message: '原压缩请求记录无法读取，不能安全重试。',
      });
    }
    return () => {
      compactController.current?.abort();
    };
    // Restores compact request state per conversation selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, runId]);

  useEffect(() => {
    const request = compactRequest.current;
    const receipt = request?.receipt;
    if (compactStatus?.phase !== 'waiting' || !request || !receipt?.run_id || !receipt.pause_id)
      return;
    const controller = new AbortController();
    const cid = request.conversationId;
    const version = refs.selectionVersion.current;
    let timer = 0;
    const valid = () =>
      refs.mounted.current &&
      !controller.signal.aborted &&
      refs.conversation.current === cid &&
      version === refs.selectionVersion.current;
    const poll = async () => {
      try {
        const current = await readCompact(
          cid,
          receipt.run_id!,
          receipt.pause_id!,
          controller.signal,
        );
        if (!valid()) return;
        const next = { ...request, receipt: current };
        compactRequest.current = next;
        sessionStorage.setItem(`conversation-compact:${cid}`, JSON.stringify(next));
        if (compactIsFinal(current)) {
          finishCompact(request, current);
          return;
        }
        setCompactStatus({ phase: 'waiting', receipt: current, message: null });
        timer = window.setTimeout(() => void poll(), 1500);
      } catch (failure) {
        if (valid())
          setCompactStatus({
            phase: 'read_error',
            receipt: compactRequest.current?.receipt ?? receipt,
            message: `${failure instanceof Error ? failure.message : '读取压缩状态失败。'} 本次只读查询未继续运行。`,
          });
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // Polling is read-only and tied to the original operation identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    conversationId,
    runId,
    compactStatus?.phase,
    compactStatus?.receipt?.pause_id,
    compactGeneration,
  ]);

  return {
    compactStatus,
    compact,
    compactBusy: compactStatus?.phase === 'submitting',
    compactAvailable:
      !stopping &&
      !pauseBusy &&
      !sendUncertain &&
      !effectsUnknown &&
      (!compactStatus || compactStatus.phase === 'done') &&
      (!streaming || Boolean(selected)),
    compactRetryAllowed:
      compactStatus?.phase === 'uncertain' && compactRetryEligible(compactRequest.current),
    retryCompact: async () => {
      await compact(true);
    },
    refreshCompact: () => {
      if (compactRequest.current?.receipt)
        setCompactStatus({
          phase: 'waiting',
          receipt: compactRequest.current.receipt,
          message: null,
        });
      setCompactGeneration((value) => value + 1);
    },
  };
}
