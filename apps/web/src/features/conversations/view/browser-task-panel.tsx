'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import { ApiReadError } from '@/shared/http/client';
import {
  readBrowserTask,
  summarizePendingBrowserRequest,
  type BrowserBlockedResource,
  type BrowserCommand,
  type BrowserInput,
  type BrowserTaskState,
} from '../model/browser-task';
import type { ConversationTask } from '../viewmodel/use-conversation-task';

const keys = {
  Tab: 'Tab',
  'Shift+Tab': 'Shift+Tab',
  Enter: 'Enter',
  Escape: 'Esc',
  Space: '空格',
  Backspace: '退格',
  Delete: 'Delete',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
  'Control+a': '全选',
} as const;

const resourceTypeOrder: BrowserBlockedResource['type'][] = [
  'Script',
  'Stylesheet',
  'Image',
  'Font',
  'Media',
];

const resourceTypeLabels: Record<BrowserBlockedResource['type'], string> = {
  Script: '脚本',
  Stylesheet: '样式',
  Image: '图片',
  Font: '字体',
  Media: '媒体',
};

function groupBlockedResources(resources: BrowserBlockedResource[]) {
  const byOrigin = new Map<string, Map<BrowserBlockedResource['type'], number>>();
  for (const item of resources) {
    let counts = byOrigin.get(item.origin);
    if (!counts) {
      counts = new Map();
      byOrigin.set(item.origin, counts);
    }
    counts.set(item.type, (counts.get(item.type) ?? 0) + 1);
  }
  return [...byOrigin.entries()].map(([resourceOrigin, counts]) => {
    const host = URL.parse(resourceOrigin)?.host ?? resourceOrigin;
    const summary = resourceTypeOrder
      .filter((type) => counts.has(type))
      .map((type) => `${resourceTypeLabels[type]} ${counts.get(type)}`)
      .join('、');
    return { origin: resourceOrigin, host, summary };
  });
}

function isBrowserBusy(error: unknown): boolean {
  if (!(error instanceof ApiReadError) || error.status !== 409) return false;
  const details = error.details;
  if (!details || typeof details !== 'object' || !('reason' in details)) return false;
  return details.reason === 'browser_busy' || details.reason === 'busy';
}

function PrivateViewport({
  image,
  disabled,
  send,
}: {
  image: string;
  disabled: boolean;
  send: (input: BrowserInput) => void;
}) {
  const text = useRef<HTMLInputElement>(null);
  const remoteKey = useRef<HTMLSelectElement>(null);
  return (
    <div className="space-y-3" aria-label="私密浏览器视口">
      <p className="text-secondary-foreground">
        点击页面定位输入框，再发送下方文字。页面画面和私密输入不会加入聊天，也不会发给模型。
      </p>
      <button
        type="button"
        aria-label="远程浏览器页面，可点击或发送按键"
        aria-disabled={disabled}
        className="along-control block w-full overflow-hidden rounded-control p-0 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        onClick={(event) => {
          if (disabled || !event.detail) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
          send({ type: 'click', x, y });
        }}
        onKeyDown={(event) => {
          if (
            disabled ||
            event.repeat ||
            event.nativeEvent.isComposing ||
            event.altKey ||
            event.key === 'Tab'
          )
            return;
          const key =
            (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a'
              ? event.metaKey
                ? 'Meta+a'
                : 'Control+a'
              : event.ctrlKey || event.metaKey || event.shiftKey
                ? ''
                : event.key === ' '
                  ? 'Space'
                  : event.key;
          if (key !== 'Meta+a' && !Object.hasOwn(keys, key)) return;
          event.preventDefault();
          send({ type: 'key', key });
        }}
      >
        {/* A live, private PNG must not go through the Next image optimizer. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={`data:image/png;base64,${image}`}
          width={1280}
          height={800}
          draggable={false}
          className="block h-auto w-full"
          alt="任务浏览器的当前页面"
        />
      </button>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !text.current?.value) return;
          const value = text.current.value;
          text.current.value = '';
          send({ type: 'text', text: value });
        }}
      >
        <label className="font-medium" htmlFor="browser-private-text">
          仅发送到远程页面的文字
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="browser-private-text"
            ref={text}
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={2000}
            required
            disabled={disabled}
            className="along-control min-h-9 min-w-0 flex-1 rounded-control border border-separator bg-background px-2 text-base focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
          />
          <Button type="submit" variant="glass" color="default" disabled={disabled}>
            发送文字
          </Button>
        </div>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="glass"
          color="default"
          disabled={disabled}
          onClick={() => send({ type: 'scroll', delta: -500 })}
        >
          向上滚动
        </Button>
        <Button
          type="button"
          variant="glass"
          color="default"
          disabled={disabled}
          onClick={() => send({ type: 'scroll', delta: 500 })}
        >
          向下滚动
        </Button>
        <label className="sr-only" htmlFor="browser-remote-key">
          远程按键
        </label>
        <select
          id="browser-remote-key"
          ref={remoteKey}
          defaultValue="Tab"
          disabled={disabled}
          className="along-select along-control min-h-9 rounded-control border border-separator bg-background px-2 focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
        >
          {Object.entries(keys).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        <Button
          type="button"
          variant="glass"
          color="default"
          disabled={disabled}
          onClick={() => {
            if (remoteKey.current) send({ type: 'key', key: remoteKey.current.value });
          }}
        >
          发送按键
        </Button>
      </div>
    </div>
  );
}

type BrowserControls = Pick<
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

export function BrowserTaskPanel({ task, runId }: { task: BrowserControls; runId: string }) {
  const [snapshot, setSnapshot] = useState<BrowserTaskState | null>(null);
  const [fresh, setFresh] = useState(false);
  const [sending, setSending] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const mountedRef = useRef(true);
  const readRef = useRef<AbortController | null>(null);
  const actionRef = useRef<AbortController | null>(null);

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
    async function poll() {
      const request = new AbortController();
      readRef.current = request;
      let delay = 1800;
      try {
        const state = await readBrowserTask(runId, request.signal);
        if (!request.signal.aborted) {
          setSnapshot(state);
          setFresh(true);
          setReadError(null);
          if (state.state === 'human') delay = 1000;
        }
      } catch (failure) {
        if (!request.signal.aborted) {
          setFresh(false);
          if (!isBrowserBusy(failure)) {
            setSnapshot(null);
            setReadError('无法读取当前浏览器，请刷新状态。');
          }
        }
      } finally {
        if (readRef.current === request) readRef.current = null;
        if (active && !request.signal.aborted)
          timeout = window.setTimeout(() => void poll(), delay);
      }
    }
    void poll();
    return () => {
      active = false;
      window.clearTimeout(timeout);
      readRef.current?.abort();
    };
  }, [runId, sending, resuming, task.stopping, refreshKey]);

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
  const human = snapshot?.state === 'human';
  const humanGeneration = human ? snapshot?.generation : undefined;
  const blockedResources = snapshot?.blockedResources ?? [];
  const blockedOriginCovered = Boolean(
    snapshot?.blockedOrigin &&
    blockedResources.some((item) => item.origin === snapshot.blockedOrigin),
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

  async function command(action: BrowserCommand, next?: () => void) {
    if (!target || target.runId !== runId || disabled || actionRef.current) return;
    const request = new AbortController();
    actionRef.current = request;
    readRef.current?.abort();
    setSending(true);
    setActionError(null);
    try {
      const state = await task.controlBrowser(target, action, request.signal);
      if (!request.signal.aborted) {
        setSnapshot(state);
        setFresh(true);
        setReadError(null);
        next?.();
      }
    } catch (failure) {
      if (!request.signal.aborted) {
        setFresh(false);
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
        setRefreshKey((value) => value + 1);
      }
    }
  }

  async function manualResume() {
    if (!target || !waiting || resuming || sending || task.stopping) return;
    setResuming(true);
    setActionError(null);
    try {
      await task.resumeBrowser(target, waiting.checkpoint_id, waiting.approval_id);
    } catch {
      if (mountedRef.current) {
        setActionError(
          '已批准，但未能继续原浏览器任务。请核对状态后点击「继续原浏览器任务」重试。',
        );
      }
    } finally {
      if (mountedRef.current) {
        setResuming(false);
        setRefreshKey((value) => value + 1);
      }
    }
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
      void command(
        { op: 'decide', requestId: pending.requestId, digest: pending.digest, decision },
        !human && waiting ? () => void task.refresh(true) : undefined,
      );
      return;
    }
    // Model-mode one-click "批准并继续": Step 1 persists the exact frozen approval
    // decision (requestId + digest), then Step 2 explicitly resumes the same waiting
    // point in the same user click. Refresh/reconnect never auto-triggers either step.
    if (!waiting || target.runId !== runId || disabled || actionRef.current) return;
    const currentWaiting = waiting;
    const request = new AbortController();
    actionRef.current = request;
    readRef.current?.abort();
    setSending(true);
    setActionError(null);
    let approvedState: BrowserTaskState | null = null;
    try {
      const state = await task.controlBrowser(
        target,
        { op: 'decide', requestId: pending.requestId, digest: pending.digest, decision: 'approve' },
        request.signal,
      );
      if (!request.signal.aborted) {
        setSnapshot(state);
        setFresh(true);
        setReadError(null);
        approvedState = state;
      }
    } catch (failure) {
      if (!request.signal.aborted) {
        setFresh(false);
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
      }
    }
    if (
      !approvedState ||
      request.signal.aborted ||
      !mountedRef.current ||
      approvedState.state !== 'model' ||
      approvedState.pending?.requestId !== currentWaiting.approval_id ||
      approvedState.pending.status !== 'approved'
    ) {
      if (!request.signal.aborted && mountedRef.current) {
        setRefreshKey((value) => value + 1);
      }
      return;
    }
    setResuming(true);
    try {
      await task.resumeBrowser(target, currentWaiting.checkpoint_id, currentWaiting.approval_id);
    } catch {
      if (mountedRef.current) {
        setActionError(
          '已批准，但未能继续原浏览器任务。请核对状态后点击「继续原浏览器任务」重试。',
        );
        void task.refresh(false);
      }
    } finally {
      if (mountedRef.current) {
        setResuming(false);
        setRefreshKey((value) => value + 1);
      }
    }
  }

  const origin = snapshot?.origin;
  const viewport =
    human && origin && humanGeneration !== undefined && snapshot?.image
      ? { image: snapshot.image, generation: humanGeneration, origin }
      : null;
  return (
    <section
      className="min-w-0 space-y-3 border-y border-separator py-4 text-sm [overflow-wrap:anywhere]"
      aria-label="浏览器任务"
    >
      <h3 className="font-medium">浏览器任务</h3>
      <p role="status" className="text-secondary-foreground">
        {snapshot?.state === 'unavailable'
          ? '原浏览器不可用。如已结束，可在原回复查看已交付文件；不会自动重开或重放动作。'
          : human
            ? '当前由你控制。'
            : snapshot
              ? '当前由 Along 控制。'
              : '正在确认原浏览器状态。'}
        {sending
          ? ' 正在等待浏览器确认操作…'
          : resuming
            ? ' 已批准，正在继续原浏览器任务…'
            : !fresh && snapshot
              ? ' 正在读取最新状态，暂不能操作。'
              : ''}
      </p>
      {origin ? (
        <p>
          可信站点：
          <bdi className="font-mono" dir="ltr">
            {origin}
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
          disabled={sending || resuming || task.stopping}
          onClick={() => {
            setRefreshKey((value) => value + 1);
            void task.refresh(true);
          }}
        >
          刷新浏览器状态
        </Button>
        <Button
          type="button"
          variant="clear"
          color="default"
          disabled={task.stopping}
          onClick={() => void task.stop()}
        >
          {task.stopping ? '正在停止…' : '停止此浏览器任务'}
        </Button>
        {snapshot?.state === 'model' &&
        origin &&
        (!waiting || (pending && !run?.can_resume && !decided)) ? (
          <Button
            type="button"
            disabled={disabled || Boolean(waiting && !approvalReady)}
            onClick={() => void command({ op: 'takeover' })}
          >
            {pending ? '拒绝请求并接手' : '接手浏览器'}
          </Button>
        ) : null}
        {humanGeneration !== undefined ? (
          <Button
            type="button"
            disabled={disabled || Boolean(pending)}
            onClick={() =>
              void command(
                { op: 'return', generation: humanGeneration },
                waiting ? () => void task.refresh(true) : undefined,
              )
            }
          >
            交回 Along
          </Button>
        ) : null}
        {canManualResume ? (
          <Button
            type="button"
            disabled={
              sending ||
              resuming ||
              task.busy ||
              task.reading ||
              task.stopping ||
              task.streaming ||
              Boolean(task.readError) ||
              task.effectsUnknown
            }
            onClick={() => void manualResume()}
          >
            继续原浏览器任务
          </Button>
        ) : null}
      </div>
      {blockedResources.length ? (
        <div className="space-y-2 border-t border-separator pt-3">
          <p>
            此页面需要加载外部静态资源：
            {groupBlockedResources(blockedResources).map((group, index) => (
              <span key={group.origin}>
                {index > 0 ? '、' : ''}
                <bdi className="font-mono" dir="ltr">
                  {group.host}
                </bdi>
                （{group.summary}）
              </span>
            ))}
            。仅放行以上无凭据公开静态资源，不会授予站点操作或提交权限。
          </p>
          <Button
            type="button"
            disabled={disabled}
            onClick={() => {
              if (!blockedResources.length) return;
              void command({
                op: 'grant',
                scope: 'resources',
                resources: blockedResources.map(({ origin: itemOrigin, url }) => ({
                  origin: itemOrigin,
                  url,
                })),
              });
            }}
          >
            一键允许加载这些静态资源
          </Button>
          {blockedOriginCovered && snapshot?.blockedOrigin ? (
            <details className="text-secondary-foreground">
              <summary className="cursor-pointer">仍需完整访问此站点？</summary>
              <div className="mt-2">
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  disabled={disabled}
                  onClick={() => {
                    if (snapshot.blockedOrigin)
                      void command({ op: 'grant', origin: snapshot.blockedOrigin, scope: 'site' });
                  }}
                >
                  允许操作此站点
                </Button>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
      {snapshot?.blockedOrigin && !blockedOriginCovered ? (
        <div className="space-y-2">
          <p>
            已阻止访问{' '}
            <bdi className="font-mono" dir="ltr">
              {snapshot.blockedOrigin}
            </bdi>
            。仅为此次任务扩展范围，不会批准提交。
          </p>
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={disabled}
            onClick={() => {
              if (snapshot.blockedOrigin)
                void command({ op: 'grant', origin: snapshot.blockedOrigin, scope: 'site' });
            }}
          >
            允许操作此站点
          </Button>
        </div>
      ) : null}
      {pending && pendingSummary ? (
        <div
          className="min-w-0 space-y-2 border-t border-separator pt-3"
          aria-label="待批准的浏览器请求"
        >
          <p className="font-medium">
            {pending.status === 'approved'
              ? '已批准，尚未继续'
              : pending.status === 'rejected'
                ? '已拒绝；此请求不会发送。'
                : human
                  ? '确认发送此私密请求'
                  : '确认浏览器将发送的实际请求'}
          </p>
          <p className="text-foreground">{pendingSummary.title}</p>
          {!human && pendingSummary.fields.length > 0 ? (
            <dl className="space-y-1 rounded-control bg-muted/60 p-2 text-xs">
              {pendingSummary.fields.map((field, index) => (
                <div key={`${field.key}:${index}`} className="flex flex-wrap gap-x-2">
                  <dt className="font-medium text-secondary-foreground">{field.key}</dt>
                  <dd className="min-w-0 break-all text-foreground">{field.value}</dd>
                </div>
              ))}
              {pendingSummary.omittedFields > 0 ? (
                <p className="text-secondary-foreground">
                  其余 {pendingSummary.omittedFields} 项字段已折叠，可在下方原始请求中查看。
                </p>
              ) : null}
            </dl>
          ) : !human && pendingSummary.textPreview ? (
            <p className="rounded-control bg-muted/60 p-2 text-xs text-foreground">
              {pendingSummary.textPreview}
            </p>
          ) : !human ? (
            <p className="text-xs text-secondary-foreground">无请求正文。</p>
          ) : null}
          {pending.status === 'approved' && !human ? (
            <p className="text-xs text-secondary-foreground">
              原批准已记录，仅在点击「继续原浏览器任务」后才会发送一次；刷新页面不会自动发送。
            </p>
          ) : null}
          <details key={pending.digest}>
            <summary className="cursor-pointer text-secondary-foreground">
              {human ? '查看原始请求与冻结摘要（可能包含密码）' : '查看原始请求与冻结摘要'}
            </summary>
            <dl className="mt-2 space-y-1">
              <div>
                <dt>请求方法</dt>
                <dd className="font-mono">{pending.method}</dd>
              </div>
              <div>
                <dt>目标地址</dt>
                <dd>
                  <bdi className="font-mono" dir="ltr">
                    {pending.url}
                  </bdi>
                </dd>
              </div>
              <div>
                <dt>请求内容</dt>
                <dd className="whitespace-pre-wrap rounded-control bg-muted p-2 font-mono">
                  {pending.body || '无请求正文'}
                </dd>
              </div>
              <div>
                <dt>冻结摘要</dt>
                <dd className="font-mono" dir="ltr">
                  {pending.digest}
                </dd>
              </div>
            </dl>
          </details>
          {!decided ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={
                  disabled ||
                  (human ? !origin || blocked : !approvalReady || Boolean(run?.can_resume))
                }
                onClick={() => void decide('approve')}
              >
                {human ? '批准此次请求' : '批准并继续'}
              </Button>
              <Button
                type="button"
                variant="glass"
                color="default"
                disabled={disabled || (!human && (!approvalReady || Boolean(run?.can_resume)))}
                onClick={() => void decide('deny')}
              >
                拒绝此次请求
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {viewport ? (
        <PrivateViewport
          key={`${viewport.generation}:${viewport.origin}`}
          image={viewport.image}
          disabled={disabled || blocked || Boolean(pending)}
          send={(input) =>
            void command({
              op: 'human',
              origin: viewport.origin,
              generation: viewport.generation,
              input,
            })
          }
        />
      ) : human ? (
        <p>未确认可信站点和浏览器画面，暂不能输入。</p>
      ) : null}
    </section>
  );
}
