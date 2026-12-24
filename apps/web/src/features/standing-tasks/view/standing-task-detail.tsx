'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ApiReadError } from '@/shared/http/client';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import {
  actOnStandingTask,
  foldChoices,
  getStandingRuns,
  standingError,
  standingHref,
  type StandingAction,
  type StandingTask,
} from '../model/standing-task';
import { useStandingResource, useStandingWrite } from '../viewmodel/use-standing-task';
import { StandingEditorLoader } from './standing-task-editor-loader';
import { StandingRunRow } from './standing-run-row';
import {
  cadenceLabel,
  deliveryLabels,
  linkClass,
  muted,
  StandingSchedule,
  taskLabels,
} from './standing-task-presentation';

const actions = { trial: '立即试跑', pause: '暂停', resume: '恢复', stop: '停用' };

export function StandingTaskDetail({
  task,
  runId,
  reminderStatus,
  reloadTasks,
  selectRun,
}: {
  task: StandingTask;
  runId?: string;
  reminderStatus?: string;
  reloadTasks: () => void;
  selectRun: (id: string) => void;
}) {
  const detail = useRef<HTMLElement>(null);
  const selectedRow = useRef<HTMLLIElement>(null);
  const [editing, setEditing] = useState(false);
  const [stopConfirmation, setStopConfirmation] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [action, setAction] = useState<StandingAction | null>(null);
  const write = useStandingWrite();
  const loadRuns = useCallback(
    (signal: AbortSignal) => getStandingRuns(task.id, signal, runId),
    [task.id, runId],
  );
  const runs = useStandingResource(loadRuns);
  const failedSchedule = write.error instanceof ApiReadError ? write.error.details : undefined;
  const foundRun = Boolean(runId && runs.value?.some((run) => run.id === runId));
  const waitingForRun = Boolean(runId && !foundRun && runs.loading);
  useEffect(() => {
    if (waitingForRun) return;
    // Deep links target the selected run once it has rendered, otherwise the task detail.
    (selectedRow.current ?? detail.current)?.scrollIntoView({
      block: 'start',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
        ? 'instant'
        : 'smooth',
    });
  }, [task.id, runId, foundRun, waitingForRun]);
  async function perform(next: StandingAction) {
    setAction(next);
    setReceipt(null);
    const result = await write.submit(next, (requestId) =>
      actOnStandingTask(task.id, next, requestId),
    );
    if (!result.ok) return;
    if ('runId' in result.value) {
      setReceipt('已记录试跑请求，请查看实际运行结果。');
      selectRun(result.value.runId);
    } else {
      setReceipt(`常事${taskLabels[result.value.status]}。`);
    }
    setStopConfirmation(false);
    reloadTasks();
    runs.reload();
  }
  return (
    <article
      ref={detail}
      className="along-workspace-card @container min-w-0 scroll-mt-4 space-y-4 p-4"
      aria-label="常事详情"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="type-title-md">{task.title}</h3>
          <p className={muted}>
            {task.botName} · {taskLabels[task.status]} · {cadenceLabel(task.cadence)} ·{' '}
            {task.timezone}
          </p>
        </div>
        <Link
          href={standingHref(undefined, undefined, reminderStatus)}
          className={linkClass}
          scroll={false}
        >
          收起详情
        </Link>
      </header>
      <dl className="type-body-sm grid gap-3 @lg:grid-cols-2">
        <div>
          <dt className={muted}>适用范围</dt>
          <dd className="whitespace-pre-wrap">{task.scope}</dd>
        </div>
        <div>
          <dt className={muted}>期望产出</dt>
          <dd className="whitespace-pre-wrap">{task.output}</dd>
        </div>
        <div>
          <dt className={muted}>交付方式</dt>
          <dd>
            {deliveryLabels[task.delivery]} ·{' '}
            {task.deliverOnlyOnChange ? '仅有实质变化时交付' : '每次成功核对交付私人草稿'}
          </dd>
        </div>
        <div>
          <dt className={muted}>模型目的地</dt>
          <dd>{task.destination.model_id}</dd>
        </div>
        <div>
          <dt className={muted}>外部行动提案</dt>
          <dd>
            {task.actionProposalPolicy?.enabled
              ? `已开启（仅建待批提案）：${task.actionProposalPolicy.allowedActions
                  .map((a) => (a === 'email_send' ? '发送邮件' : '新建飞书日程'))
                  .join('、')}`
              : '已关闭'}
          </dd>
        </div>
      </dl>
      <StandingSchedule task={task} />
      {receipt ? (
        <p role="status" className={muted}>
          {receipt}
        </p>
      ) : null}
      {write.error && !editing ? (
        <ErrorNotice message={standingError(write.error)}>
          {foldChoices(failedSchedule).map((choice) => (
            <p key={choice.fold_choice} className={muted}>
              {choice.display}
            </p>
          ))}
        </ErrorNotice>
      ) : null}
      {task.status !== 'stopped' && !editing ? (
        stopConfirmation ? (
          <div role="group" aria-label="确认停用常事" className="space-y-2">
            <p className={muted}>
              停用后不会再接纳新的运行，历史仍可查看。已经发生的动作无法撤回。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                color="danger"
                disabled={write.busy}
                onClick={() => void perform('stop')}
              >
                {write.busy ? '正在停用…' : '确认停用'}
              </Button>
              <Button
                type="button"
                variant="glass"
                color="default"
                disabled={write.busy}
                onClick={() => setStopConfirmation(false)}
              >
                返回
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            {task.status === 'active' ? (
              <Button type="button" disabled={write.busy} onClick={() => void perform('trial')}>
                {write.busy && action === 'trial' ? '正在提交…' : actions.trial}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={write.busy}
              onClick={() => setEditing(true)}
            >
              编辑常事
            </Button>
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={write.busy}
              onClick={() => void perform(task.status === 'active' ? 'pause' : 'resume')}
            >
              {write.busy && action !== 'trial'
                ? '正在提交…'
                : task.status === 'active'
                  ? actions.pause
                  : actions.resume}
            </Button>
            <Button
              type="button"
              variant="clear"
              color="default"
              disabled={write.busy}
              onClick={() => setStopConfirmation(true)}
            >
              {actions.stop}
            </Button>
          </div>
        )
      ) : null}
      {editing ? (
        <StandingEditorLoader
          embedded
          task={task}
          scheduleDetails={failedSchedule}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            write.reset();
            setReceipt('常事设置已更新。');
            reloadTasks();
            runs.reload();
          }}
        />
      ) : null}
      <section aria-label="运行记录" className="space-y-2 border-t border-separator pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="type-title-sm">运行记录</h4>
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={runs.loading}
            onClick={runs.reload}
          >
            刷新运行记录
          </Button>
        </div>
        {runs.error ? <ErrorNotice message={standingError(runs.error)} /> : null}
        {runs.loading ? (
          <p className={muted} role="status">
            正在读取运行记录…
          </p>
        ) : null}
        {runs.value?.length === 0 ? (
          <EmptyState title="暂无运行记录" description="到点运行和立即试跑的结果会记录在这里。" />
        ) : null}
        {runId && runs.value && !runs.loading && !foundRun ? (
          <p className={muted}>当前记录中找不到指定运行。</p>
        ) : null}
        {runs.value?.length ? (
          <ul className="divide-y divide-separator">
            {runs.value.map((run) => (
              <StandingRunRow
                key={run.id}
                taskId={task.id}
                run={run}
                selected={run.id === runId}
                ref={run.id === runId ? selectedRow : undefined}
              />
            ))}
          </ul>
        ) : null}
      </section>
    </article>
  );
}
