'use client';

import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Link from '@/shell/view/workspace-link';
import { ArrowDown, Bell } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import type { TaskIntent } from '../model/task';
import type { ConversationKind, PersonalBot } from '../model/personal-bot';
import { conversationHref, runStatusLabel } from '../model/conversation-run';
import { archivedReplyRuns } from '../model/presentation';
import { useConversationTask } from '../viewmodel/use-conversation-task';
import { useConversationPresentation } from '../viewmodel/use-conversation-presentation';
import { useConversationScroll } from '../viewmodel/use-conversation-scroll';
import { useComposerFocus } from '../viewmodel/use-composer-display';
import { ConversationReplies } from './conversation-messages';
import { BrowserTaskPanel } from './browser-task-panel';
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
}

export default function ConversationPane(props: ConversationPaneProps) {
  if (props.conversationKind === 'ordinary') return <OrdinaryConversation {...props} />;

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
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
  });
  const { entries, blockedRuns, needsAction, showReminderResult } =
    useConversationPresentation(task);
  const selected = task.selected;
  const selectedRun =
    task.run?.run_id === selected?.runId
      ? task.run
      : task.runs.find((item) => item.run_id === selected?.runId);
  const activeBrowserRun =
    selectedRun?.browser_use && !['done', 'failed', 'cancelled'].includes(selectedRun.status)
      ? selectedRun.run_id
      : null;
  const replyRuns = useMemo(
    () => archivedReplyRuns(task.messages, task.transcript),
    [task.messages, task.transcript],
  );
  const researchInChat = new Set(replyRuns.values());
  if (task.liveReply && !task.streaming && selected) researchInChat.add(selected.runId);
  const scroll = useConversationScroll(conversationId);
  const focusComposer = useComposerFocus();
  const fileDragDepth = useRef(0);
  const [fileDrag, setFileDrag] = useState(false);
  return (
    <section
      className="relative flex h-full min-h-0 w-full min-w-0 flex-col bg-background [&_[data-slot=markdown]]:text-sm! [&_[data-slot=markdown]]:leading-6! [&_[data-slot=markdown]_a]:text-brand-ink!"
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
      {!readOnly && fileDrag && !task.active && !creatingConversation ? (
        <div className="along-feedback pointer-events-none absolute inset-2 z-20 grid place-items-center rounded-xl border-2 border-dashed border-brand-ink bg-background/85 font-medium text-foreground">
          松开以添加文件
        </div>
      ) : null}
      {header(task.admitting || task.streaming)}
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroll.viewport}
          onScroll={scroll.onScroll}
          className="h-full overflow-y-auto overscroll-contain px-3 sm:px-6"
          data-testid="chat-scroll"
        >
          <div
            ref={scroll.content}
            className="mx-auto flex min-h-full w-full max-w-2xl flex-col gap-8 pt-6 pb-8 sm:pt-10 sm:pb-12"
          >
            <section
              className="min-w-0 flex-1 space-y-8 text-sm leading-6 sm:space-y-10"
              aria-label="会话消息"
              aria-busy={task.reading}
            >
              {readOnly && task.readError ? (
                <ErrorNotice message={task.readError}>
                  <Button variant="glass" color="default" onClick={() => void task.refresh(true)}>
                    重新读取
                  </Button>
                </ErrorNotice>
              ) : null}
              {task.openingPending ? (
                <p role="status" className="text-muted-foreground">
                  {bot.config.name} 正在准备第一句话…
                </p>
              ) : null}
              {!task.messages.length &&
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
                    {readOnly ? '此会话没有已保存的消息' : `与 ${bot.config.name} 开始对话`}
                  </h2>
                  {bot.config.introduction ? (
                    <p className="max-w-md whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                      {bot.config.introduction}
                    </p>
                  ) : null}
                  {!readOnly && task.reminderAllowed ? (
                    <button
                      type="button"
                      className="along-control inline-flex h-9 items-center gap-2 rounded-full border-0 bg-transparent px-4 text-sm text-foreground/80 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50 max-lg:min-h-11"
                      disabled={task.active || creatingConversation}
                      onClick={() => {
                        task.setIntent('reminder');
                        focusComposer();
                      }}
                    >
                      <Bell className="size-4 shrink-0 text-brand-ink" aria-hidden="true" />
                      安排提醒
                    </button>
                  ) : null}
                </div>
              ) : null}
              <ConversationReplies
                task={task}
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
            {readOnly ? null : <RunStatusPanel task={task} />}
            <RunResults
              task={task}
              readOnly={readOnly}
              conversationId={selected?.conversationId ?? conversationId}
              entries={entries}
              researchInChat={researchInChat}
              needsAction={needsAction}
              showReminderResult={showReminderResult}
            />
          </div>
        </div>
        {scroll.showLatest ? (
          <div className="along-feedback pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
            <Button
              variant="glass"
              color="default"
              className="pointer-events-auto"
              data-testid="jump-latest"
              onClick={scroll.jumpLatest}
            >
              <ArrowDown aria-hidden="true" />
              回到最新
            </Button>
          </div>
        ) : null}
      </div>
      {readOnly ? (
        <p className="shrink-0 border-t border-separator px-4 py-3 text-center text-sm text-secondary-foreground">
          此会话为只读历史。
        </p>
      ) : (
        <>
          <div
            className="shrink-0 px-3 pt-1 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6"
            data-testid="composer-dock"
          >
            <fieldset className="mx-auto w-full max-w-2xl" disabled={creatingConversation}>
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
              <TaskComposer task={task} botName={bot.config.name} />
            </fieldset>
          </div>
          <LeaveRunDialog task={task} />
        </>
      )}
    </section>
  );
}
