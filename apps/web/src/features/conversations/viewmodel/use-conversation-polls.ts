'use client';

import { useEffect, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { ConversationMessagePageSchema } from '@along/contracts';
import type { MessageHistoryItem, RunView } from '@along/contracts';
import { api } from '@/shared/http/eden';
import { readHistoryCollectionPage } from '@/shared/http/page';
import { readRun } from '@/features/conversations/model/conversation-run';
import { readBotOpening } from '../model/personal-bot';
import { awaitingWechatDelivery } from './conversation-task-types';
import type {
  ConversationIdentity,
  ConversationTaskRefs,
  WechatReceipts,
} from './conversation-task-types';

export function useConversationPolls({
  refs,
  botId,
  conversationId,
  emptyHistory,
  selected,
  run,
  wechatReceipts,
  setMessages,
  setRun,
  setReadError,
  setFollowGeneration,
  recordWechatReceipts,
  refresh,
}: {
  refs: ConversationTaskRefs;
  botId: string;
  conversationId: string;
  emptyHistory: boolean;
  selected: ConversationIdentity | null;
  run: RunView | null;
  wechatReceipts: WechatReceipts;
  setMessages: Dispatch<SetStateAction<MessageHistoryItem[]>>;
  setRun: Dispatch<SetStateAction<RunView | null>>;
  setReadError: Dispatch<SetStateAction<string | null>>;
  setFollowGeneration: Dispatch<SetStateAction<number>>;
  recordWechatReceipts: (
    cid: string,
    observations: readonly Pick<RunView, 'run_id' | 'wechat_delivery'>[],
  ) => void;
  refresh: (clearError?: boolean) => Promise<void>;
}) {
  const [pendingOpening, setPendingOpening] = useState<string | null>(null);

  useEffect(() => {
    if (!emptyHistory || !botId) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    async function followOpening() {
      const opening = await readBotOpening(botId, request.signal);
      if (request.signal.aborted || opening?.conversation_id !== conversationId) return;
      setPendingOpening(opening.pending ? conversationId : null);
      if (opening.pending) {
        timer = setTimeout(check, 750);
        return;
      }
      // Only the committed archive is rendered; this callback cannot replace a
      // newer archive already read by follow/refresh for an accepted user turn.
      const page = await readHistoryCollectionPage(
        api.api.v1.conversations({ id: conversationId }).messages.get({
          query: { limit: '50' },
          fetch: { signal: request.signal },
        }),
        ConversationMessagePageSchema,
      );
      if (!request.signal.aborted)
        setMessages((current) => (current.length ? current : page.items));
    }
    function check() {
      if (checking) return;
      checking = true;
      void followOpening()
        .catch(() => {
          if (!request.signal.aborted) setPendingOpening(null);
        })
        .finally(() => {
          checking = false;
        });
    }
    function refreshOpeningOnFocus() {
      clearTimeout(timer);
      check();
    }
    window.addEventListener('focus', refreshOpeningOnFocus);
    check();
    return () => {
      request.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', refreshOpeningOnFocus);
    };
  }, [botId, conversationId, emptyHistory, setMessages]);

  useEffect(() => {
    const outstanding = [...wechatReceipts].flatMap(([id, status]) =>
      awaitingWechatDelivery(status) ? [id] : [],
    );
    if (!outstanding.length) return;
    let stopped = false;
    let timer = 0;
    let inFlight: AbortController | null = null;
    const schedule = () => {
      timer = window.setTimeout(() => void poll(), 5000);
    };
    async function poll() {
      if (stopped || refs.conversation.current !== conversationId) return;
      if (refs.receiptPoll.current || refs.read.current || refs.admissionRead.current) {
        schedule();
        return;
      }
      const request = new AbortController();
      inFlight = request;
      refs.receiptPoll.current = request;
      const version = refs.selectionVersion.current;
      const valid = () =>
        refs.mounted.current &&
        !stopped &&
        !request.signal.aborted &&
        refs.conversation.current === conversationId &&
        version === refs.selectionVersion.current;
      try {
        const receipts: Pick<RunView, 'run_id' | 'wechat_delivery'>[] = [];
        for (const id of outstanding) {
          if (!valid()) return;
          try {
            const current = await readRun(conversationId, id, request.signal);
            if (current.conversation_id === conversationId && current.run_id === id)
              receipts.push(current);
          } catch {
            // An unavailable receipt must not block other receipts or conversation actions.
          }
        }
        if (valid()) recordWechatReceipts(conversationId, receipts);
      } finally {
        if (refs.receiptPoll.current === request) refs.receiptPoll.current = null;
        inFlight = null;
        if (!stopped) schedule();
      }
    }
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      inFlight?.abort();
    };
  }, [conversationId, wechatReceipts, recordWechatReceipts, refs]);

  useEffect(() => {
    if (
      !selected ||
      run?.run_id !== selected.runId ||
      (run.pause?.status !== 'pending' &&
        !(
          run.status === 'paused' &&
          run.pause?.reason === 'runtime' &&
          run.pause.purpose === 'automatic_compact'
        ))
    )
      return;
    const controller = new AbortController();
    const version = refs.selectionVersion.current;
    const automatic = run.pause?.reason === 'runtime' && run.pause.purpose === 'automatic_compact';
    let timer = 0;
    const poll = async () => {
      try {
        const current = await readRun(selected.conversationId, selected.runId, controller.signal);
        if (
          !refs.mounted.current ||
          controller.signal.aborted ||
          version !== refs.selectionVersion.current
        )
          return;
        if (
          current.conversation_id !== selected.conversationId ||
          current.run_id !== selected.runId
        )
          throw new Error('运行身份不匹配。');
        recordWechatReceipts(selected.conversationId, [current]);
        if (automatic && current.status === 'running' && !current.pause) {
          // Drop the old attempt's streams and reconnect read-only from the
          // persisted cursor. The accepted admission is never sent again.
          refs.stream.current?.abort();
          refs.follow.current?.abort();
          refs.follow.current = null;
          refs.followed.current = null;
          setFollowGeneration((generation) => generation + 1);
        }
        setRun(current);
        if (automatic && current.status !== 'running' && current.status !== 'paused') {
          void refresh();
          return;
        }
        if (
          current.pause?.status === 'pending' ||
          (current.status === 'paused' &&
            current.pause?.reason === 'runtime' &&
            current.pause.purpose === 'automatic_compact')
        )
          timer = window.setTimeout(() => void poll(), 1500);
        else if (!automatic) void refresh();
      } catch (failure) {
        if (
          refs.mounted.current &&
          !controller.signal.aborted &&
          version === refs.selectionVersion.current
        ) {
          setReadError(failure instanceof Error ? failure.message : '运行状态读取失败。');
          timer = window.setTimeout(() => void poll(), 1500);
        }
      }
    };
    timer = window.setTimeout(() => void poll(), 1500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // Polls only while the selected run is pending pause or undergoing automatic_compact.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selected?.conversationId,
    selected?.runId,
    run?.run_id,
    run?.status,
    run?.pause?.status,
    run?.pause?.reason,
    run?.pause?.purpose,
    recordWechatReceipts,
  ]);

  return { openingPending: emptyHistory && pendingOpening === conversationId };
}
