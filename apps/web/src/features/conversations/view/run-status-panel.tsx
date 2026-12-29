'use client';

import { useRef } from 'react';
import Link from '@/shell/view/workspace-link';
import type { GoalResult } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import type { ConversationTask } from '@/features/conversations/viewmodel/use-conversation-task';
import { AssistantMarkdown } from './assistant-markdown';

export function ScopePaths({ title, paths }: { title: string; paths: readonly string[] }) {
  return (
    <div className="min-w-0 space-y-2">
      <h4 className="font-medium">
        {title}{' '}
        <span className="text-sm text-muted-foreground">（登记范围 {paths.length} 项）</span>
      </h4>
      {paths.length ? (
        <ul className="space-y-1 font-mono text-sm [overflow-wrap:anywhere]">
          {paths.map((path) => (
            <li key={path}>{path || '工作区根目录'}</li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">无</p>
      )}
    </div>
  );
}

export function LeaveRunDialog({ task }: { task: ConversationTask }) {
  const returnFocus = useRef<HTMLElement | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={task.leaving} onOpenChange={task.setLeaving} disablePointerDismissal>
      <Dialog.Content
        role="alertdialog"
        showCloseButton={false}
        initialFocus={() => {
          const active =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          const menu = active?.closest<HTMLElement>('[role="menu"]');
          // Base UI labels a menu with its trigger, including during its closing transition.
          const triggerId = menu?.getAttribute('aria-labelledby');
          returnFocus.current = menu
            ? ((triggerId ? document.getElementById(triggerId) : null) ??
              document.querySelector<HTMLElement>(`[aria-controls="${menu.id}"]`) ??
              active)
            : active;
          return cancel.current;
        }}
        finalFocus={() => {
          const target = returnFocus.current;
          return target?.isConnected ? target : document.getElementById('main-content');
        }}
      >
        <Dialog.Header>
          <Dialog.Title>离开并断开当前执行连接？</Dialog.Title>
          <Dialog.Description>
            离开将断开当前执行连接，服务端按取消合同处理；已接受的设置、提醒或文件效果不会撤回。此提示不是停止回执，也不保证后台继续。
          </Dialog.Description>
        </Dialog.Header>
        <Dialog.Footer>
          <Dialog.Close render={<Button ref={cancel} variant="glass" color="default" />}>
            留在此页
          </Dialog.Close>
          <Button onClick={task.leave}>离开并断开</Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog>
  );
}

const goalStatusLabel: Record<GoalResult['status'], string> = {
  completed: '目标已完成',
  partial: '目标部分完成',
  blocked: '目标受阻',
  cancelled: '目标已停止',
  unknown: '目标结果未知',
};

const outcomeStatusLabel: Record<GoalResult['outcomes'][number]['status'], string> = {
  achieved: '已达成',
  not_done: '未完成',
  blocked: '受阻',
  unknown: '结果未知',
};

export function GoalResultPanel({
  result,
  showAnswer = true,
}: {
  result: GoalResult;
  showAnswer?: boolean;
}) {
  return (
    <section
      className="min-w-0 space-y-3 [overflow-wrap:anywhere]"
      aria-label="已保存的目标结果"
      data-testid="goal-result"
      data-goal-status={result.status}
    >
      <h3 className="font-medium">{goalStatusLabel[result.status]}</h3>
      {result.outcomes.length ? (
        <ul className="space-y-3">
          {result.outcomes.map((outcome, index) => (
            <li key={index} className="space-y-1" data-outcome-status={outcome.status}>
              <p>
                <span className="font-medium">{outcomeStatusLabel[outcome.status]}</span>
                {' · '}
                {outcome.description}
              </p>
              {outcome.receipt_refs.length ? (
                <details className="along-disclosure text-xs text-secondary-foreground">
                  <summary className="along-control min-h-8 max-lg:min-h-11 content-center hover:text-foreground">
                    已接受回执 · {outcome.receipt_refs.length}
                  </summary>
                  <ul className="space-y-1 font-mono">
                    {outcome.receipt_refs.map((reference) => (
                      <li key={reference}>{reference}</li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {result.clarification ? (
        <p className="whitespace-pre-wrap">需要补充：{result.clarification.question}</p>
      ) : null}
      {showAnswer ? (
        <details>
          <summary className="along-control min-h-11 content-center text-secondary-foreground hover:text-foreground">
            查看已保存的最终答复
          </summary>
          <AssistantMarkdown text={result.answer} />
        </details>
      ) : null}
    </section>
  );
}

export function RunStatusPanel({ task }: { task: ConversationTask }) {
  const { run, selected, effectsUnknown } = task;
  if (!selected) return null;
  const transcript = task.transcript.get(selected.runId);
  const goalResult = run?.goal_result ?? transcript?.goal_result;
  const reportSaved =
    run?.browser_report ?? task.runs.find((item) => item.run_id === selected.runId)?.browser_report;
  const answerVisible =
    Boolean(goalResult && task.liveReply) ||
    Boolean(
      goalResult &&
      task.messages.some(
        (message) => message.role === 'assistant' && message.content === goalResult.answer,
      ),
    );
  const waiting = run?.status === 'suspended_approval';
  const waitingPoint = run?.waiting;
  const document =
    waiting &&
    waitingPoint &&
    'approval_kind' in waitingPoint &&
    waitingPoint.approval_kind === 'document'
      ? task.documentResults[waitingPoint.approval_id]
      : undefined;
  const documentApproved =
    document?.approval_id === waitingPoint?.approval_id &&
    document?.state === 'approved' &&
    document.run_id === selected.runId &&
    document.conversation_id === selected.conversationId;
  const resumable = Boolean(
    run &&
    !['done', 'failed', 'cancelled'].includes(run.status) &&
    run.status !== 'paused' &&
    (run.can_resume || (run.execution_lifecycle !== 'server-owned' && task.retryResume)),
  );
  const showInlineClarification = Boolean(
    goalResult && !answerVisible && !reportSaved && goalResult.clarification,
  );
  const showWaiting = Boolean((waiting || resumable) && !run?.browser_use);
  if (
    !showWaiting &&
    !showInlineClarification &&
    !run?.document_effects?.length &&
    !run?.created_reminders?.length
  )
    return null;

  return (
    <section
      aria-label="此次运行事实"
      className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]"
    >
      {run?.document_effects?.length ? (
        <section className="space-y-3" aria-label="文件效果">
          <h3 className="font-medium">文件效果</h3>
          <ul className="space-y-3">
            {run.document_effects.map((effect) => (
              <li key={effect.invocation_id} className="space-y-1">
                <p className="font-mono">
                  {effect.workspace_id} · {effect.path}
                </p>
                <p>
                  {effect.status === 'verified'
                    ? '已保存并经新全文读取核对。'
                    : effect.status === 'applied'
                      ? '已记录写入，尚未经新全文读取核对。'
                      : effect.status === 'conflict'
                        ? effect.operation === 'create'
                          ? '目标名称已存在，此次未写入，也未覆盖。'
                          : '写前版本冲突，此次未写入。'
                        : effect.status === 'failed'
                          ? '创建未能发布，此次未写入。'
                          : '文件写入状态未确认。'}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {showInlineClarification && goalResult?.clarification ? (
        <p className="whitespace-pre-wrap text-sm">{goalResult.clarification.question}</p>
      ) : null}
      {run?.created_reminders?.length ? (
        <ul className="space-y-2" aria-label="此次已创建的提醒">
          {run.created_reminders.map((receipt) => (
            <li key={receipt.invocation_id}>
              <Link className="underline underline-offset-4" href={`/tasks/${receipt.task_id}`}>
                {receipt.original_note ?? '查看提醒'} · {receipt.wall_time} {receipt.timezone_id}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {showWaiting ? (
        <section
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/60 bg-muted/35 px-4 py-2.5"
          data-testid="run-waiting"
        >
          <p className="text-sm font-medium">
            {run?.can_resume
              ? '已确认，可继续执行'
              : documentApproved
                ? '已授权，当前无法继续执行'
                : '等待确认后继续'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={
                effectsUnknown ||
                task.busy ||
                task.reading ||
                Boolean(task.readError) ||
                task.stopping ||
                !run ||
                ['done', 'failed', 'cancelled'].includes(run.status) ||
                (!run.can_resume &&
                  (run.execution_lifecycle === 'server-owned' || !task.retryResume))
              }
              onClick={() => void task.resume()}
              data-testid="resume-run"
            >
              {task.busy ? '正在继续…' : '继续'}
            </Button>
            {!run?.can_resume ? (
              <Button
                size="sm"
                variant="glass"
                color="default"
                disabled={task.reading || task.busy || task.stopping}
                onClick={() => void task.refresh(true)}
              >
                {task.reading ? '正在读取…' : '读取最新状态'}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="clear"
              color="default"
              disabled={task.stopping || task.streaming}
              onClick={() => void task.stop()}
            >
              {task.stopping ? '正在停止…' : '停止'}
            </Button>
          </div>
        </section>
      ) : null}
    </section>
  );
}
