'use client';

import { useCallback, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  ConversationMessagePageSchema,
  ConversationRunPageSchema,
  DocumentApprovalDetailSchema,
} from '@along/contracts';
import type {
  ConversationRunHistoryItem,
  DocumentApprovalDetail,
  MessageHistoryItem,
  RunView,
} from '@along/contracts';
import { AmbiguousTimeDetailsSchema } from '@along/stream-protocol';
import type { ThreadEvent } from '@along/stream-protocol';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { readHistoryCollectionPage } from '@/shared/http/page';
import {
  collectRunTranscripts,
  mergeThreadEvents,
  readHistoryEventPage,
  readRun,
  ResumeRequestSchema,
} from '@/features/conversations/model/conversation-run';
import type { ResumeRequest } from '@/features/conversations/model/conversation-run';
import type { StagedChatAttachment } from '../model/chat-attachments';
import {
  awaitingWechatDelivery,
  emptyRunScopes,
  emptyWechatReceipts,
} from './conversation-task-types';
import type {
  AmbiguousProposal,
  ChosenSkill,
  ConversationIdentity,
  ConversationTaskError,
  ConversationTaskRefs,
  RunScope,
  RunScopes,
  WechatDelivery,
  WechatReceipts,
} from './conversation-task-types';

export function useConversationHistoryLoader({
  refs,
  conversationId,
  setDocumentResults,
  setSelected,
  setRun,
  setError,
  setLiveReply,
  setLiveOriginal,
  setLiveSkill,
  setRetryResume,
  setSendUncertain,
  setSendRetryEligible,
  setAmbiguousProposal,
  setFoldChoice,
  replaceLiveAttachments,
}: {
  refs: ConversationTaskRefs;
  conversationId: string;
  setDocumentResults: Dispatch<SetStateAction<Record<string, DocumentApprovalDetail>>>;
  setSelected: Dispatch<SetStateAction<ConversationIdentity | null>>;
  setRun: Dispatch<SetStateAction<RunView | null>>;
  setError: Dispatch<SetStateAction<ConversationTaskError>>;
  setLiveReply: Dispatch<SetStateAction<boolean>>;
  setLiveOriginal: Dispatch<SetStateAction<string | null>>;
  setLiveSkill: Dispatch<SetStateAction<ChosenSkill | null>>;
  setRetryResume: Dispatch<SetStateAction<ResumeRequest | null>>;
  setSendUncertain: Dispatch<SetStateAction<boolean>>;
  setSendRetryEligible: Dispatch<SetStateAction<boolean>>;
  setAmbiguousProposal: Dispatch<SetStateAction<AmbiguousProposal | null>>;
  setFoldChoice: Dispatch<SetStateAction<'first' | 'second' | ''>>;
  replaceLiveAttachments: (next: StagedChatAttachment[]) => void;
}) {
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [messages, setMessages] = useState<MessageHistoryItem[]>([]);
  const [runs, setRuns] = useState<ConversationRunHistoryItem[]>([]);
  const [scopeState, setScopeState] = useState<{
    conversationId: string;
    scopes: RunScopes;
  } | null>(null);
  const runScopes =
    scopeState?.conversationId === conversationId ? scopeState.scopes : emptyRunScopes;
  const [receiptState, setReceiptState] = useState<{
    conversationId: string;
    receipts: WechatReceipts;
  } | null>(null);
  const wechatReceipts =
    receiptState?.conversationId === conversationId ? receiptState.receipts : emptyWechatReceipts;
  const [historyReady, setHistoryReady] = useState(false);
  const [reading, setReading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [effectsUnknown, setEffectsUnknown] = useState(false);

  const recordRunScopes = useCallback(function recordRunScopes(
    cid: string,
    observations: readonly Pick<RunView, 'run_id' | 'workspace' | 'workspaces'>[],
  ) {
    setScopeState((state) => {
      const existing = state?.conversationId === cid ? state.scopes : emptyRunScopes;
      let updates: Map<string, RunScope> | undefined;
      for (const { run_id, workspace, workspaces } of observations) {
        if (!workspace && !workspaces?.length) continue;
        const previous = (updates ?? existing).get(run_id);
        const nextScope: RunScope = { workspace, workspaces };
        if (previous && JSON.stringify(previous) === JSON.stringify(nextScope)) continue;
        (updates ??= new Map(existing)).set(run_id, nextScope);
      }
      return updates ? { conversationId: cid, scopes: updates } : state;
    });
  }, []);

  const recordWechatReceipts = useCallback(function recordWechatReceipts(
    cid: string,
    observations: readonly Pick<RunView, 'run_id' | 'wechat_delivery'>[],
  ) {
    setReceiptState((state) => {
      const existing = state?.conversationId === cid ? state.receipts : emptyWechatReceipts;
      let updates: Map<string, WechatDelivery> | undefined;
      for (const { run_id, wechat_delivery: delivery } of observations) {
        if (!delivery) continue;
        const previous = (updates ?? existing).get(run_id);
        // Admission, history and detail reads can finish in a different order.
        // A consumed permit never goes back to pending or changes its final result.
        if (
          previous === delivery ||
          (previous && !awaitingWechatDelivery(previous)) ||
          (previous === 'sending' && delivery === 'pending')
        )
          continue;
        (updates ??= new Map(existing)).set(run_id, delivery);
      }
      return updates ? { conversationId: cid, receipts: updates } : state;
    });
  }, []);

  function acceptEvent(event: ThreadEvent, text?: string) {
    if (!refs.mounted.current) return;
    const { conversation_id: cid, run_id: rid } = event.payload;
    if (refs.conversation.current !== cid)
      throw new Error('发送回执与原会话不匹配，未接纳新运行。');
    if (text !== undefined && event.type === 'thread.started' && !refs.selected.current) {
      refs.selected.current = { conversationId: cid, runId: rid };
      setSelected(refs.selected.current);
      refs.pendingSend.current = null;
      if (refs.pendingStorage.current) sessionStorage.removeItem(refs.pendingStorage.current);
      refs.pendingStorage.current = null;
      setSendUncertain(false);
      setSendRetryEligible(false);
      const destination = new URL(window.location.href);
      destination.searchParams.set('conversation_id', cid);
      destination.searchParams.set('run_id', rid);
      // Passing Next's internal history state would skip its URL-state synchronization.
      window.history.replaceState(null, '', destination);
      const version = refs.selectionVersion.current;
      const request = new AbortController();
      refs.admissionRead.current = request;
      void readRun(cid, rid, request.signal)
        .then((current) => {
          if (
            refs.mounted.current &&
            !request.signal.aborted &&
            version === refs.selectionVersion.current &&
            current.conversation_id === cid &&
            current.run_id === rid
          ) {
            recordWechatReceipts(cid, [current]);
            recordRunScopes(cid, [current]);
            setRun(current);
          }
        })
        .catch(() => {
          if (
            refs.mounted.current &&
            !request.signal.aborted &&
            version === refs.selectionVersion.current
          )
            setReadError('运行状态读取失败，请重新读取会话。');
        })
        .finally(() => {
          if (refs.admissionRead.current === request) refs.admissionRead.current = null;
        });
    }
    acceptBatch(rid, [event], text);
  }

  // History pages are identity-checked as a unit. Publish once, but preserve every
  // failure signal, including unknown effects on Runs other than the selected one.
  function acceptBatch(rid: string, incoming: ThreadEvent[], text?: string) {
    if (!incoming.length) return;
    let cursor = refs.cursors.current.get(rid) ?? 0;
    for (const event of incoming) {
      cursor = Math.max(cursor, event.seq);
      if (event.type !== 'thread.failed') continue;
      const detail = event.payload.error;
      if (detail.code === 'TOOL_EFFECT_UNKNOWN') {
        refs.unknown.current = true;
        setEffectsUnknown(true);
      }
      if (refs.selected.current?.runId !== rid) continue;
      const friendlyMessage =
        detail.code === 'HARNESS_CONTEXT_LIMIT'
          ? '本轮对话或工具调用内容较多，已超出本次容量限制，请新建对话或重试。'
          : detail.code === 'BUDGET_EXCEEDED'
            ? '本轮执行步数或用量已达上限，请继续发送或新建对话。'
            : detail.code === 'HARNESS_UNAVAILABLE'
              ? '模型服务暂时没有响应，请稍后重试。'
              : detail.code === 'TOOL_EFFECT_UNKNOWN'
                ? '部分操作执行结果暂未确认，请先检查后再决定是否重试。'
                : detail.message;
      setError(friendlyMessage);
      if (text !== undefined && detail.code === 'AMBIGUOUS_LOCAL_TIME' && detail.details) {
        const parsed = AmbiguousTimeDetailsSchema.safeParse(detail.details);
        if (parsed.success) {
          setAmbiguousProposal({ ...parsed.data, raw_text: text, source_run_id: rid });
          setFoldChoice('');
        }
      }
    }
    refs.cursors.current.set(rid, cursor);
    const merged = mergeThreadEvents(refs.events.current, incoming);
    if (merged === refs.events.current) return;
    refs.events.current = merged;
    setEvents(merged);
  }

  async function refresh(clearError = false) {
    const cid = refs.conversation.current;
    if (!refs.mounted.current) return;
    refs.read.current?.abort();
    refs.admissionRead.current?.abort();
    refs.receiptPoll.current?.abort();
    const request = new AbortController();
    refs.read.current = request;
    const version = refs.selectionVersion.current;
    const valid = () =>
      refs.mounted.current && !request.signal.aborted && version === refs.selectionVersion.current;
    setReading(true);
    if (clearError) setError(null);
    try {
      const history: ConversationRunHistoryItem[] = [];
      let next: string | null = null;
      do {
        const query: { format: 'tools-v1'; limit: string; cursor?: string } = {
          format: 'tools-v1',
          limit: '50',
          ...(next !== null ? { cursor: next } : {}),
        };
        const page = await readHistoryCollectionPage(
          api.api.v1
            .conversations({ id: encodeURIComponent(cid) })
            .runs.get({ query, fetch: { signal: request.signal } }),
          ConversationRunPageSchema,
        );
        if (!valid()) return;
        if (page.items.some((item) => item.conversation_id !== cid))
          throw new Error('运行列表会话归属不匹配，未接纳此页。');
        history.push(...page.items);
        next = page.next_cursor;
      } while (next !== null);
      recordWechatReceipts(cid, history);
      let target = refs.selected.current;
      if (!target && history.length && !refs.pendingSend.current) {
        target = { conversationId: cid, runId: history[history.length - 1]!.run_id };
        refs.selected.current = target;
        setSelected(target);
      }
      // Read every indexed Run: a selected completed Run cannot bypass another
      // suspended Run or an unknown document effect in this conversation.
      for (const item of history) {
        let after = refs.cursors.current.get(item.run_id) ?? 0;
        for (;;) {
          const page = await readHistoryEventPage(cid, item.run_id, after, request.signal);
          if (!valid()) return;
          acceptBatch(item.run_id, page.items);
          if (page.nextCursor === null) break;
          after = Number(page.nextCursor);
        }
        if (item.run_id !== target?.runId) {
          const historical = await readRun(cid, item.run_id, request.signal);
          if (!valid()) return;
          if (historical.conversation_id !== cid || historical.run_id !== item.run_id)
            throw new Error('历史运行身份不匹配，不能确认发送资格。');
          // The index can predate completion of another Run that blocks sending.
          item.status = historical.status;
          recordWechatReceipts(cid, [historical]);
          recordRunScopes(cid, [historical]);
          if (historical.document_effects?.some((effect) => effect.status === 'unknown')) {
            refs.unknown.current = true;
            setEffectsUnknown(true);
          }
        }
      }
      // Read the waiting point first: an approval observed there must also be
      // visible to the subsequent decision read, not paired with a stale card.
      const current = target ? await readRun(cid, target.runId, request.signal) : null;
      if (!valid()) return;
      if (current && (current.conversation_id !== cid || current.run_id !== target?.runId))
        throw new Error('运行身份不匹配，未接纳状态。');
      const transcripts = collectRunTranscripts(refs.events.current);
      const documents: Record<string, DocumentApprovalDetail> = {};
      const readDocument = async (rid: string, approvalId: string) => {
        const detail = DocumentApprovalDetailSchema.parse(
          await readEnvelope(
            await api.api.v1['document-approvals']({ id: encodeURIComponent(approvalId) }).get({
              fetch: { signal: request.signal },
            }),
          ),
        );
        if (!valid()) return;
        if (
          detail.approval_id !== approvalId ||
          detail.conversation_id !== cid ||
          detail.run_id !== rid
        )
          throw new Error('文档效果与原运行不匹配，不能确认发送资格。');
        documents[approvalId] = detail;
        if (detail.effect.status === 'unknown') {
          refs.unknown.current = true;
          setEffectsUnknown(true);
        }
      };
      for (const [rid, transcript] of transcripts) {
        for (const approval of transcript.approvals) {
          if (approval.kind !== 'document') continue;
          await readDocument(rid, approval.approvalId);
          if (!valid()) return;
        }
      }
      let replyPending = false;
      if (target && current) {
        // The waiting point can arrive after the last history event page.
        const waiting = current.waiting;
        if (
          waiting &&
          'approval_kind' in waiting &&
          waiting.approval_kind === 'document' &&
          documents[waiting.approval_id]?.run_id !== target.runId
        ) {
          await readDocument(target.runId, waiting.approval_id);
          if (!valid()) return;
        }
        recordWechatReceipts(cid, [current]);
        recordRunScopes(cid, [current]);
        setRun(current);
        if (current.document_effects?.some((effect) => effect.status === 'unknown')) {
          refs.unknown.current = true;
          setEffectsUnknown(true);
        }
        replyPending =
          current.status === 'running' ||
          current.status === 'suspended_approval' ||
          current.status === 'paused' ||
          (current.authorization_revision === 'delegation/1' &&
            (current.status === 'done' || current.status === 'cancelled') &&
            current.goal_result === null);
        const indexed = history.find((item) => item.run_id === current.run_id);
        if (
          current.authorization_revision === 'delegation/1' &&
          ['blocked', 'partial'].includes(current.goal_result?.status ?? '') &&
          current.goal_result?.clarification?.kind === 'time' &&
          indexed?.original.state === 'available'
        ) {
          const ambiguities = new Map(
            (current.reminder_time_errors ?? [])
              .filter((item) => item.error.code === 'AMBIGUOUS_LOCAL_TIME')
              .map((item) => [JSON.stringify(item.error.details), item.error.details]),
          );
          if (ambiguities.size === 1) {
            const details = AmbiguousTimeDetailsSchema.safeParse(ambiguities.values().next().value);
            if (details.success)
              setAmbiguousProposal({
                ...details.data,
                raw_text: indexed.original.message.content,
                source_run_id: current.run_id,
              });
          }
        }
        if (indexed) indexed.status = current.status;
        const stored = sessionStorage.getItem(`run-resume:${cid}:${target.runId}`);
        if (stored) {
          const parsed = ResumeRequestSchema.safeParse(JSON.parse(stored));
          if (parsed.success) setRetryResume(parsed.data);
        }
      }
      setDocumentResults((previous) => {
        // An inline decision may commit while a pending history read is in flight.
        let next = documents;
        for (const id in documents) {
          const detail = documents[id]!;
          const prior = previous[id];
          if (
            detail.state === 'pending' &&
            prior &&
            prior.state !== 'pending' &&
            prior.conversation_id === cid &&
            prior.run_id === detail.run_id
          ) {
            if (next === documents) next = { ...documents };
            next[id] = prior;
          }
        }
        return next;
      });
      // Keep released deltas visible unless a visible terminal archive replaces them.
      if (!refs.stream.current) {
        const archive: MessageHistoryItem[] = [];
        next = null;
        do {
          const query: { limit: string; cursor?: string } = {
            limit: '50',
            ...(next !== null ? { cursor: next } : {}),
          };
          const page = await readHistoryCollectionPage(
            api.api.v1
              .conversations({ id: encodeURIComponent(cid) })
              .messages.get({ query, fetch: { signal: request.signal } }),
            ConversationMessagePageSchema,
          );
          if (!valid()) return;
          archive.push(...page.items);
          next = page.next_cursor;
        } while (next !== null);
        setMessages(archive);
        setLiveReply(
          Boolean(
            replyPending &&
            target &&
            transcripts.get(target.runId)?.text &&
            !archive.some((message) => message.source_run_id === target.runId),
          ),
        );
        setLiveOriginal(null);
        setLiveSkill(null);
        replaceLiveAttachments([]);
      }
      setRuns(history);
      setHistoryReady(true);
      setReadError(null);
    } catch (failure) {
      if (valid())
        setReadError(failure instanceof Error ? failure.message : '无法读取会话与运行状态。');
    } finally {
      if (refs.read.current === request) refs.read.current = null;
      if (valid()) setReading(false);
    }
  }

  function resetHistory(sameConversation: boolean) {
    setEvents([]);
    setMessages([]);
    setRuns([]);
    if (!sameConversation) setReceiptState(null);
    setHistoryReady(false);
    setReading(true);
    setReadError(null);
    setEffectsUnknown(false);
  }

  return {
    events,
    messages,
    setMessages,
    runs,
    runScopes,
    wechatReceipts,
    historyReady,
    reading,
    setReading,
    readError,
    setReadError,
    effectsUnknown,
    recordRunScopes,
    recordWechatReceipts,
    acceptEvent,
    refresh,
    resetHistory,
  };
}
