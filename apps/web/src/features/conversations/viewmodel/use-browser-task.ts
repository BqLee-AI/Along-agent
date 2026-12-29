'use client';

import { useEffect, useRef, useState } from 'react';
import { ApiReadError } from '@/shared/http/client';
import {
  readBrowserTask,
  summarizePendingBrowserRequest,
  type BrowserCommand,
  type BrowserInput,
  type BrowserTaskState,
} from '../model/browser-task';
import type { ConversationTask } from './conversation-task-types';

export type BrowserControls = Pick<
  ConversationTask,
  | 'selected'
  | 'run'
  | 'streaming'
  | 'busy'
  | 'reading'
  | 'readError'
  | 'effectsUnknown'
  | 'stopping'
  | 'controlBrowser'
  | 'resumeBrowser'
  | 'refresh'
  | 'stop'
>;

type PollState = { snapshot: BrowserTaskState | null; fresh: boolean; readError: string | null };

function isBrowserBusy(error: unknown): boolean {
  if (!(error instanceof ApiReadError) || error.status !== 409) return false;
  const details = error.details;
  return Boolean(
    details &&
    typeof details === 'object' &&
    'reason' in details &&
    (details.reason === 'browser_busy' || details.reason === 'busy'),
  );
}

export function useBrowserTask({ task, runId }: { task: BrowserControls; runId: string }) {
  const [poll, setPoll] = useState<PollState>({ snapshot: null, fresh: false, readError: null });
  const [sending, setSending] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const mountedRef = useRef(true);
  const readRef = useRef<AbortController | null>(null);
  const actionRef = useRef<AbortController | null>(null);
  const bumpRefresh = () => setRefreshKey((v) => v + 1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (sending || resuming || task.stopping) return;
    let active = true;
    let timeout: number;
    async function readState() {
      const request = new AbortController();
      readRef.current = request;
      let delay = 1800;
      try {
        const state = await readBrowserTask(runId, request.signal);
        if (!request.signal.aborted) {
          setPoll({ snapshot: state, fresh: true, readError: null });
          if (state.state === 'human') delay = 1000;
        }
      } catch (failure) {
        if (!request.signal.aborted) {
          setPoll((prev) =>
            isBrowserBusy(failure)
              ? { ...prev, fresh: false }
              : { snapshot: null, fresh: false, readError: '无法读取当前浏览器，请刷新状态。' },
          );
        }
      } finally {
        if (readRef.current === request) readRef.current = null;
        if (active && !request.signal.aborted)
          timeout = window.setTimeout(() => void readState(), delay);
      }
    }
    void readState();
    return () => {
      active = false;
      window.clearTimeout(timeout);
      readRef.current?.abort();
    };
  }, [runId, sending, resuming, task.stopping, refreshKey]);

  const { snapshot, fresh, readError } = poll;
  const target = task.selected;
  const run = task.run?.run_id === runId ? task.run : null;
  const waiting =
    run?.status === 'suspended_approval' &&
    run.waiting &&
    'approval_kind' in run.waiting &&
    run.waiting.approval_kind === 'browser'
      ? run.waiting
      : null;
  const pending = snapshot?.pending;
  const origin = snapshot?.origin ?? null;
  const human = snapshot?.state === 'human';
  const humanGeneration = human ? snapshot?.generation : undefined;
  const blockedResources = snapshot?.blockedResources ?? [];
  const blockedOriginCovered = Boolean(
    snapshot?.blockedOrigin && blockedResources.some((i) => i.origin === snapshot.blockedOrigin),
  );
  const blocked = Boolean(snapshot?.blockedOrigin);
  const decided = pending?.status === 'approved' || pending?.status === 'rejected';
  const disabled = !fresh || sending || resuming || task.stopping;
  const approvalReady = Boolean(
    waiting &&
    pending &&
    !decided &&
    waiting.approval_id === pending.requestId &&
    !task.streaming &&
    !task.busy &&
    !task.reading &&
    !task.readError &&
    !task.effectsUnknown,
  );
  // Keep manual retry available whenever a model-mode request was approved (even if
  // the second-phase resume failed before `run.can_resume` refreshed).
  const canManualResume = Boolean(
    target &&
    waiting &&
    snapshot?.state === 'model' &&
    (run?.can_resume ||
      (pending?.status === 'approved' && waiting.approval_id === pending.requestId)),
  );
  const pendingSummary = pending ? summarizePendingBrowserRequest(pending) : null;
  const viewport =
    human && origin && humanGeneration !== undefined && snapshot?.image
      ? { image: snapshot.image, generation: humanGeneration, origin }
      : null;

  async function dispatch(
    action: BrowserCommand,
    options: { after?: () => void; bump?: boolean } = {},
  ): Promise<BrowserTaskState | null> {
    if (!target || target.runId !== runId || disabled || actionRef.current) return null;
    const request = new AbortController();
    actionRef.current = request;
    readRef.current?.abort();
    setSending(true);
    setActionError(null);
    let result: BrowserTaskState | null = null;
    try {
      const state = await task.controlBrowser(target, action, request.signal);
      if (!request.signal.aborted) {
        setPoll({ snapshot: state, fresh: true, readError: null });
        options.after?.();
        result = state;
      }
    } catch (failure) {
      if (!request.signal.aborted) {
        setPoll((prev) => ({ ...prev, fresh: false }));
        setActionError(
          isBrowserBusy(failure)
            ? '浏览器正在处理上一个操作。请核对最新画面和状态后再操作。'
            : '没有确认此次浏览器操作。请核对当前状态，不要重复提交。',
        );
      }
    } finally {
      if (actionRef.current === request) actionRef.current = null;
      if (!request.signal.aborted) {
        setSending(false);
        // Restart even when React batches both sending updates after a fast command.
        if (options.bump !== false) bumpRefresh();
      }
    }
    return result;
  }

  async function resumeWaiting(
    currentWaiting: NonNullable<typeof waiting>,
    refreshOnFail: boolean,
  ) {
    if (!target) return;
    setResuming(true);
    try {
      await task.resumeBrowser(target, currentWaiting.checkpoint_id, currentWaiting.approval_id);
    } catch {
      if (mountedRef.current) {
        setActionError(
          '已批准，但未能继续原浏览器任务。请核对状态后点击「继续原浏览器任务」重试。',
        );
        if (refreshOnFail) void task.refresh(false);
      }
    } finally {
      if (mountedRef.current) {
        setResuming(false);
        bumpRefresh();
      }
    }
  }

  async function manualResume() {
    if (!target || !waiting || resuming || sending || task.stopping) return;
    setActionError(null);
    await resumeWaiting(waiting, false);
  }

  async function decide(decision: 'approve' | 'deny') {
    if (
      !pending ||
      !target ||
      decided ||
      (!human && (!waiting || !approvalReady || run?.can_resume))
    )
      return;
    if (human || decision === 'deny') {
      void dispatch(
        { op: 'decide', requestId: pending.requestId, digest: pending.digest, decision },
        { after: !human && waiting ? () => void task.refresh(true) : undefined },
      );
      return;
    }
    // Model-mode one-click "批准并继续": Step 1 persists the exact frozen approval
    // decision (requestId + digest), then Step 2 explicitly resumes the same waiting
    // point in the same user click. Refresh/reconnect never auto-triggers either step.
    if (!waiting || target.runId !== runId || disabled || actionRef.current) return;
    const currentWaiting = waiting;
    const approved = await dispatch(
      { op: 'decide', requestId: pending.requestId, digest: pending.digest, decision: 'approve' },
      { bump: false },
    );
    if (
      !approved ||
      !mountedRef.current ||
      approved.state !== 'model' ||
      approved.pending?.requestId !== currentWaiting.approval_id ||
      approved.pending.status !== 'approved'
    ) {
      if (mountedRef.current) bumpRefresh();
      return;
    }
    await resumeWaiting(currentWaiting, true);
  }

  return {
    snapshot,
    fresh,
    sending,
    resuming,
    readError,
    actionError,
    run,
    waiting,
    pending,
    pendingSummary,
    origin,
    human,
    humanGeneration,
    blockedResources,
    blockedOriginCovered,
    blocked,
    decided,
    disabled,
    approvalReady,
    canManualResume,
    viewport,
    refresh: () => {
      bumpRefresh();
      void task.refresh(true);
    },
    stop: () => void task.stop(),
    takeover: () => void dispatch({ op: 'takeover' }),
    returnToModel: () => {
      if (humanGeneration !== undefined)
        void dispatch(
          { op: 'return', generation: humanGeneration },
          { after: waiting ? () => void task.refresh(true) : undefined },
        );
    },
    grantResources: () => {
      if (blockedResources.length)
        void dispatch({
          op: 'grant',
          scope: 'resources',
          resources: blockedResources.map(({ origin: o, url }) => ({ origin: o, url })),
        });
    },
    grantSite: () => {
      if (snapshot?.blockedOrigin)
        void dispatch({ op: 'grant', origin: snapshot.blockedOrigin, scope: 'site' });
    },
    sendHumanInput: (input: BrowserInput) => {
      if (viewport)
        void dispatch({
          op: 'human',
          origin: viewport.origin,
          generation: viewport.generation,
          input,
        });
    },
    manualResume,
    decide,
  };
}
