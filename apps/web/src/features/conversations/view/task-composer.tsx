'use client';

import { useRef, type ReactNode } from 'react';
import {
  ArrowUp,
  Bell,
  Files,
  Globe,
  MessageSquare,
  Paperclip,
  Pause,
  Play,
  Plus,
  Square,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dropdown } from '@lorelum/lumen-ui/components/dropdown';
import { Label } from '@lorelum/lumen-ui/components/label';
import { PromptInput } from '@lorelum/lumen-ui/pro/prompt-input';
import { HintTooltip } from '@/shared/ui/hint-tooltip';
import { useReducedContentMotion } from '@/shared/ui/content-motion';
import { userPauseCanContinue } from '@/features/conversations/model/conversation-run';
import {
  compactCommand,
  shouldSubmitMessage,
  taskScopeBlockedReason,
} from '@/features/conversations/model/task';
import type { ConversationTask } from '@/features/conversations/viewmodel/use-conversation-task';
import { chatBinaryAttachmentAccept } from '../model/chat-attachments';
import { chatFileAccept } from '../model/chat-files';
import { composerBlockedReason } from '../model/presentation';
import { useComposerDisplay } from '../viewmodel/use-composer-display';
import { ComposerNotices } from './composer-notices';
import { ComposerTrays } from './composer-trays';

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
  const command = compactCommand(task.input);
  const allowed = command
    ? task.compactAvailable && task.intent !== 'browser'
    : task.eligibility.allowed && !(task.ambiguousProposal && !task.foldChoice);
  const run = task.run;
  const isBrowserRun = Boolean(run?.browser_use);
  const isPausedRun = !isBrowserRun && run?.status === 'paused';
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
  const showStopFallback = usePause && (pausePending || Boolean(task.error));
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
      <ComposerNotices
        task={task}
        reduced={reduced}
        imageCapabilityWarning={imageCapabilityWarning}
      >
        {children}
      </ComposerNotices>

      <PromptInput
        variant="glass"
        submitDisabled={!allowed}
        className="chat-composer flex min-h-0 min-w-0 shrink-0 flex-col gap-1.5 px-2.5 py-2 sm:px-3 sm:py-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (allowed) void task.send();
        }}
      >
        <ComposerTrays task={task} reduced={reduced} />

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
              isPausedRun
                ? run?.pause?.purpose === 'automatic_compact'
                  ? '正在整理上下文，稍后自动继续…'
                  : userPauseCanContinue(run)
                    ? '已暂停，点右侧按钮继续…'
                    : '已暂停，点右侧按钮结束…'
                : task.files.length || task.attachments.length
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
            {isPausedRun && run ? (
              run.pause?.purpose === 'automatic_compact' ? null : userPauseCanContinue(run) ? (
                <HintTooltip title="继续" description="从暂停处继续执行当前任务。" side="top">
                  <Button
                    type="button"
                    size="icon"
                    color="primary"
                    className="chat-composer-send size-9 shrink-0 rounded-full bg-none! shadow-none!"
                    disabled={
                      task.busy ||
                      task.pauseBusy ||
                      task.stopping ||
                      task.streaming ||
                      task.reading ||
                      Boolean(task.readError) ||
                      task.effectsUnknown
                    }
                    aria-label="继续"
                    onClick={() => void task.continuePaused()}
                    data-testid="continue-paused-run"
                  >
                    <Play className="size-3.5 fill-current" aria-hidden="true" />
                  </Button>
                </HintTooltip>
              ) : (
                <HintTooltip title="停止" description="结束当前无法继续的已暂停任务。" side="top">
                  <Button
                    type="button"
                    size="icon"
                    variant="glass"
                    color="default"
                    className="size-9 shrink-0 rounded-full"
                    disabled={task.stopping}
                    aria-label="停止"
                    onClick={() => void task.stop()}
                    data-testid="stop-paused-run"
                  >
                    <Square className="along-feedback size-3 fill-current" aria-hidden="true" />
                  </Button>
                </HintTooltip>
              )
            ) : null}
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
            {(!showInterrupt && !isPausedRun) || command ? (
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
