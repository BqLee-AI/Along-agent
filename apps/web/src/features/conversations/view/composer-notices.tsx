'use client';

import type { ReactNode } from 'react';
import Link from '@/shell/view/workspace-link';
import { AnimatePresence, motion } from 'motion/react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import { instant, softSpring } from '@/shared/ui/content-motion';
import type { ConversationTask } from '@/features/conversations/viewmodel/use-conversation-task';

function ComposerNoticeSlot({
  visible,
  motionKey,
  reduced,
  id,
  className,
  children,
}: {
  visible: boolean;
  motionKey: string;
  reduced: boolean;
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <AnimatePresence initial={false}>
      {visible ? (
        <motion.div
          key={motionKey}
          id={id}
          className={className}
          initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={reduced ? undefined : { opacity: 0, y: -4, scale: 0.985 }}
          transition={reduced ? instant : softSpring}
        >
          {children}
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}

function compactPhaseMessage(status: NonNullable<ConversationTask['compactStatus']>): string {
  if (status.message) return status.message;
  if (status.phase === 'submitting') return '正在压缩会话上下文…';
  if (status.receipt?.status === 'no_content') return '没有可压缩的历史。';
  return '会话上下文已压缩。';
}

export function ComposerNotices({
  task,
  reduced,
  imageCapabilityWarning,
  children,
}: {
  task: ConversationTask;
  reduced: boolean;
  imageCapabilityWarning: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="min-h-0 space-y-2.5 overflow-y-auto overscroll-contain not-has-[>:not(:empty)]:hidden">
      {children}
      <ComposerNoticeSlot
        visible={Boolean(imageCapabilityWarning)}
        motionKey="composer-image-capability-warning"
        reduced={reduced}
      >
        <Alert role="status" color="warning" variant="glass" data-testid="image-input-warning">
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
      </ComposerNoticeSlot>

      <ComposerNoticeSlot
        visible={Boolean(task.fileError)}
        motionKey="composer-file-error"
        reduced={reduced}
      >
        {task.fileError ? <ErrorNotice message={task.fileError.message} /> : null}
      </ComposerNoticeSlot>

      <ComposerNoticeSlot
        visible={Boolean(task.error)}
        motionKey="composer-task-error"
        id="task-form-error"
        reduced={reduced}
      >
        {task.error ? (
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
        ) : null}
      </ComposerNoticeSlot>

      <ComposerNoticeSlot
        visible={Boolean(task.readError)}
        motionKey="composer-read-error"
        reduced={reduced}
        className="space-y-2"
      >
        {task.readError ? (
          <>
            <ErrorNotice message={`会话事实未完整读取，暂不能发送。${task.readError}`} />
            <Button
              variant="glass"
              color="default"
              disabled={task.reading}
              onClick={() => void task.refresh()}
            >
              重新读取会话
            </Button>
          </>
        ) : null}
      </ComposerNoticeSlot>

      <ComposerNoticeSlot
        visible={task.sendUncertain}
        motionKey="composer-send-uncertain"
        reduced={reduced}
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
      </ComposerNoticeSlot>

      {task.compactStatus ? (
        <div
          className="space-y-2 text-sm"
          role={task.compactStatus.message ? 'alert' : 'status'}
          aria-live="polite"
        >
          <p>{compactPhaseMessage(task.compactStatus)}</p>
        </div>
      ) : null}
    </div>
  );
}
