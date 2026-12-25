'use client';

import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Link from '@/shell/view/workspace-link';
import { ArrowDown, Bell, Brain, Files, Globe, Sparkles } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import {
  dockSpring,
  instant,
  softSpring,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { ErrorNotice } from '@/shared/ui/page';
import { BotAvatar } from '@/shared/ui/workspace-icons';
import type { TaskIntent } from '../model/task';
import type { ConversationKind, PersonalBot } from '../model/personal-bot';
import { conversationHref, runStatusLabel } from '../model/conversation-run';
import { archivedReplyRuns } from '../model/presentation';
import { useConversationTask } from '../viewmodel/use-conversation-task';
import { useConversationPresentation } from '../viewmodel/use-conversation-presentation';
import { useConversationScroll } from '../viewmodel/use-conversation-scroll';
import { useComposerFocus } from '../viewmodel/use-composer-display';
import { AccountModelGuideBanner } from '@/features/model-settings/view/model-setup-guide';
import {
  BotPermissionGuideBanner,
  filterUnresolvedMissingPermissions,
} from './bot-permission-guide';
import { ConversationReplies } from './conversation-messages';
import { BrowserTaskPanel } from './browser-task-panel';
import { DesktopApprovalPanel } from './desktop-approval-panel';
import { RunResults } from './run-results';
import { LeaveRunDialog, RunStatusPanel, TaskComposer } from './task-views';
import { ProactiveConversation } from '@/features/proactive-service/view/proactive-conversation';

interface ConversationPaneProps {
  bot: PersonalBot;
  userAvatar?: string | null;
  conversationId: string;
  conversationKind: ConversationKind;
  runId: string | null;
  initialIntent: TaskIntent | null;
  newsEditionId?: string;
  creatingConversation: boolean;
  header: (blockNewConversation: boolean) => ReactNode;
  onEditBot?: () => void;
  onEditBotPermissions?: () => void;
  onMessageAdmitted?: () => void;
}

export default function ConversationPane(props: ConversationPaneProps) {
  if (props.conversationKind === 'ordinary') return <OrdinaryConversation {...props} />;

  return (
    <section
      className="along-chat-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      aria-label={`与 ${props.bot.config.name} 的对话`}
    >
      {props.header(false)}
      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-6"
        role="region"
        aria-label="主动事项内容"
        tabIndex={0}
      >
        <div className="mx-auto w-full max-w-2xl pt-6 pb-8 sm:pt-10 sm:pb-12">
          <ProactiveConversation conversationId={props.conversationId} bot={props.bot} />
        </div>
      </div>
    </section>
  );
}

function OrdinaryConversation({
  bot,
  userAvatar,
  conversationId,
  runId,
  initialIntent,
  newsEditionId,
  creatingConversation,
  header,
  onEditBot,
  onEditBotPermissions,
  onMessageAdmitted,
}: ConversationPaneProps) {
  const readOnly = bot.read_only === true;
  const task = useConversationTask({
    botId: bot.id,
    conversationId,
    runId,
    initialIntent,
    newsEditionId,
    readOnly,
    toolIds: bot.config.tool_ids,
    workspaceIds: bot.config.workspace_ids,
    skillIds: bot.config.skill_ids,
    modelSelection: bot.config.model_selection,
    onMessageAdmitted,
  });
  const { entries, blockedRuns, needsAction } = useConversationPresentation(task);
  const selected = task.selected;
  const selectedRun =
    task.run?.run_id === selected?.runId
      ? task.run
      : task.runs.find((item) => item.run_id === selected?.runId);
  const activeBrowserRun =
    selectedRun?.browser_use && !['done', 'failed', 'cancelled'].includes(selectedRun.status)
      ? selectedRun.run_id
      : null;
  const activeDesktopApproval =
    selected &&
    task.run?.run_id === selected.runId &&
    task.run.status === 'suspended_approval' &&
    task.run.waiting &&
    'approval_kind' in task.run.waiting &&
    task.run.waiting.approval_kind === 'desktop'
      ? {
          conversationId: selected.conversationId,
          runId: task.run.run_id,
          checkpointId: task.run.waiting.checkpoint_id,
          approvalId: task.run.waiting.approval_id,
        }
      : null;
  const replyRuns = useMemo(
    () => archivedReplyRuns(task.messages, task.transcript),
    [task.messages, task.transcript],
  );
  const researchInChat = new Set(replyRuns.values());
  if (task.liveReply && !task.streaming && selected) researchInChat.add(selected.runId);
  // Centered empty stage: keep the composer nestled directly below the Bot hero
  // while the conversation has no messages yet, then dock it smoothly to the bottom once active.
  const isEmptyStage =
    !readOnly &&
    !task.messages.length &&
    !task.liveReply &&
    !task.openingPending &&
    !task.wechatReceipts.size &&
    !task.reading &&
    !task.readError &&
    !blockedRuns.length &&
    !activeBrowserRun &&
    !activeDesktopApproval &&
    !task.admitting &&
    !task.run &&
    !entries.length;
  // Re-attach ResizeObserver once the scrolling chat viewport mounts out of the empty stage.
  const scroll = useConversationScroll(conversationId, !isEmptyStage);
  const reduced = useReducedContentMotion();
  const focusComposer = useComposerFocus();
  const fileDragDepth = useRef(0);
  const [fileDrag, setFileDrag] = useState(false);
  const hasDraft = Boolean(task.input.trim());
  const toolsBlockedByNews = Boolean(task.pendingNewsEditionId);

  const showModelGuide = !readOnly && !task.modelConflictKind;
  const openBotPermissions = onEditBotPermissions ?? onEditBot;
  const missingPermissions = useMemo(
    () =>
      filterUnresolvedMissingPermissions(
        task.missingPermissionsRejection ?? task.run?.missing_permissions ?? [],
        bot.config,
      ),
    [task.missingPermissionsRejection, task.run?.missing_permissions, bot.config],
  );
  const showPermissionGuide =
    !readOnly && Boolean(openBotPermissions) && missingPermissions.length > 0;
  const composerBlock = (
    // Keep native disabled propagation, but don't let fieldset's anonymous content box
    // break flex shrinking between the viewport cap and the scrollable notices.
    <fieldset disabled={creatingConversation} className="contents">
      <motion.div
        layoutId="along-composer-shell"
        layout="position"
        transition={reduced ? instant : dockSpring}
        className="mx-auto flex min-h-0 w-full min-w-0 max-w-2xl flex-col"
      >
        <TaskComposer task={task} botName={bot.config.name}>
          <AnimatePresence initial={false}>
            {showPermissionGuide ? (
              <motion.div
                key="composer-permission-guide"
                initial={reduced ? false : { opacity: 0, y: 8, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={reduced ? undefined : { opacity: 0, y: -6, scale: 0.985 }}
                transition={reduced ? instant : softSpring}
              >
                <BotPermissionGuideBanner
                  permissions={missingPermissions}
                  compact
                  onEditBot={openBotPermissions}
                />
              </motion.div>
            ) : null}
          </AnimatePresence>
          <AnimatePresence initial={false}>
            {showModelGuide ? (
              <motion.div
                key="composer-model-guide"
                className="empty:hidden"
                initial={reduced ? false : { opacity: 0, y: 8, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={reduced ? undefined : { opacity: 0, y: -6, scale: 0.985 }}
                transition={reduced ? instant : softSpring}
              >
                <AccountModelGuideBanner
                  botSelection={bot.config.model_selection}
                  compact
                  onEditBot={onEditBot}
                />
              </motion.div>
            ) : null}
          </AnimatePresence>
          {task.pendingNewsEditionId ? (
            <div className="mb-2 px-2 text-sm text-secondary-foreground">
              首条消息将附上
              <Link
                href={`/news/editions/${task.pendingNewsEditionId}`}
                className="mx-1 text-brand-ink underline"
              >
                本期新闻简报
              </Link>
              。
            </div>
          ) : null}
        </TaskComposer>
      </motion.div>
    </fieldset>
  );

  return (
    <section
      className="along-chat-canvas relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden lg:flex-1 [&_[data-slot=markdown]]:text-[14.5px]! [&_[data-slot=markdown]]:leading-[1.7]! [&_[data-slot=markdown]_a]:text-brand-ink!"
      data-testid="conversation-chat"
      aria-label={`与 ${bot.config.name} 的对话`}
      onDragEnter={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (readOnly) return;
        fileDragDepth.current++;
        setFileDrag(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect =
          readOnly || task.active || creatingConversation ? 'none' : 'copy';
      }}
      onDragLeave={() => {
        fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
        if (!fileDragDepth.current) setFileDrag(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (readOnly) return;
        fileDragDepth.current = 0;
        setFileDrag(false);
        if (!task.active && !creatingConversation && event.dataTransfer.files.length) {
          void task.addFiles(Array.from(event.dataTransfer.files));
          focusComposer();
        }
      }}
    >
      <AnimatePresence>
        {!readOnly && fileDrag && !task.active && !creatingConversation ? (
          <motion.div
            key="file-drag-overlay"
            initial={reduced ? false : { opacity: 0, scale: 0.985 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? undefined : { opacity: 0, scale: 0.985 }}
            transition={reduced ? instant : softSpring}
            className="pointer-events-none absolute inset-3 z-20 grid place-items-center rounded-[20px] border border-dashed border-brand/55 bg-background/80 font-medium text-foreground backdrop-blur-md"
          >
            松开以添加文件
          </motion.div>
        ) : null}
      </AnimatePresence>
      {isEmptyStage ? (
        <>
          {header(task.admitting || task.streaming)}
          <div
            className="flex min-h-0 flex-1 flex-col items-center justify-center-safe overflow-y-auto px-3 py-8 sm:px-6"
            data-testid="chat-scroll"
          >
            <div className="along-page-enter along-stagger mx-auto flex w-full max-w-2xl flex-col items-center gap-6">
              <div
                className="flex flex-col items-center gap-3.5 text-center"
                data-testid="chat-greeting"
              >
                <div className="along-hero-aura">
                  <BotAvatar
                    id={bot.id}
                    avatar={bot.config.avatar}
                    className="size-16 shadow-[0_12px_28px_-12px_rgba(24,48,35,0.28)]"
                  />
                </div>
                <div className="space-y-1.5">
                  <h2 className="type-headline-md sm:type-headline-lg tracking-[-0.025em]">
                    {bot.config.name}
                  </h2>
                  {bot.config.introduction ? (
                    <p className="mx-auto max-w-md whitespace-pre-wrap text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]">
                      {bot.config.introduction}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="w-full" data-testid="composer-dock">
                {composerBlock}
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  className="along-prompt-chip inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-xs font-medium text-foreground/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                  disabled={task.active || creatingConversation || hasDraft || toolsBlockedByNews}
                  onClick={() => {
                    if (task.input.trim()) return;
                    task.setIntent('chat');
                    task.setInput('根据共享记忆，你对我有哪些认识？');
                    focusComposer();
                  }}
                >
                  <Brain className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                  问问我的记忆
                </button>
                {task.reminderAllowed ? (
                  <button
                    type="button"
                    className="along-prompt-chip inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-xs font-medium text-foreground/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                    disabled={task.active || creatingConversation || toolsBlockedByNews}
                    onClick={() => {
                      task.setIntent('reminder');
                      focusComposer();
                    }}
                  >
                    <Bell className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                    安排提醒
                  </button>
                ) : null}
                {task.documentAllowed ? (
                  <button
                    type="button"
                    className="along-prompt-chip inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-xs font-medium text-foreground/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                    disabled={
                      task.active ||
                      creatingConversation ||
                      toolsBlockedByNews ||
                      Boolean(task.files.length || task.attachments.length)
                    }
                    onClick={() => {
                      task.setIntent('document');
                      focusComposer();
                    }}
                  >
                    <Files className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                    整理登记资料
                  </button>
                ) : null}
                {task.browserAllowed ? (
                  <button
                    type="button"
                    className="along-prompt-chip inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-xs font-medium text-foreground/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                    disabled={
                      task.active ||
                      creatingConversation ||
                      toolsBlockedByNews ||
                      Boolean(task.files.length || task.attachments.length || task.skill)
                    }
                    onClick={() => {
                      task.setIntent('browser');
                      focusComposer();
                    }}
                  >
                    <Globe className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                    浏览器任务
                  </button>
                ) : null}
                <button
                  type="button"
                  className="along-prompt-chip inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-xs font-medium text-foreground/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                  disabled={task.active || creatingConversation || hasDraft || toolsBlockedByNews}
                  onClick={() => {
                    if (task.input.trim()) return;
                    task.setIntent('chat');
                    task.setInput('结合我的共享记忆，帮我梳理一下今天最重要的三件事');
                    focusComposer();
                  }}
                >
                  <Sparkles className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                  梳理今日重点
                </button>
              </div>
            </div>
            <LeaveRunDialog task={task} />
          </div>
        </>
      ) : (
        <>
          <div className="along-conversation-history flex min-h-0 flex-1 flex-col overflow-y-auto">
            {header(task.admitting || task.streaming)}
            <div className="relative min-h-24 flex-1">
              <div
                ref={scroll.viewport}
                onScroll={scroll.onScroll}
                className="h-full overflow-y-auto overscroll-contain px-3 sm:px-6"
                data-testid="chat-scroll"
              >
                <div
                  ref={scroll.content}
                  className="mx-auto flex min-h-full w-full max-w-2xl flex-col gap-8 pt-6 pb-10 sm:pt-8 sm:pb-12"
                >
                  <section
                    className="min-w-0 flex-1 space-y-8 text-sm leading-6 sm:space-y-10"
                    aria-label="会话消息"
                    aria-busy={task.reading}
                  >
                    {readOnly && task.readError ? (
                      <ErrorNotice message={task.readError}>
                        <Button
                          variant="glass"
                          color="default"
                          onClick={() => void task.refresh(true)}
                        >
                          重新读取
                        </Button>
                      </ErrorNotice>
                    ) : null}
                    {task.openingPending ? (
                      <div
                        role="status"
                        className="along-feedback flex items-center gap-2.5 text-sm text-muted-foreground"
                      >
                        <span className="along-thinking-bars" aria-hidden="true">
                          <span />
                          <span />
                          <span />
                        </span>
                        <span className="along-shimmer-text">
                          {bot.config.name} 正在准备第一句话…
                        </span>
                      </div>
                    ) : null}
                    {readOnly &&
                    !task.messages.length &&
                    !task.liveReply &&
                    !task.openingPending &&
                    !task.wechatReceipts.size &&
                    !task.reading &&
                    !task.readError ? (
                      <div
                        className="flex min-h-[min(48dvh,440px)] flex-col items-center justify-center gap-4 py-8 text-center"
                        data-testid="chat-greeting"
                      >
                        <h2 className="type-headline-md sm:type-headline-lg">
                          此会话没有已保存的消息
                        </h2>
                      </div>
                    ) : null}
                    <ConversationReplies
                      task={task}
                      conversationId={selected?.conversationId ?? conversationId}
                      replyRuns={replyRuns}
                      standingConversationId={
                        readOnly ? undefined : (selected?.conversationId ?? conversationId)
                      }
                      botId={bot.id}
                      botAvatar={bot.config.avatar}
                      userAvatar={userAvatar}
                    />
                    <span id="latest-reply" />
                  </section>
                  {!readOnly && blockedRuns.length && selected ? (
                    <div
                      className="space-y-2 border-t border-separator pt-4 text-sm leading-[22px]"
                      data-testid="other-blocking-runs"
                    >
                      <p>会话中还有未结束的运行，请先处理原等待点。</p>
                      {blockedRuns.map((run) => (
                        <Link
                          key={run.run_id}
                          className="flex min-h-11 items-center text-brand-ink underline"
                          href={conversationHref(selected.conversationId, run.run_id)}
                        >
                          打开原运行 · {runStatusLabel[run.status]}
                        </Link>
                      ))}
                    </div>
                  ) : null}
                  {!readOnly && activeBrowserRun ? (
                    <BrowserTaskPanel key={activeBrowserRun} runId={activeBrowserRun} task={task} />
                  ) : null}
                  {!readOnly && activeDesktopApproval ? (
                    <DesktopApprovalPanel
                      key={`${activeDesktopApproval.runId}:${activeDesktopApproval.approvalId}`}
                      conversationId={activeDesktopApproval.conversationId}
                      runId={activeDesktopApproval.runId}
                      checkpointId={activeDesktopApproval.checkpointId}
                      approvalId={activeDesktopApproval.approvalId}
                      task={task}
                    />
                  ) : null}
                  {readOnly ? null : <RunStatusPanel task={task} />}
                  <RunResults
                    task={task}
                    readOnly={readOnly}
                    conversationId={selected?.conversationId ?? conversationId}
                    entries={entries}
                    researchInChat={researchInChat}
                    needsAction={needsAction}
                  />
                </div>
              </div>
              <AnimatePresence>
                {scroll.showLatest ? (
                  <motion.div
                    key="jump-latest-pill"
                    initial={reduced ? false : { opacity: 0, y: 12, scale: 0.92 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={reduced ? undefined : { opacity: 0, y: 10, scale: 0.92 }}
                    transition={reduced ? instant : softSpring}
                    className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center"
                  >
                    <Button
                      variant="glass"
                      color="default"
                      size="sm"
                      className="along-floating-surface pointer-events-auto rounded-full px-3.5 shadow-md"
                      data-testid="jump-latest"
                      onClick={scroll.jumpLatest}
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                      回到最新
                    </Button>
                  </motion.div>
                ) : null}
              </AnimatePresence>
            </div>
          </div>
          {readOnly ? (
            <p className="shrink-0 border-t border-separator px-4 py-3 text-center text-sm text-secondary-foreground">
              此会话为只读历史。
            </p>
          ) : (
            <>
              <div
                className="along-composer-veil flex max-h-[min(490px,calc(100dvh-11rem))] min-h-0 flex-col px-3 pt-4 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-6"
                data-testid="composer-dock"
              >
                {composerBlock}
              </div>
              <LeaveRunDialog task={task} />
            </>
          )}
        </>
      )}
    </section>
  );
}
