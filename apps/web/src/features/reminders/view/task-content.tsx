import Link from '@/shell/view/workspace-link';
import { Bell, CheckCircle2, ChevronRight, Clock3, Link2, Repeat, Send } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import type { ApiResult } from '@/shared/http/result';
import type { Me } from '@/shared/session/identity';
import type { TaskDetail } from '../model/types';
import type { CancelSyncVersion } from '../viewmodel/use-cancel-reminder';
import CancelAction from './cancel-action';
import { formatFrozenUtc, formatFrozenWallTime, taskScheduleSummary } from '../model/data';
import { TaskState } from './resource-ui';
import { ElapsedBasis } from './elapsed-basis';

export function TaskSummary({ task, compact = false }: { task: TaskDetail; compact?: boolean }) {
  return (
    <section className="min-w-0 space-y-3 [overflow-wrap:anywhere]" aria-label="提醒时间与状态">
      {!compact ? (
        <div className="along-account-hero rounded-[20px] border border-border/75 p-4.5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              {task.note?.trim() ? (
                <p className="text-base font-semibold leading-6 text-foreground">
                  {task.note.trim()}
                </p>
              ) : null}
              <h2 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Clock3 className="size-3.5 text-brand-ink" aria-hidden="true" />
                提醒时间
              </h2>
              <p className="font-mono text-2xl font-semibold leading-8 tracking-tight tabular-nums text-foreground">
                {formatFrozenWallTime(task.fire_at_local)}
              </p>
              <p className="text-xs leading-5 text-muted-foreground">{task.timezone_id}</p>
              <ElapsedBasis basis={task.time_basis} />
            </div>
            <TaskState state={task.state} />
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-separator/60 pt-3 text-xs">
            <div className="flex items-center gap-1.5 text-secondary-foreground">
              <CheckCircle2
                className={`size-3.5 shrink-0 ${
                  task.schedule_receipt && !['cancelled', 'missed'].includes(task.state)
                    ? 'text-brand-ink'
                    : 'text-muted-foreground'
                }`}
                aria-hidden="true"
              />
              <span>{taskScheduleSummary(task.state, task.schedule_receipt)}</span>
            </div>

            {task.series_id ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <span className="inline-flex items-center gap-1 text-secondary-foreground">
                  <Repeat className="size-3.5 text-brand-ink" aria-hidden="true" />
                  来自重复提醒
                </span>
                <Link
                  href="/tasks?tab=recurring"
                  className="inline-flex items-center gap-0.5 font-medium text-brand-ink hover:underline hover:underline-offset-4"
                >
                  管理规则
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
            ) : task.source_approval_id ? (
              <Button
                variant="glass"
                color="default"
                size="sm"
                role="link"
                nativeButton={false}
                render={<Link href={`/approvals/${encodeURIComponent(task.source_approval_id)}`} />}
              >
                <Link2 className="size-3.5" aria-hidden="true" />
                查看确认记录
              </Button>
            ) : task.source_invocation_id ? (
              <span className="text-muted-foreground">由助手直接创建</span>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <ElapsedBasis basis={task.time_basis} />
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-separator/75 bg-muted/20 px-3.5 py-2.5 text-xs">
            <span className="text-secondary-foreground">
              {taskScheduleSummary(task.state, task.schedule_receipt)}
            </span>
            {task.series_id ? (
              <Link
                href="/tasks?tab=recurring"
                className="inline-flex items-center gap-0.5 font-medium text-brand-ink hover:underline hover:underline-offset-4"
              >
                来自重复提醒 · 管理规则
                <ChevronRight className="size-3.5" aria-hidden="true" />
              </Link>
            ) : task.source_approval_id ? (
              <Link
                href={`/approvals/${encodeURIComponent(task.source_approval_id)}`}
                className="font-medium text-brand-ink hover:underline hover:underline-offset-4"
              >
                查看确认记录
              </Link>
            ) : task.source_invocation_id ? (
              <span className="text-muted-foreground">由助手直接创建</span>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

export function TaskContent({
  task,
  meResult,
  compact = false,
  syncVersion,
  onStateChange,
  onMutationBusyChange,
}: {
  task: TaskDetail;
  meResult: ApiResult<Me>;
  compact?: boolean;
  syncVersion?: CancelSyncVersion;
  onStateChange?: (state: string, scheduleReceipt?: string | null) => void;
  onMutationBusyChange?: (busy: boolean) => void;
}) {
  const deliveries = task.external_deliveries ?? [];
  const hasAnyDelivery = task.notifications.length > 0 || deliveries.length > 0;

  return (
    <div className="along-stagger min-w-0 space-y-5">
      <TaskSummary task={task} compact={compact} />

      <section className="min-w-0 space-y-3" aria-labelledby="notifications-heading">
        <div className="flex items-center justify-between gap-2">
          <h2 id="notifications-heading" className="type-label-sm text-muted-foreground">
            通知与推送
          </h2>
          {hasAnyDelivery ? (
            <span className="text-[11px] text-muted-foreground">
              {task.notifications.length + deliveries.length} 条记录
            </span>
          ) : null}
        </div>

        {!hasAnyDelivery ? (
          <div className="flex items-center gap-2.5 rounded-2xl border border-separator/75 bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
            <Bell className="size-4 shrink-0 text-muted-foreground/75" aria-hidden="true" />
            <span>暂无站内通知或外部推送记录，到点后会在这里显示。</span>
          </div>
        ) : (
          <div className="space-y-3">
            {task.notifications.length > 0 ? (
              <ul className="along-stagger space-y-2.5">
                {task.notifications.map((notice) => (
                  <li key={notice.id} className="min-w-0 [overflow-wrap:anywhere]">
                    <article className="min-w-0 space-y-2 rounded-2xl border border-separator/85 bg-surface p-3.5 shadow-2xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="flex items-center gap-1.5 whitespace-pre-wrap text-sm font-semibold leading-5 text-foreground">
                          <Bell className="size-3.5 text-brand-ink" aria-hidden="true" />
                          {notice.title}
                        </h3>
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                          站内 · {notice.status}
                        </span>
                      </div>
                      <p className="max-w-4xl whitespace-pre-wrap text-xs leading-5 text-secondary-foreground">
                        {notice.body}
                      </p>
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/60 pt-2 text-[11px] text-muted-foreground">
                        <span>
                          发送时间：
                          {notice.sent_at ? (
                            <time dateTime={notice.sent_at} className="tabular-nums">
                              {formatFrozenUtc(notice.sent_at)}
                            </time>
                          ) : (
                            '未记录'
                          )}
                        </span>
                        <details className="along-disclosure">
                          <summary className="cursor-pointer">详情</summary>
                          <p className="mt-1 select-text font-mono">{notice.id}</p>
                        </details>
                      </div>
                    </article>
                  </li>
                ))}
              </ul>
            ) : null}

            {deliveries.length > 0 ? (
              <ul className="along-stagger space-y-2.5">
                {deliveries.map((delivery) => {
                  const statusLabel =
                    delivery.status === 'accepted'
                      ? '已提交通道'
                      : delivery.status === 'unknown'
                        ? '结果待确认'
                        : delivery.status === 'failed'
                          ? '发送失败'
                          : delivery.status === 'skipped'
                            ? '已跳过'
                            : delivery.status === 'sending'
                              ? '发送中'
                              : '等待发送';
                  return (
                    <li key={delivery.id} className="min-w-0 [overflow-wrap:anywhere]">
                      <article className="min-w-0 space-y-2 rounded-2xl border border-separator/85 bg-surface p-3.5 shadow-2xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="flex items-center gap-1.5 text-sm font-semibold leading-5 text-foreground">
                            <Send className="size-3.5 text-brand-ink" aria-hidden="true" />
                            {delivery.channel_kind === 'feishu_bot' ? '飞书推送' : '微信推送'}
                          </h3>
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                            {statusLabel}
                          </span>
                        </div>
                        <p className="text-xs leading-5 text-muted-foreground">
                          {delivery.status === 'accepted'
                            ? '外部通道已接收此次推送请求，实际送达以客户端为准。'
                            : delivery.status === 'unknown'
                              ? '暂未收到明确回执，为避免重复发送未自动重试。'
                              : delivery.status === 'skipped'
                                ? (delivery.attempt_count ?? 0) > 0
                                  ? '本次推送已跳过。'
                                  : '发送前未满足条件，已跳过。'
                                : delivery.status === 'failed'
                                  ? delivery.failure_code === 'recipient_mismatch' ||
                                    delivery.failure_code === 'credential_unavailable' ||
                                    delivery.failure_code === 'channel_unsupported'
                                    ? '通道配置或凭据不可用，未发出推送。'
                                    : '外部通道拒绝了本次推送。'
                                  : '正在准备发送推送。'}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/60 pt-2 text-[11px] text-muted-foreground">
                          <span>
                            {delivery.permitted_at ? (
                              <time dateTime={delivery.permitted_at} className="tabular-nums">
                                {formatFrozenUtc(delivery.permitted_at)}
                              </time>
                            ) : (
                              '未记录时间'
                            )}
                          </span>
                          <details className="along-disclosure">
                            <summary className="cursor-pointer">技术信息</summary>
                            <dl className="mt-1 space-y-0.5 font-mono">
                              <div>
                                <dt className="inline">client_id: </dt>
                                <dd className="inline select-text">{delivery.client_id}</dd>
                              </div>
                              {delivery.provider_receipt_id ? (
                                <div>
                                  <dt className="inline">receipt_id: </dt>
                                  <dd className="inline select-text">
                                    {delivery.provider_receipt_id}
                                  </dd>
                                </div>
                              ) : null}
                              {delivery.failure_code ? (
                                <div>
                                  <dt className="inline">reason: </dt>
                                  <dd className="inline select-text">{delivery.failure_code}</dd>
                                </div>
                              ) : null}
                            </dl>
                          </details>
                        </div>
                      </article>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        )}
      </section>

      <section className="min-w-0 space-y-3" aria-label="提醒操作与技术信息">
        <CancelAction
          key={task.task_id}
          taskId={task.task_id}
          state={task.state}
          recurring={Boolean(task.series_id)}
          meResult={meResult}
          syncVersion={syncVersion}
          onStateChange={onStateChange}
          onMutationBusyChange={onMutationBusyChange}
        />

        <details className="along-disclosure rounded-2xl border border-separator/70 bg-muted/15 px-3.5 py-2.5 text-xs [overflow-wrap:anywhere]">
          <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
            技术信息
          </summary>
          <dl className="mt-2.5 grid gap-y-1.5 border-t border-separator/60 pt-2.5 font-mono text-[11px]">
            <div>
              <dt className="inline text-muted-foreground">task_id: </dt>
              <dd className="inline select-text">{task.task_id}</dd>
            </div>
            <div>
              <dt className="inline text-muted-foreground">kind: </dt>
              <dd className="inline">{task.kind}</dd>
            </div>
            {task.series_id && (
              <>
                <div>
                  <dt className="inline text-muted-foreground">series_id: </dt>
                  <dd className="inline select-text">{task.series_id}</dd>
                </div>
                <div>
                  <dt className="inline text-muted-foreground">series_slot_key: </dt>
                  <dd className="inline select-text">{task.series_slot_key}</dd>
                </div>
              </>
            )}
            <div>
              <dt className="inline text-muted-foreground">state_version: </dt>
              <dd className="inline">{task.state_version}</dd>
            </div>
            <div>
              <dt className="inline text-muted-foreground">fire_at_utc: </dt>
              <dd className="inline">{task.fire_at_utc}</dd>
            </div>
            <div>
              <dt className="inline text-muted-foreground">created_at: </dt>
              <dd className="inline">{task.created_at}</dd>
            </div>
            {task.recreated_from ? (
              <div>
                <dt className="inline text-muted-foreground">recreated_from: </dt>
                <dd className="inline">
                  <Link
                    className="text-primary underline underline-offset-4"
                    href={`/tasks?task_id=${encodeURIComponent(task.recreated_from)}`}
                  >
                    {task.recreated_from}
                  </Link>
                </dd>
              </div>
            ) : null}
          </dl>
        </details>
      </section>
    </div>
  );
}
