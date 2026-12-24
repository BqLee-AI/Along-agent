'use client';

import { useEffect, useRef, useState } from 'react';
import type { LocalBrowserLeaseView } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import { localBrowserLeaseStatusLabel, readLocalBrowserLease } from '../model/local-browser';
import type { ConversationTask } from '../viewmodel/use-conversation-task';

type LocalBrowserPanelControls = Pick<
  ConversationTask,
  | 'selected'
  | 'run'
  | 'streaming'
  | 'busy'
  | 'reading'
  | 'readError'
  | 'effectsUnknown'
  | 'stopping'
  | 'resumeBrowser'
  | 'refresh'
  | 'stop'
  | 'decideLocalBrowser'
  | 'grantLocalBrowserOrigin'
  | 'revokeLocalBrowser'
>;

function leaseStatusSummary(
  lease: LocalBrowserLeaseView | null,
  acting: boolean,
  resuming: boolean,
): string {
  if (lease?.status === 'revoked') return '本机标签页接管已停止，调试会话已断开。';
  if (lease?.status === 'expired') return '本机标签页租约已过期。';
  if (acting) return '正在同步本机标签页操作…';
  if (resuming) return '已批准，正在继续原浏览器任务…';
  if (lease) {
    return `当前接管站点：${lease.initial_origin}${lease.tab_title ? ` · ${lease.tab_title}` : ''}`;
  }
  return '正在确认本机 Chrome/Edge 标签页状态…';
}

export function LocalBrowserPanel({
  task,
  runId,
  leaseId,
}: {
  task: LocalBrowserPanelControls;
  runId: string;
  leaseId: string;
}) {
  const [lease, setLease] = useState<LocalBrowserLeaseView | null>(null);
  const [fresh, setFresh] = useState(false);
  const [acting, setActing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const mountedRef = useRef(true);
  const readRef = useRef<AbortController | null>(null);
  const actionRef = useRef<AbortController | null>(null);

  const target = task.selected;
  const run = task.run?.run_id === runId ? task.run : null;
  const runTerminal = Boolean(run && ['done', 'failed', 'cancelled'].includes(run.status));
  const controlsBusy = acting || resuming || task.stopping;

  const isRequestActive = (request: AbortController) =>
    !request.signal.aborted && mountedRef.current;
  const bumpRefresh = () => setRefreshKey((value) => value + 1);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (controlsBusy) return;
    let active = true;
    let timeout: number | undefined;
    async function poll() {
      const request = new AbortController();
      readRef.current = request;
      let shouldContinue = !runTerminal;
      try {
        const next = await readLocalBrowserLease(leaseId, request.signal);
        if (isRequestActive(request)) {
          setLease(next);
          setFresh(true);
          setReadError(null);
          if (next.status === 'revoked' || next.status === 'expired') shouldContinue = false;
        }
      } catch {
        if (isRequestActive(request)) {
          setFresh(false);
          setReadError('无法读取本机标签页租约状态，请刷新状态。');
        }
      } finally {
        if (readRef.current === request) readRef.current = null;
        if (active && shouldContinue && !request.signal.aborted) {
          timeout = window.setTimeout(() => void poll(), 1800);
        }
      }
    }
    void poll();
    return () => {
      active = false;
      if (timeout !== undefined) window.clearTimeout(timeout);
      readRef.current?.abort();
    };
  }, [leaseId, controlsBusy, runTerminal, refreshKey]);

  const waiting =
    run?.status === 'suspended_approval' &&
    run.waiting &&
    'approval_kind' in run.waiting &&
    run.waiting.approval_kind === 'browser'
      ? run.waiting
      : null;

  const leaseActive = lease?.status === 'open' || lease?.status === 'bound';
  const pending = leaseActive ? lease?.pending_action : undefined;
  const decided = pending?.status === 'approved' || pending?.status === 'rejected';
  const blockedOrigin = leaseActive ? lease?.blocked_origin : undefined;
  const disabled = !fresh || controlsBusy;
  const isApprovedMatch =
    pending?.status === 'approved' && waiting?.approval_id === pending.approval_id;
  const taskBlocked = task.busy || task.reading || Boolean(task.readError) || task.effectsUnknown;

  const approvalReady = Boolean(
    waiting &&
    pending &&
    !decided &&
    waiting.approval_id === pending.approval_id &&
    !task.streaming &&
    !taskBlocked,
  );
  // Allow manual resume when already approved (e.g. after reload or failed second phase),
  // without ever auto-dispatching resume on mount/refresh.
  const canManualResume = Boolean(
    target && waiting && leaseActive && (run?.can_resume || isApprovedMatch),
  );

  async function runAction<T>(
    work: (signal: AbortSignal) => Promise<T>,
    onSuccess: (result: T) => void,
    errorMessage: string,
    options: { markStaleOnError?: boolean; refreshOnFinally?: boolean } = {},
  ): Promise<{ aborted: boolean }> {
    const request = new AbortController();
    actionRef.current = request;
    readRef.current?.abort();
    setActing(true);
    setActionError(null);
    try {
      const result = await work(request.signal);
      if (isRequestActive(request)) onSuccess(result);
    } catch {
      if (isRequestActive(request)) {
        if (options.markStaleOnError) setFresh(false);
        setActionError(errorMessage);
      }
    } finally {
      if (actionRef.current === request) actionRef.current = null;
      if (isRequestActive(request)) {
        setActing(false);
        if (options.refreshOnFinally !== false) bumpRefresh();
      }
    }
    return { aborted: request.signal.aborted };
  }

  async function runResume(
    selectedTarget: NonNullable<LocalBrowserPanelControls['selected']>,
    checkpointId: string,
    approvalId: string,
    errorMessage: string,
    refreshOnError = false,
  ) {
    setResuming(true);
    try {
      await task.resumeBrowser(selectedTarget, checkpointId, approvalId);
    } catch {
      if (mountedRef.current) {
        setActionError(errorMessage);
        if (refreshOnError) void task.refresh(false);
      }
    } finally {
      if (mountedRef.current) {
        setResuming(false);
        bumpRefresh();
      }
    }
  }

  async function grantOrigin(origin: string) {
    if (!task.grantLocalBrowserOrigin || disabled || actionRef.current) return;
    await runAction(
      (signal) => task.grantLocalBrowserOrigin!(leaseId, origin, signal),
      (updated) => {
        setLease(updated);
        setFresh(true);
        setReadError(null);
      },
      '未能放行新站点，请刷新状态后确认。',
      { markStaleOnError: true },
    );
  }

  async function manualResume() {
    if (!target || !waiting || controlsBusy) return;
    setActionError(null);
    await runResume(
      target,
      waiting.checkpoint_id,
      waiting.approval_id,
      pending?.status === 'approved'
        ? '已批准，但未能继续原浏览器任务。请核对状态后点击「继续原浏览器任务」重试。'
        : '未能继续原浏览器任务。请核对状态后点击「继续原浏览器任务」重试。',
    );
  }

  async function decide(decision: 'approve' | 'deny') {
    if (
      !task.decideLocalBrowser ||
      !pending ||
      !target ||
      decided ||
      !waiting ||
      !approvalReady ||
      run?.can_resume ||
      disabled ||
      actionRef.current
    ) {
      return;
    }
    const currentWaiting = waiting;
    let approved = false;
    const { aborted } = await runAction(
      (signal) =>
        task.decideLocalBrowser!(
          leaseId,
          pending.approval_id,
          { digest: pending.digest, decision },
          signal,
        ),
      (receipt) => {
        setLease((current) =>
          current
            ? { ...current, pending_action: { ...pending, status: receipt.status } }
            : current,
        );
        approved = decision === 'approve' && receipt.status === 'approved';
      },
      '未能记录审批决定，请刷新状态后确认，不要重复提交。',
      { markStaleOnError: true, refreshOnFinally: false },
    );
    if (aborted || !mountedRef.current) return;
    if (decision === 'deny') {
      void task.refresh(true);
      bumpRefresh();
      return;
    }
    if (!approved) {
      bumpRefresh();
      return;
    }
    // One-click「批准并继续」: only after explicit approval succeeds, resume the exact checkpoint.
    await runResume(
      target,
      currentWaiting.checkpoint_id,
      currentWaiting.approval_id,
      '已批准，但未能继续原浏览器任务。请核对状态后点击「继续原浏览器任务」重试。',
      true,
    );
  }

  async function stopControl() {
    if (controlsBusy || actionRef.current) return;
    await runAction(
      async (signal) => {
        if (task.revokeLocalBrowser && leaseActive) {
          const updated = await task.revokeLocalBrowser(leaseId, 'web_user_stopped', signal);
          if (!signal.aborted && mountedRef.current) {
            setLease(updated);
            setFresh(true);
          }
        }
        if (!runTerminal) await task.stop();
      },
      () => undefined,
      '停止本机标签页控制失败，请重试或在扩展侧栏点击「停止控制」。',
    );
  }

  const statusText = lease ? localBrowserLeaseStatusLabel(lease) : '正在读取本机标签页状态';

  return (
    <section
      className="min-w-0 space-y-3 border-y border-separator py-4 text-sm [overflow-wrap:anywhere]"
      aria-label="本机标签页受控任务"
      data-testid="local-browser-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">本机标签页受控任务</h3>
        <span
          className="inline-flex items-center rounded-full border border-separator bg-muted/70 px-2.5 py-0.5 text-xs font-medium text-foreground"
          data-testid="local-browser-status"
        >
          {statusText}
        </span>
      </div>
      <p role="status" className="text-secondary-foreground">
        {leaseStatusSummary(lease, acting, resuming)}
      </p>
      {lease ? (
        <p className="text-xs text-muted-foreground">
          当前地址：
          <bdi className="font-mono" dir="ltr">
            {lease.current_url}
          </bdi>
        </p>
      ) : null}
      {readError ? <ErrorNotice message={readError} /> : null}
      {actionError ? <ErrorNotice message={actionError} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="glass"
          color="default"
          disabled={controlsBusy}
          onClick={() => {
            bumpRefresh();
            void task.refresh(true);
          }}
        >
          刷新状态
        </Button>
        {leaseActive || !runTerminal ? (
          <Button
            type="button"
            variant="clear"
            color="default"
            disabled={controlsBusy}
            data-testid="local-browser-stop"
            onClick={() => void stopControl()}
          >
            {acting || task.stopping ? '正在停止…' : '停止控制'}
          </Button>
        ) : null}
      </div>
      {blockedOrigin ? (
        <div
          className="space-y-2 rounded-control border border-separator bg-muted/40 p-3"
          data-testid="local-browser-origin-blocked"
        >
          <p className="font-medium">检测到跨站跳转</p>
          <p className="text-secondary-foreground">
            标签页已跳转到新站点{' '}
            <bdi className="font-mono" dir="ltr">
              {blockedOrigin}
            </bdi>
            ，操作已暂停。仅在你确认安全时放行该站点。
          </p>
          <Button
            type="button"
            disabled={disabled}
            data-testid="local-browser-grant-origin"
            onClick={() => void grantOrigin(blockedOrigin)}
          >
            允许继续控制此站点
          </Button>
        </div>
      ) : null}
      {pending ? (
        <div
          className="space-y-2 rounded-control border border-separator bg-muted/40 p-3"
          data-testid="local-browser-pending-action"
        >
          <p className="font-medium">待确认的高风险页面动作</p>
          <p>{pending.summary}</p>
          {pending.target_label ? (
            <p className="text-secondary-foreground">目标元素：{pending.target_label}</p>
          ) : null}
          <p className="text-xs text-secondary-foreground">
            页面地址：
            <bdi className="font-mono" dir="ltr">
              {pending.target_url}
            </bdi>
          </p>
          <p className="text-secondary-foreground">拦截原因：{pending.risk_reason}</p>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">技术校验摘要（SHA-256）</summary>
            <p className="mt-1 font-mono" dir="ltr">
              {pending.digest}
            </p>
          </details>
          {!decided && waiting && !run?.can_resume ? (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                type="button"
                disabled={disabled || !approvalReady}
                data-testid="local-browser-approve"
                onClick={() => void decide('approve')}
              >
                {acting ? '正在提交批准…' : resuming ? '正在继续…' : '批准并继续'}
              </Button>
              <Button
                type="button"
                variant="glass"
                color="default"
                disabled={disabled || !approvalReady}
                data-testid="local-browser-deny"
                onClick={() => void decide('deny')}
              >
                拒绝
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {canManualResume ? (
        <div className="space-y-2 border-t border-separator pt-3">
          <p className="text-secondary-foreground">
            {isApprovedMatch
              ? '该高风险动作已获批准。点击下方按钮显式继续原浏览器任务（页面刷新不会自动触发）。'
              : '该高风险动作的审批决定已记录。点击下方按钮显式继续原浏览器任务（页面刷新不会自动触发）。'}
          </p>
          <Button
            type="button"
            disabled={controlsBusy || taskBlocked}
            data-testid="local-browser-manual-resume"
            onClick={() => void manualResume()}
          >
            {resuming || task.busy ? '正在继续…' : '继续原浏览器任务'}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
