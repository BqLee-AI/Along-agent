'use client';

import { useCallback, useState } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ApiReadError } from '@/shared/http/client';
import Link from '@/shell/view/workspace-link';
import {
  actOnStandingTask,
  draftHref,
  foldChoices,
  getStandingRuns,
  standingError,
  standingHref,
  type StandingAction,
  type StandingRun,
  type StandingTask,
} from '../model/standing-task';
import { useStandingResource, useStandingWrite } from '../viewmodel/use-standing-task';
import { StandingEditorLoader } from './standing-task-editor-loader';
import {
  cadenceLabel,
  deliveryLabels,
  linkClass,
  muted,
  StandingSchedule,
  taskLabels,
} from './standing-task-presentation';

const actions = { trial: '立即试跑', pause: '暂停', resume: '恢复', stop: '停用' };
const runLabels: Record<StandingRun['status'], string> = {
  queued: '已排队',
  running: '运行中',
  silent: '无实质变化 · 静默',
  draft: '已生成私人草稿',
  blocked: '已拦截',
  budget: '后台额度不足',
  failed: '执行失败',
  interrupted: '执行中断',
  missed: '错过槽位',
};
const deliveryStatus: Record<NonNullable<StandingRun['delivery']>['status'], string> = {
  pending: '待投递',
  sending: '正在投递',
  accepted: '微信已受理',
  failed: '投递失败',
  unknown: '投递结果未知',
  skipped: '未投递',
  recorded: '已站内记录',
};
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
  const [editing, setEditing] = useState(false);
  const [stopConfirmation, setStopConfirmation] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [action, setAction] = useState<StandingAction | null>(null);
  const write = useStandingWrite();
  const loadRuns = useCallback(
    (signal: AbortSignal) => getStandingRuns(task.id, signal),
    [task.id],
  );
  const runs = useStandingResource(loadRuns);
  const failedSchedule = write.error instanceof ApiReadError ? write.error.details : undefined;
  const selectedRun = runs.value?.find((run) => run.id === runId);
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
    <article className="along-workspace-card min-w-0 space-y-4 p-4" aria-label="常事详情">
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
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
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
      </dl>
      <StandingSchedule task={task} />
      {receipt ? (
        <p role="status" className={muted}>
          {receipt}
        </p>
      ) : null}
      {write.error && !editing ? (
        <div className="space-y-1" role="alert">
          <p>{standingError(write.error)}</p>
          {foldChoices(failedSchedule).map((choice) => (
            <p key={choice.fold_choice} className={muted}>
              {choice.display}
            </p>
          ))}
        </div>
      ) : null}
      {task.status !== 'stopped' && !editing ? (
        stopConfirmation ? (
          <div role="group" aria-label="确认停用常事" className="space-y-2">
            <p className={muted}>
              停用后不会再接纳新的运行，历史仍可查看。已经发生的动作无法撤回。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={write.busy} onClick={() => void perform('stop')}>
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
        {runs.error ? <p role="alert">{standingError(runs.error)}</p> : null}
        {runs.loading ? (
          <p className={muted} role="status">
            正在读取运行记录…
          </p>
        ) : null}
        {runs.value?.length === 0 ? <p className={muted}>暂无运行记录。</p> : null}
        {runId && runs.value && !runs.loading && !selectedRun ? (
          <p className={muted}>当前记录中找不到指定运行。</p>
        ) : null}
        {runs.value?.length ? (
          <ul className="divide-y divide-separator">
            {runs.value.map((run) => (
              <li
                key={run.id}
                aria-current={run.id === runId ? 'true' : undefined}
                className={`space-y-1 rounded-control px-2 py-3${run.id === runId ? ' bg-muted' : ''}`}
              >
                <p className="flex flex-wrap items-center gap-2 text-sm">
                  <span>{run.trigger === 'trial' ? '立即试跑' : '到点运行'}</span>
                  <Badge variant="glass">{runLabels[run.status]}</Badge>
                  {run.id === runId ? <span className={muted}>所选运行</span> : null}
                </p>
                <p className={muted}>
                  {run.slotAt ? '触发槽位' : '记录时间'}：
                  <time dateTime={run.slotAt ?? run.startedAt}>{run.slotAt ?? run.startedAt}</time>
                </p>
                {run.reason ? <p className={muted}>{run.reason}</p> : null}
                {run.delivery ? (
                  <p className={muted}>
                    投递 · {deliveryLabels[run.delivery.channel]}：
                    {deliveryStatus[run.delivery.status]}
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-x-3">
                  {run.draftAvailable ? (
                    <a className={linkClass} href={draftHref(task.id, run.id)} download>
                      下载私人草稿
                    </a>
                  ) : null}
                  {run.delivery?.conversationId ? (
                    <Link
                      className={linkClass}
                      href={`/conversations?${new URLSearchParams({ conversation_id: run.delivery.conversationId })}`}
                    >
                      查看站内会话
                    </Link>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </article>
  );
}
