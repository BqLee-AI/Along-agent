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
  if (status.phase === 'submitting') return '正在提交压缩请求…';
  if (status.phase === 'waiting') {
    return status.receipt?.status === 'published'
      ? '摘要已保存，正在等待后续处理与运行裁决…'
      : '压缩处理中，等待服务端状态…';
  }
  switch (status.receipt?.status) {
    case 'no_content':
      return '没有可压缩的历史。';
    case 'failed':
      return `压缩失败${status.receipt.error_code ? `：${status.receipt.error_code}` : '。'}`;
    case 'cancelled':
      return '压缩已取消。';
    default:
      return '压缩已完成；运行状态以原运行记录为准。';
  }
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
  );
}
