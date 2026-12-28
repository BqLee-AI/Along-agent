'use client';

import { useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { RunView } from '@along/contracts';
import type { Me } from '@/shared/session/identity';
import { postCompact } from '@/features/conversations/model/conversation-run';
import { compactCommand } from '@/features/conversations/model/task';
import type {
  ConversationTask,
  ConversationTaskError,
  ConversationTaskRefs,
} from './conversation-task-types';

export function useConversationCompact({
  refs,
  conversationId,
  run,
  streaming,
  stopping,
  pauseBusy,
  sendUncertain,
  effectsUnknown,
  loadMe,
  setInput,
  setError,
  refresh,
}: {
  refs: ConversationTaskRefs;
  conversationId: string;
  run: RunView | null;
  streaming: boolean;
  stopping: boolean;
  pauseBusy: boolean;
  sendUncertain: boolean;
  effectsUnknown: boolean;
  loadMe: (signal?: AbortSignal) => Promise<Me>;
  setInput: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<ConversationTaskError>>;
  refresh: (clearError?: boolean) => Promise<void>;
}) {
  const [compactStatus, setCompactStatus] = useState<ConversationTask['compactStatus']>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    busyRef.current = false;
    setCompactStatus(null);
    return () => {
      controllerRef.current?.abort();
    };
  }, [conversationId]);

  async function compact() {
    const cid = refs.conversation.current;
    if (!cid || busyRef.current || refs.stop.current || refs.unknown.current || sendUncertain) {
      if (!cid) setError('请先打开一个已有会话，再使用 /compact。');
      return;
    }
    busyRef.current = true;
    const controller = new AbortController();
    controllerRef.current = controller;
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
      const receipt = await postCompact(cid, me.csrf_token, controller.signal);
      if (!valid()) return;
      setCompactStatus({ phase: 'done', receipt, message: null });
      setInput((draft) => (compactCommand(draft) === 'compact' ? '' : draft));
      void refresh();
    } catch (failure) {
      if (!valid()) return;
      setCompactStatus({
        phase: 'done',
        receipt: null,
        message: failure instanceof Error ? failure.message : '上下文压缩失败。',
      });
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        busyRef.current = false;
      }
    }
  }

  const compactBusy = compactStatus?.phase === 'submitting';
  const compactAvailable = Boolean(
    conversationId &&
    !compactBusy &&
    !streaming &&
    !stopping &&
    !pauseBusy &&
    !sendUncertain &&
    !effectsUnknown &&
    run?.status !== 'running' &&
    run?.status !== 'paused' &&
    run?.status !== 'suspended_approval',
  );

  return {
    compactStatus,
    compactBusy,
    compactAvailable,
    compact,
  };
}
