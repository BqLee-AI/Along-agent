'use client';

import { useRef, type ReactNode } from 'react';
import Link from '@/shell/view/workspace-link';
import {
  ArrowUp,
  Bell,
  FileText,
  Files,
  Globe,
  Image as ImageIcon,
  MessageSquare,
  Paperclip,
  Pause,
  Plus,
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import type { GoalResult } from '@along/contracts';
import { AnimatePresence, motion } from 'motion/react';
import { Dropdown } from '@lorelum/lumen-ui/components/dropdown';
import { Button } from '@lorelum/lumen-ui/components/button';
import { PromptInput } from '@lorelum/lumen-ui/pro/prompt-input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Radio } from '@lorelum/lumen-ui/components/radio';
import { ErrorNotice } from '@/shared/ui/page';
import { HintTooltip } from '@/shared/ui/hint-tooltip';
import {
  runStatusLabel,
  userPauseCanContinue,
} from '@/features/conversations/model/conversation-run';
import {
  compactCommand,
  shouldSubmitMessage,
  taskScopeBlockedReason,
} from '@/features/conversations/model/task';
import type { ConversationTask } from '@/features/conversations/viewmodel/use-conversation-task';
import { archivedReplyRuns, composerBlockedReason } from '../model/presentation';
import { formatLocalBrowserHost } from '../model/local-browser';
import { useComposerDisplay } from '../viewmodel/use-composer-display';
import { chatFileAccept } from '../model/chat-files';
import { chatBinaryAttachmentAccept } from '../model/chat-attachments';
import { instant, softSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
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
  const resumable = Boolean(
    run &&
    !['done', 'failed', 'cancelled'].includes(run.status) &&
    run.status !== 'paused' &&
    (run.can_resume || (run.execution_lifecycle !== 'server-owned' && task.retryResume)),
  );
  const paused = run?.status === 'paused' || run?.pause?.status === 'pending';
  const hasWorkspaceScope = Boolean(run?.workspace || run?.workspaces?.length);
  // Ordinary completed workspace runs expose their frozen permission summary inside the reply (i) popup.
  // Keep the run-facts fallback when no reply reliably represents the selected run (e.g. ambiguous legacy replies).
  const selectedRepresentedByReply =
    task.liveReply ||
    (hasWorkspaceScope &&
      [...archivedReplyRuns(task.messages, task.transcript).values()].includes(selected.runId));
  const showDetails =
    waiting ||
    resumable ||
    paused ||
    effectsUnknown ||
    run?.status === 'failed' ||
    run?.status === 'cancelled' ||
    Boolean(task.readError || task.error) ||
    (hasWorkspaceScope && !selectedRepresentedByReply);
  // Non-completed goals (including when a browser report was saved before cancellation) and
  // clarification prompts always render inline; completed ordinary replies expose outcomes,
  // receipts, and frozen workspace permissions inside the reply info popover.
  const showInlineGoal = Boolean(
    goalResult &&
    (goalResult.status !== 'completed' ||
      Boolean(goalResult.clarification) ||
      (!reportSaved && !answerVisible)),
  );
  if (
    !showDetails &&
    !showInlineGoal &&
    !run?.document_effects?.length &&
    !run?.created_reminders?.length
  )
    return null;

  return (
    <section
      aria-label="此次运行事实"
      className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]"
    >
      {effectsUnknown ? (
        <Alert role="alert" color="warning" variant="glass">
          <Alert.Content>
            <Alert.Title>可能已写入，原动作结果未知</Alert.Title>
            <Alert.Description>
              不能重做或另开同目标任务。请只读核对原事实，并联系本机维护者排查。
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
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
                          : '文件效果未知，可能已写入；不可自动重做。'}
                </p>
                {effect.status === 'conflict' &&
                effect.operation === 'create' &&
                goalResult?.outcomes.some((outcome) =>
                  outcome.create_resolution?.zero_write_invocation_ids.includes(
                    effect.invocation_id,
                  ),
                ) ? (
                  <p>此次撞名未写入；该目标的改名结果见已核对的文件及最终答复。</p>
                ) : null}
                <details className="along-disclosure text-xs text-secondary-foreground">
                  <summary className="along-control min-h-8 max-lg:min-h-11 content-center hover:text-foreground">
                    查看文件证据
                  </summary>
                  <p>
                    {effect.operation === 'create' ? '创建调用' : '写入调用'}：
                    {effect.invocation_id}
                  </p>
                  <p>新全文读取：{effect.read_invocation_id ?? '尚无'}</p>
                  <p>版本：{effect.version ?? '尚无'}</p>
                </details>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {goalResult ? (
        <>
          {showInlineGoal ? (
            <div className="py-2 text-sm">
              <GoalResultPanel result={goalResult} showAnswer={!answerVisible && !reportSaved} />
            </div>
          ) : null}
          <ul className="space-y-3" aria-label="此次已创建的提醒">
            {run?.created_reminders?.map((receipt) => (
              <li key={receipt.invocation_id} className="space-y-1">
                <Link className="underline underline-offset-4" href={`/tasks/${receipt.task_id}`}>
                  {receipt.original_note ?? '查看提醒'} · {receipt.wall_time} {receipt.timezone_id}
                </Link>
                <p className="text-xs text-secondary-foreground">
                  已保存；排期、触发和通知请查看任务的真实记录。
                </p>
                <details className="along-disclosure text-xs text-secondary-foreground">
                  <summary className="along-control min-h-8 max-lg:min-h-11 content-center hover:text-foreground">
                    查看创建回执
                  </summary>
                  <p className="font-mono">{receipt.invocation_id}</p>
                </details>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {run && paused ? (
        <section className="space-y-3 border-y border-separator py-4" aria-label="运行暂停控制">
          <p role="status" aria-live="polite" className="font-medium">
            {run.status === 'paused' ? '运行已暂停' : '已请求暂停，正在等待安全点'}
          </p>
          {run.pause?.status === 'pending' ? (
            <p className="text-secondary-foreground">
              当前模型流和已接受的工具操作仍需完成裁决；这不是停止或批准。
            </p>
          ) : run.status === 'paused' ? (
            <p className="text-secondary-foreground">
              {run.pause?.reason === 'runtime'
                ? '运行正在等待服务端处理压缩；读取和刷新不会继续运行。'
                : run.can_continue === false
                  ? '此运行所属协议已退役，无法继续执行；可只读查看或停止此运行。'
                  : '只有明确继续才会恢复此运行；读取和刷新不会继续。'}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {userPauseCanContinue(run) ? (
              <Button
                disabled={
                  task.busy ||
                  task.pauseBusy ||
                  task.stopping ||
                  task.streaming ||
                  task.reading ||
                  Boolean(task.readError) ||
                  effectsUnknown
                }
                onClick={() => void task.continuePaused()}
              >
                {task.busy ? '正在继续…' : '明确继续此运行'}
              </Button>
            ) : null}
            {run.pause || run.status === 'paused' ? (
              <Button
                variant="glass"
                color="default"
                disabled={task.reading}
                onClick={() => void task.refresh(true)}
              >
                {task.reading ? '正在读取…' : '读取最新状态'}
              </Button>
            ) : null}
            {run.status === 'paused' || run.pause?.status === 'pending' ? (
              <Button
                variant="clear"
                color="default"
                disabled={task.stopping}
                onClick={() => void task.stop()}
              >
                {task.stopping ? '正在停止…' : '停止此运行'}
              </Button>
            ) : null}
          </div>
        </section>
      ) : null}
      {(waiting || resumable) && !(run?.browser_use || run?.local_browser_lease_id) ? (
        <section className="space-y-4 border-y border-separator py-4" data-testid="run-waiting">
          <p className="font-medium">
            {run?.can_resume ? '已可继续原运行' : '此运行正在等待审阅或继续'}
          </p>
          <p className="text-secondary-foreground">
            {run?.authorization_revision === 'delegation/1'
              ? '请核对下方批准与结果。委托范围外的新增影响文件修改经精确预览后可一次授权并继续，授权不等于文件已保存；提醒按钮不会批准或执行文件修改。'
              : '请核对下方批准与结果。提醒可就地确认并继续；旧版文档批准需独立审阅并显式继续，批准不等于文件已保存。'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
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
              {task.busy
                ? '正在继续…'
                : run?.can_resume
                  ? '继续此运行'
                  : task.retryResume && run?.execution_lifecycle !== 'server-owned'
                    ? '重试原继续请求（同键）'
                    : '等待继续资格'}
            </Button>
            <Button
              variant="glass"
              color="default"
              disabled={task.reading}
              onClick={() => void task.refresh(true)}
            >
              {task.reading ? '正在读取…' : '读取最新状态'}
            </Button>
            <Button
              variant="clear"
              color="default"
              disabled={task.stopping || task.streaming}
              onClick={() => void task.stop()}
            >
              {task.stopping ? '正在停止…' : '停止此运行'}
            </Button>
          </div>
          {task.retryResume && run?.execution_lifecycle !== 'server-owned' ? (
            <p className="text-secondary-foreground">
              重试绑定原等待点与原请求键，不会创建新消息或重新批准。
            </p>
          ) : null}
        </section>
      ) : null}
      {showDetails ? (
        <details id="run-facts" className="py-1" data-testid="run-facts">
          <summary className="along-control min-h-8 max-lg:min-h-11 cursor-pointer content-center text-[13px] text-muted-foreground hover:text-foreground">
            {task.streaming ? '正在回复' : run ? runStatusLabel[run.status] : '运行状态尚未确认'} ·
            运行详情
          </summary>
          <div className="space-y-4 pb-3 pt-2">
            {run ? (
              <Badge variant="glass">
                {run.execution === 'harness'
                  ? run.workspace
                    ? '资料处理'
                    : 'Along 对话'
                  : '提醒提议'}{' '}
                · 第 {run.attempt_no} 次执行
              </Badge>
            ) : null}
            {run?.workspace ? (
              <div className="space-y-3">
                <h3>冻结资料范围：{run.workspace.label}</h3>
                <ScopePaths title="可读取" paths={run.workspace.readable_paths} />
                <ScopePaths title="可修改" paths={run.workspace.writable_paths} />
                <p className="text-secondary-foreground">
                  仅操作登记的受管文件；若为副本，不直接修改未登记原件。此摘要不会重新授权或扩大原运行范围。
                </p>
              </div>
            ) : null}
            {run?.workspaces?.map((workspace) => (
              <div className="space-y-3" key={workspace.workspace_id}>
                <h3>
                  冻结资料范围：{workspace.label} · {workspace.workspace_id}
                </h3>
                <ScopePaths title="可读取" paths={workspace.readable_paths} />
                <ScopePaths title="可修改" paths={workspace.writable_paths} />
                {workspace.output_directories?.length ? (
                  <>
                    <ScopePaths title="可创建文件的目录" paths={workspace.output_directories} />
                    <p className="text-secondary-foreground">
                      仅可创建新文件，不可覆盖已有名称或创建目录。
                    </p>
                  </>
                ) : null}
                <p className="text-secondary-foreground">
                  此摘要是本次运行冻结的范围，不会重新授权或扩大权限。
                </p>
              </div>
            ))}
            <dl className="space-y-2">
              <div>
                <dt className="text-secondary-foreground">会话</dt>
                <dd className="font-mono">{selected.conversationId}</dd>
              </div>
              <div>
                <dt className="text-secondary-foreground">运行</dt>
                <dd className="font-mono">{selected.runId}</dd>
              </div>
              {run ? (
                <div>
                  <dt className="text-secondary-foreground">本次执行</dt>
                  <dd className="font-mono">{run.attempt_id}</dd>
                </div>
              ) : null}
            </dl>
            <p className="text-secondary-foreground">
              刷新与历史链接只读取；停止不撤回已发生的效果，断开连接不是停止回执。
            </p>
            <div className="flex flex-wrap gap-3">
              <Button
                variant="glass"
                color="default"
                disabled={task.reading}
                onClick={() => void task.refresh(true)}
              >
                读取最新状态
              </Button>
            </div>
          </div>
        </details>
      ) : null}
    </section>
  );
}

export function TaskComposer({
  task,
  botName,
  children,
}: {
  task: ConversationTask;
  botName: string;
  children?: ReactNode;
}) {
  const reduced = useReducedContentMotion();
  const workspace = task.workspaces.find((item) => item.workspace_id === task.workspaceId);
  const textarea = useComposerDisplay(task.input);
  const composing = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const hasImageAttachment = task.attachments.some((item) => item.kind === 'image');
  const imageCapabilityWarning =
    hasImageAttachment && task.modelImageInput !== true
      ? task.modelImageInput === false
        ? '当前模型未启用图片输入（image_input），发送图片将被服务端拒绝；请先在模型设置中开启视觉能力或切换视觉模型，或移除图片附件。'
        : '当前模型未声明支持图片输入（image_input），若模型不支持视觉，服务端将拒绝本次带图发送。'
      : null;
  const skillValue = task.skill ? `${task.skill.id}:${task.skill.revision}` : '';
  const selectableSkills = task.readingSkills || task.skillReadError ? [] : task.availableSkills;
  const showPreviousSkill =
    skillValue !== '' &&
    !selectableSkills.some(({ id, revision }) => `${id}:${revision}` === skillValue);
  const command = compactCommand(task.input);
  const allowed = command
    ? task.compactAvailable && task.intent !== 'browser'
    : task.eligibility.allowed && !(task.ambiguousProposal && !task.foldChoice);
  const run = task.run;
  const isBrowserRun = Boolean(run?.browser_use || run?.local_browser_lease_id);
  const showInterrupt = !isBrowserRun && (task.streaming || run?.status === 'running');
  const pausePending = task.pauseBusy || run?.pause?.status === 'pending';
  const usePause =
    !isBrowserRun && run?.status === 'running' && (pausePending || (run.can_pause && !run.pause));
  const interruptLabel = usePause
    ? pausePending
      ? '正在暂停'
      : '暂停此运行'
    : task.stopping
      ? '正在停止'
      : '停止回复';
  const showReadRun =
    run?.status === 'running' &&
    !isBrowserRun &&
    run.execution_lifecycle === 'request-bound' &&
    !task.streaming &&
    !task.readError;
  const showStopFallback =
    usePause && run.pause?.status !== 'pending' && (task.pauseBusy || task.error);
  const idleScopeBlockedReason = taskScopeBlockedReason({
    intent: task.intent,
    reminderAllowed: task.reminderAllowed,
    documentAllowed: task.documentAllowed,
  });
  const blockedReason = command
    ? task.intent === 'browser'
      ? '请切换到普通对话后再使用 /compact。'
      : task.compactAvailable
        ? null
        : '当前压缩请求尚不可提交。'
    : composerBlockedReason({
        effectsUnknown: task.effectsUnknown,
        reading: task.reading,
        streaming: task.streaming,
        run: task.run,
        runs: task.runs,
        ambiguous: Boolean(task.ambiguousProposal && !task.foldChoice),
        active: task.active,
        eligibilityReason: task.eligibility.reason,
        idleBlockedReason: idleScopeBlockedReason ?? task.fileBlockedReason,
      });
  return (
    <section
      className="flex min-h-0 min-w-0 flex-col gap-2.5 text-sm leading-[22px] [@media(height<=30rem)]:gap-1"
      aria-label="对话输入"
      data-testid="chat-composer"
    >
      <input
        ref={fileInput}
        type="file"
        accept={chatFileAccept}
        multiple
        hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void task.addFiles(files);
        }}
      />
      {task.storageEnabled ? (
        <input
          ref={attachmentInput}
          type="file"
          accept={chatBinaryAttachmentAccept}
          multiple
          hidden
          data-testid="chat-attachment-input"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            void task.addAttachments(files);
          }}
        />
      ) : null}
      {/* Notices can grow independently of the glass input. Never scroll the send row out of view. */}
      <div className="min-h-0 space-y-2.5 overflow-y-auto overscroll-contain not-has-[>:not(:empty)]:hidden">
        {children}
        <AnimatePresence initial={false}>
          {imageCapabilityWarning ? (
            <motion.div
              key="composer-image-capability-warning"
              initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.985 }}
              transition={reduced ? instant : softSpring}
            >
              <Alert
                role="status"
                color="warning"
                variant="glass"
                data-testid="image-input-warning"
              >
                <Alert.Content>
                  <Alert.Title>图片输入能力提示</Alert.Title>
                  <Alert.Description>
                    <p>{imageCapabilityWarning}</p>
                    <div className="mt-2">
                      <Link
                        href="/models"
                        className="along-control inline-flex h-8 items-center rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground no-underline! hover:opacity-92"
                      >
                        前往模型设置
                      </Link>
                    </div>
                  </Alert.Description>
                </Alert.Content>
              </Alert>
            </motion.div>
          ) : null}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {task.fileError ? (
            <motion.div
              key="composer-file-error"
              initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.985 }}
              transition={reduced ? instant : softSpring}
            >
              <ErrorNotice message={task.fileError.message} />
            </motion.div>
          ) : null}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {task.error ? (
            <motion.div
              key="composer-task-error"
              id="task-form-error"
              initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.985 }}
              transition={reduced ? instant : softSpring}
            >
              <ErrorNotice message={task.error}>
                {task.modelConflictKind ? (
                  <Link
                    href="/models"
                    className="along-control inline-flex h-8 items-center rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground no-underline! hover:opacity-92"
                  >
                    前往模型设置
                  </Link>
                ) : null}
              </ErrorNotice>
            </motion.div>
          ) : null}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {task.readError ? (
            <motion.div
              key="composer-read-error"
              initial={reduced ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? undefined : { opacity: 0, y: -4 }}
              transition={reduced ? instant : softSpring}
              className="space-y-2"
            >
              <ErrorNotice message={`会话事实未完整读取，暂不能发送。${task.readError}`} />
              <Button
                variant="glass"
                color="default"
                disabled={task.reading}
                onClick={() => void task.refresh()}
              >
                重新读取会话
              </Button>
            </motion.div>
          ) : null}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {task.sendUncertain ? (
            <motion.div
              key="composer-send-uncertain"
              initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.985 }}
              transition={reduced ? instant : softSpring}
            >
              <Alert role="alert" color="warning" variant="glass">
                <Alert.Content>
                  <Alert.Title>
                    {task.sendRetryEligible ? '发送结果尚未确认' : '发送结果尚未确认（只读核对）'}
                  </Alert.Title>
                  <Alert.Description>
                    <p>
                      {task.sendRetryEligible
                        ? '先读取历史核实，不要另开同目标任务。仅可显式重试同一原文与请求键。'
                        : '存在遗留或不可安全重试的待确认发送记录。不会自动重发、改写授权范围或静默换键；请先读取当前会话历史核实原结果，核实前不要重复执行同一目标。'}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {task.sendRetryEligible ? (
                        <Button
                          variant="glass"
                          color="default"
                          disabled={task.busy || task.effectsUnknown}
                          onClick={() => void task.send(true)}
                        >
                          重试原发送（同键）
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="glass"
                        color="default"
                        disabled={task.reading}
                        onClick={() => void task.refresh()}
                      >
                        读取当前会话历史
                      </Button>
                    </div>
                  </Alert.Description>
                </Alert.Content>
              </Alert>
            </motion.div>
          ) : null}
        </AnimatePresence>
        {task.compactStatus ? (
          <div
            className="space-y-2 text-sm"
            role={task.compactStatus.message ? 'alert' : 'status'}
            aria-live="polite"
          >
            <p>
              {task.compactStatus.message ??
                (task.compactStatus.phase === 'submitting'
                  ? '正在提交压缩请求…'
                  : task.compactStatus.phase === 'waiting'
                    ? task.compactStatus.receipt?.status === 'published'
                      ? '摘要已保存，正在等待后续处理与运行裁决…'
                      : '压缩处理中，等待服务端状态…'
                    : task.compactStatus.receipt?.status === 'no_content'
                      ? '没有可压缩的历史。'
                      : task.compactStatus.receipt?.status === 'failed'
                        ? `压缩失败${task.compactStatus.receipt.error_code ? `：${task.compactStatus.receipt.error_code}` : '。'}`
                        : task.compactStatus.receipt?.status === 'cancelled'
                          ? '压缩已取消。'
                          : '压缩已完成；运行状态以原运行记录为准。')}
            </p>
            {task.compactStatus.receipt?.candidate_status === 'failed' ? (
              <p>部分记忆候选未能保存；已保存的摘要不会因此撤销。</p>
            ) : null}
            {task.compactStatus.phase === 'read_error' ? (
              <Button type="button" variant="glass" color="default" onClick={task.refreshCompact}>
                重新读取压缩状态
              </Button>
            ) : null}
            {task.compactRetryAllowed ? (
              <Button
                type="button"
                variant="glass"
                color="default"
                onClick={() => void task.retryCompact()}
              >
                重试原压缩请求（同键）
              </Button>
            ) : task.compactStatus.phase === 'uncertain' ? (
              <p>请保留此会话并联系维护者核对；不会自动创建新的压缩请求。</p>
            ) : null}
          </div>
        ) : null}
      </div>
      <PromptInput
        variant="glass"
        submitDisabled={!allowed}
        className="chat-composer flex min-h-0 min-w-0 shrink-0 flex-col gap-1.5 px-2.5 py-2 sm:px-3 sm:py-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (allowed) void task.send();
        }}
      >
        <div className="max-h-[var(--along-tools-max,32dvh)] min-h-0 space-y-3 overflow-y-auto overscroll-contain empty:hidden">
          {task.attachments.length ? (
            <ul
              aria-label="待发送附件"
              data-testid="staged-attachments"
              className="flex flex-wrap gap-2 px-0.5 pb-1"
            >
              {task.attachments.map((item, index) => (
                <li
                  key={item.objectId}
                  className="along-pop-in flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-separator/80 bg-muted/70 py-1 pl-1.5 pr-1 text-xs"
                >
                  {item.kind === 'image' && item.previewUrl ? (
                    <img
                      src={item.previewUrl}
                      alt={item.filename}
                      className="size-8 shrink-0 rounded-lg object-cover"
                    />
                  ) : item.kind === 'image' ? (
                    <ImageIcon aria-hidden="true" className="ml-1 size-4 shrink-0 text-brand-ink" />
                  ) : (
                    <FileText aria-hidden="true" className="ml-1 size-4 shrink-0 text-brand-ink" />
                  )}
                  <div className="min-w-0">
                    <p className="max-w-44 truncate font-medium" title={item.filename}>
                      {item.filename}
                    </p>
                    <p className="text-[11px] uppercase text-muted-foreground">
                      {item.kind} ·{' '}
                      {item.byteSize >= 1024 * 1024
                        ? `${(item.byteSize / (1024 * 1024)).toFixed(1)} MB`
                        : `${Math.max(1, Math.round(item.byteSize / 1024))} KB`}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="along-control grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-background focus-visible:outline-2 focus-visible:outline-ring max-lg:size-9"
                    disabled={task.active || task.uploadingAttachments}
                    aria-label={`移除附件 ${item.filename}`}
                    onClick={() => task.removeAttachment(index)}
                  >
                    <X aria-hidden="true" className="size-3" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {task.files.length ? (
            <ul aria-label="待发送文件" className="flex flex-wrap gap-1.5 px-0.5 pb-1">
              {task.files.map((file, index) => (
                <li
                  key={index}
                  className="along-pop-in flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-separator/80 bg-muted/70 pl-2.5 pr-1 text-xs"
                >
                  <Files aria-hidden="true" className="size-3.5 shrink-0 text-brand-ink" />
                  <span className="truncate" title={file.name}>
                    {file.name}
                  </span>
                  <button
                    type="button"
                    className="along-control grid size-6 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-background focus-visible:outline-2 focus-visible:outline-ring max-lg:size-9"
                    disabled={task.active}
                    aria-label={`移除 ${file.name}`}
                    onClick={() => task.removeFile(index)}
                  >
                    <X aria-hidden="true" className="size-3" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {task.intent !== 'browser' && (task.hasAssignedSkills || task.skill) ? (
            <div className="space-y-1 px-1 pb-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Label htmlFor="task-skill" className="shrink-0 text-sm">
                  本条消息的技能
                </Label>
                <select
                  id="task-skill"
                  className="along-select along-control min-h-8 min-w-0 max-w-full rounded-control border border-separator bg-background px-2 text-sm focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
                  value={skillValue}
                  disabled={task.busy || task.sendUncertain}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (!value) {
                      task.setSkill(null);
                      return;
                    }
                    const item = selectableSkills.find(
                      ({ id, revision }) => `${id}:${revision}` === value,
                    );
                    if (item) {
                      task.setSkill({ id: item.id, revision: item.revision, name: item.name });
                    }
                  }}
                >
                  <option value="">由 Bot 按需加载（不指定技能）</option>
                  {showPreviousSkill && task.skill ? (
                    <option value={skillValue} disabled>
                      {task.skill.name} · 版本 {task.skill.revision}（待重新选择）
                    </option>
                  ) : null}
                  {selectableSkills.map((item) => (
                    <option
                      key={item.id}
                      value={`${item.id}:${item.revision}`}
                      title={item.description}
                    >
                      {item.name} · 版本 {item.revision}
                      {selectableSkills.some(
                        (other) => other.id !== item.id && other.name === item.name,
                      )
                        ? ` · ${item.description} (${item.id.slice(0, 8)})`
                        : ''}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  size="icon"
                  title="刷新可用技能"
                  aria-label="刷新可用技能"
                  disabled={task.readingSkills}
                  onClick={() => void task.refreshSkills()}
                >
                  <RefreshCw className="size-4" aria-hidden="true" />
                </Button>
              </div>
              {task.readingSkills ? (
                <p role="status" className="text-sm text-muted-foreground">
                  正在读取可用技能…
                </p>
              ) : task.skillReadError ? (
                <ErrorNotice message={task.skillReadError} />
              ) : !task.availableSkills.length ? (
                <p className="text-sm text-muted-foreground">此 Bot 当前没有可用技能。</p>
              ) : null}
            </div>
          ) : null}
          <AnimatePresence initial={false}>
            {task.intent !== 'chat' ? (
              <motion.div
                key={`tool-chip-${task.intent}`}
                initial={reduced ? false : { opacity: 0, y: 6, scale: 0.94 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.94 }}
                transition={reduced ? instant : softSpring}
                className="flex flex-wrap items-center gap-2 px-0.5"
              >
                <span
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-brand/35 bg-(--along-selection)/75 py-0.5 pl-2.5 pr-1 text-xs font-medium text-brand-ink"
                  data-testid="selected-tool"
                >
                  {task.intent === 'reminder' ? (
                    <Bell className="size-3.5" aria-hidden="true" />
                  ) : task.intent === 'browser' ? (
                    <Globe className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Files className="size-3.5" aria-hidden="true" />
                  )}
                  {task.intent === 'reminder'
                    ? '创建提醒'
                    : task.intent === 'browser'
                      ? '浏览器任务'
                      : '处理资料'}
                  <Button
                    type="button"
                    variant="clear"
                    color="default"
                    size="icon"
                    className="size-6 rounded-full"
                    disabled={task.active}
                    aria-label="移除工具，返回普通对话"
                    onClick={() => task.setIntent('chat')}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </Button>
                </span>
              </motion.div>
            ) : null}
          </AnimatePresence>
          {(task.localBrowserLeases?.length ?? 0) > 0 && task.setSelectedLocalBrowserLeaseId ? (
            <div
              className="flex flex-wrap items-center gap-1.5 px-0.5"
              data-testid="local-browser-lease-picker"
            >
              <span className="text-xs text-muted-foreground">本机标签页：</span>
              {task.localBrowserLeases!.map((lease) => {
                const selected = task.selectedLocalBrowserLeaseId === lease.id;
                const label = lease.tab_title
                  ? `${formatLocalBrowserHost(lease.initial_origin)} · ${lease.tab_title}`
                  : formatLocalBrowserHost(lease.initial_origin);
                return (
                  <button
                    key={lease.id}
                    type="button"
                    aria-pressed={selected}
                    disabled={task.active}
                    data-testid={`local-browser-lease-chip-${lease.id}`}
                    className={
                      selected
                        ? 'along-control inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-brand/45 bg-(--along-selection)/80 px-2.5 py-0.5 text-xs font-medium text-brand-ink focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50'
                        : 'along-control inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-separator bg-muted/60 px-2.5 py-0.5 text-xs text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50'
                    }
                    onClick={() =>
                      task.setSelectedLocalBrowserLeaseId?.(selected ? null : lease.id)
                    }
                  >
                    <Globe className="size-3 shrink-0" aria-hidden="true" />
                    <span className="max-w-56 truncate" title={lease.current_url}>
                      {label}
                    </span>
                    {selected ? <X className="size-3 shrink-0" aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          {task.intent === 'browser' ? (
            <div className="space-y-1 px-1">
              <Label htmlFor="browser-start-url">起始公开 HTTPS 地址</Label>
              <input
                id="browser-start-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                aria-describedby="browser-start-help"
                className="along-control block min-h-9 w-full rounded-control border border-separator bg-background px-2 text-base focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
                placeholder="https://example.com/"
                disabled={task.active}
                value={task.browserUrl}
                onChange={(event) => task.setBrowserUrl(event.currentTarget.value)}
              />
              <p id="browser-start-help" className="text-sm text-secondary-foreground">
                只对本条消息开启独立浏览器。请在下方描述目标，不要在聊天中输入密码或验证码。
              </p>
            </div>
          ) : null}
          {task.intent === 'document' ? (
            <section
              className="space-y-3 pb-3"
              aria-label="资料范围"
              aria-busy={task.workspaceState === 'loading'}
            >
              <Label htmlFor="workspace" className="text-sm">
                选择已登记资料
              </Label>
              <Select
                items={[
                  { value: '', label: '请选择资料范围' },
                  ...task.workspaces.map((item) => ({
                    value: item.workspace_id,
                    label: item.label,
                  })),
                ]}
                value={task.workspaceId}
                disabled={task.active || task.workspaceState !== 'ready'}
                onValueChange={(value) => {
                  if (value !== null) task.setWorkspaceId(value);
                }}
              >
                <Select.Trigger id="workspace" className="w-full max-w-full" variant="glass">
                  <Select.Value />
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="">请选择资料范围</Select.Item>
                  {task.workspaces.map((item) => (
                    <Select.Item key={item.workspace_id} value={item.workspace_id}>
                      {item.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select>
              {task.workspaceState === 'loading' ? (
                <p role="status" className="along-feedback text-sm text-secondary-foreground">
                  正在读取登记…
                </p>
              ) : null}
              {task.workspaceError ? <ErrorNotice message={task.workspaceError} /> : null}
              {task.workspaceState === 'ready' && !task.workspaces.length ? (
                <p className="text-sm text-secondary-foreground">
                  没有可选登记，请查看账户中的本机维护说明。不能输入任意宿主路径。
                </p>
              ) : null}
              <details className="py-1 text-sm" data-testid="workspace-scope">
                <summary className="along-control min-h-8 max-lg:min-h-11 content-center hover:text-brand-ink">
                  {workspace && task.workspaceState === 'ready'
                    ? `${workspace.label} · 查看登记范围`
                    : '资料登记与范围说明'}
                </summary>
                <div className="space-y-3 pb-3 pt-2">
                  <p>
                    只操作此登记的受管文件；若为副本，不直接修改未登记原件。委托范围内已授权的修改或创建会直接执行；范围外新增影响需先核对精确预览并一次授权后继续（授权不等于已保存）；历史或旧版文档批准仍需独立审阅并显式继续。
                  </p>
                  {workspace && task.workspaceState === 'ready' ? (
                    <>
                      <ScopePaths title="可读取" paths={workspace.readable_paths} />
                      <ScopePaths title="可修改" paths={workspace.writable_paths} />
                      {workspace.output_directories?.length ? (
                        <>
                          <ScopePaths
                            title="可创建文件的目录"
                            paths={workspace.output_directories}
                          />
                          <p className="text-secondary-foreground">
                            仅可创建新文件，不可覆盖已有名称或创建目录。
                          </p>
                        </>
                      ) : null}
                      {!workspace.writable_paths.length && !workspace.output_directories?.length ? (
                        <p>此资料登记当前为只读范围，可提出只读资料任务。</p>
                      ) : null}
                    </>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      disabled={task.workspaceState === 'loading'}
                      onClick={() => void task.readWorkspaces()}
                    >
                      重新读取登记
                    </Button>
                    <Link
                      className="inline-flex min-h-8 max-lg:min-h-11 items-center text-brand-ink underline"
                      href="/account"
                    >
                      账户与本机维护说明
                    </Link>
                  </div>
                </div>
              </details>
            </section>
          ) : null}
          {task.intent === 'reminder' && task.reminderAllowed ? (
            <p id="task-help" className="text-sm text-secondary-foreground">
              请包含日期、年份、时间与时区（或明确相对时长）。未指定时沿用已确认时区，不从浏览器猜测；本人委托内明确且具备资格的提醒会直接创建，存在缺口或重复时刻时再向你澄清。
            </p>
          ) : null}
          {task.intent !== 'browser' && task.clarificationSourceId && !task.ambiguousProposal ? (
            <Button
              type="button"
              variant="glass"
              color="default"
              aria-pressed={task.clarificationReply}
              disabled={task.active}
              onClick={() => task.setClarificationReply(!task.clarificationReply)}
            >
              补充上一个问题
            </Button>
          ) : null}
          {task.ambiguousProposal ? (
            <fieldset className="space-y-2 p-3">
              <legend className="text-sm font-medium">此时刻出现两次，请选择</legend>
              <p className="text-sm">
                {task.ambiguousProposal.wall_time}（{task.ambiguousProposal.timezone_id}
                ）。选择本身不会创建提醒。
              </p>
              <Radio.Group<'first' | 'second' | ''>
                name="fold-choice"
                aria-label="选择重复时刻"
                value={task.foldChoice}
                onValueChange={task.setFoldChoice}
              >
                {task.ambiguousProposal.candidates.map((candidate) => (
                  <Label className="min-h-8 max-lg:min-h-11 gap-3" key={candidate.fold_choice}>
                    <Radio value={candidate.fold_choice} />
                    {candidate.fold_choice === 'first' ? '第一次' : '第二次'}（偏移{' '}
                    {candidate.offset_seconds > 0 ? '+' : ''}
                    {candidate.offset_seconds} 秒）
                  </Label>
                ))}
              </Radio.Group>
            </fieldset>
          ) : null}
        </div>
        <Label htmlFor="task-message" className="sr-only">
          发给 {botName} 的消息
        </Label>
        <div className="flex min-w-0 items-end gap-2">
          <div className="flex shrink-0 items-center pb-0.5">
            <Dropdown>
              <HintTooltip
                title="添加文件或切换工具"
                description={
                  task.pendingNewsEditionId
                    ? '发送简报后可添加文件或切换工具模式。'
                    : '上传本地文件，或切换到创建提醒、使用登记资料和浏览器任务模式。'
                }
                side="top"
                align="start"
              >
                <Dropdown.Trigger
                  render={
                    <Button
                      type="button"
                      variant="clear"
                      color="default"
                      size="icon"
                      className="chat-composer-tool size-9 shrink-0 rounded-full border-0 bg-muted/65! shadow-none!"
                    />
                  }
                  disabled={task.active || Boolean(task.pendingNewsEditionId)}
                  aria-label="添加文件或工具"
                  data-testid="chat-tools"
                >
                  <Plus className="size-4" aria-hidden="true" />
                </Dropdown.Trigger>
              </HintTooltip>
              <Dropdown.Content
                align="start"
                side="top"
                sideOffset={10}
                className="min-w-52 max-w-[calc(100vw-24px)]"
                aria-label="对话工具"
              >
                {task.storageEnabled ? (
                  <Dropdown.Item
                    className="min-h-8 max-lg:min-h-11 gap-3"
                    disabled={
                      task.intent === 'browser' ||
                      task.intent === 'document' ||
                      task.files.length > 0 ||
                      task.uploadingAttachments
                    }
                    data-testid="upload-multimodal-attachment"
                    onClick={() => attachmentInput.current?.click()}
                  >
                    <Paperclip className="size-4" aria-hidden="true" />
                    上传图片或办公文档
                  </Dropdown.Item>
                ) : null}
                <Dropdown.Item
                  className="min-h-8 max-lg:min-h-11 gap-3"
                  disabled={
                    task.intent === 'browser' ||
                    task.intent === 'document' ||
                    task.attachments.length > 0
                  }
                  onClick={() => fileInput.current?.click()}
                >
                  <Files className="size-4" aria-hidden="true" />
                  添加本地文本文件
                </Dropdown.Item>
                {(
                  [
                    { value: 'reminder', label: '创建提醒', icon: Bell },
                    { value: 'document', label: '使用已登记目录', icon: Files },
                    { value: 'browser', label: '开启浏览器任务', icon: Globe },
                    { value: 'chat', label: '普通对话', icon: MessageSquare },
                  ] as const
                )
                  .filter(
                    ({ value }) =>
                      value === 'chat' ||
                      (value === 'reminder'
                        ? task.reminderAllowed
                        : value === 'browser'
                          ? task.browserAllowed
                          : task.documentAllowed),
                  )
                  .map(({ value, label, icon: Icon }) => (
                    <Dropdown.Item
                      key={value}
                      className="min-h-8 max-lg:min-h-11 gap-3"
                      onClick={() => task.setIntent(value)}
                      disabled={
                        (value === 'browser' &&
                          Boolean(task.files.length || task.attachments.length || task.skill)) ||
                        (value === 'document' &&
                          Boolean(task.files.length || task.attachments.length))
                      }
                    >
                      <Icon className="size-4" aria-hidden="true" />
                      {label}
                    </Dropdown.Item>
                  ))}
                <Dropdown.Separator />
                <p className="max-w-52 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  搜索公开文档可能使用从问题提取的搜索词，请勿输入敏感信息。
                </p>
              </Dropdown.Content>
            </Dropdown>
          </div>
          <PromptInput.Textarea
            ref={textarea}
            id="task-message"
            aria-label={`发给 ${botName} 的消息`}
            rows={1}
            autoSize={false}
            submitOnEnter={false}
            className="max-h-[var(--along-input-max,11rem)] min-h-9 min-w-0 flex-1 resize-none overflow-y-auto border-0 bg-transparent! px-1.5 py-1.5 text-[15px] leading-6 shadow-none! outline-none ring-0! placeholder:text-muted-foreground/80 focus-visible:ring-0"
            placeholder={
              task.files.length || task.attachments.length
                ? `告诉 ${botName} 怎样处理这些文件或图片`
                : task.intent === 'document'
                  ? '你希望如何处理这些资料？'
                  : task.intent === 'reminder'
                    ? '你希望什么时候提醒什么？'
                    : task.intent === 'browser'
                      ? '你希望浏览器完成什么任务？'
                      : `和 ${botName} 聊天…`
            }
            value={task.input}
            disabled={task.sendUncertain || task.admitting}
            aria-describedby={`task-ai-note${blockedReason ? ' task-send-reason' : ''}${task.intent === 'reminder' && task.reminderAllowed ? ' task-help' : ''}${task.error ? ' task-form-error' : ''}`}
            onChange={(event) => task.setInput(event.target.value)}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onKeyDown={(event) => {
              if (
                shouldSubmitMessage({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  isComposing: composing.current || event.nativeEvent.isComposing,
                  keyCode: event.nativeEvent.keyCode,
                })
              ) {
                event.preventDefault();
                if (allowed) event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="flex shrink-0 items-center gap-1.5 pb-0.5">
            {showInterrupt ? (
              <HintTooltip
                title={usePause ? (pausePending ? '正在暂停' : '在安全点暂停') : '停止当前回复'}
                description={
                  usePause
                    ? '在下一个安全点暂停任务，稍后可从断点继续执行。'
                    : '立即终止本次生成；已经产生的操作结果不会回滚。'
                }
                side="top"
              >
                <Button
                  type="button"
                  size="icon"
                  variant="glass"
                  color="default"
                  className="size-9 shrink-0 rounded-full"
                  disabled={
                    !task.selected || task.stopping || (usePause && (pausePending || task.reading))
                  }
                  aria-label={interruptLabel}
                  onClick={() => void (usePause ? task.pause() : task.stop())}
                  data-testid={usePause ? 'pause-reply' : 'stop-reply'}
                >
                  {usePause ? (
                    <Pause className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Square className="along-feedback size-3 fill-current" aria-hidden="true" />
                  )}
                </Button>
              </HintTooltip>
            ) : null}
            {!showInterrupt || command ? (
              <Button
                type="submit"
                size="icon"
                color="primary"
                className="chat-composer-send size-9 shrink-0 rounded-full bg-none! shadow-none!"
                disabled={!allowed}
                aria-label={
                  command
                    ? '执行压缩命令'
                    : task.intent === 'browser'
                      ? '启动浏览器任务'
                      : '发送消息'
                }
                data-testid="send-message"
              >
                <ArrowUp className="along-feedback size-4" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>
      </PromptInput>
      <div className="max-h-[max(1rem,12dvh)] shrink-0 space-y-2.5 overflow-y-auto overscroll-contain">
        {showReadRun || showStopFallback ? (
          <div className="flex flex-wrap gap-2">
            {showReadRun ? (
              <Button
                type="button"
                size="sm"
                variant="clear"
                color="default"
                disabled={task.reading}
                onClick={() => void task.refresh(true)}
              >
                {task.reading ? '正在读取…' : '读取最新状态'}
              </Button>
            ) : null}
            {showStopFallback ? (
              <Button
                type="button"
                size="sm"
                variant="clear"
                color="default"
                disabled={!task.selected || task.stopping}
                onClick={() => void task.stop()}
              >
                {task.stopping ? '正在停止' : '停止此运行'}
              </Button>
            ) : null}
          </div>
        ) : null}
        {blockedReason ? (
          <p id="task-send-reason" className="px-1 text-xs leading-5 text-muted-foreground">
            {blockedReason}
          </p>
        ) : null}
        <p
          id="task-ai-note"
          className="px-1 text-center text-[11px] leading-4 text-muted-foreground/75"
        >
          内容由 AI 生成，仅供参考。
        </p>
      </div>
    </section>
  );
}
