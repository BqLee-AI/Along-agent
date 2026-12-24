import Link from '@/shell/view/workspace-link';
import { Clock3, Link2 } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import type { ApiResult } from '@/shared/http/result';
import type { Me } from '@/shared/session/identity';
import type { TaskDetail } from '../model/types';
import type { CancelSyncVersion } from '../viewmodel/use-cancel-reminder';
import CancelAction from './cancel-action';
import { TaskState } from './resource-ui';
import { ElapsedBasis } from './elapsed-basis';

export function TaskSummary({ task, compact = false }: { task: TaskDetail; compact?: boolean }) {
  return (
    <section className="min-w-0 space-y-4 [overflow-wrap:anywhere]" aria-label="提醒时间与状态">
      {!compact ? (
        <div className="along-account-hero flex flex-wrap items-start justify-between gap-4 rounded-[20px] border border-border/75 p-4.5">
          <div className="min-w-0 space-y-1.5">
            <h2 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Clock3 className="size-3.5 text-brand-ink" aria-hidden="true" />
              冻结提醒时间
            </h2>
            <p className="font-mono text-xl font-semibold leading-7 tabular-nums">
              {task.fire_at_local}
            </p>
            <p className="text-xs leading-5 text-muted-foreground">
              {task.timezone_id} · 创建时冻结的本地时间，不在 Web 换算
            </p>
            <ElapsedBasis basis={task.time_basis} />
          </div>
          <TaskState state={task.state} />
        </div>
      ) : (
        <ElapsedBasis basis={task.time_basis} />
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="min-w-0 rounded-2xl border border-separator/85 bg-muted/25 p-3.5">
          <h3 className="text-xs font-medium text-muted-foreground">调度登记回执</h3>
          <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-foreground">
            {task.schedule_receipt ?? '无回执；尚不能确认调度登记成功'}
          </p>
        </div>
        <div className="min-w-0 rounded-2xl border border-separator/85 bg-muted/25 p-3.5">
          <h3 className="text-xs font-medium text-muted-foreground">创建来源</h3>
          <div className="mt-1.5">
            {task.series_id ? (
              <div className="space-y-1 text-xs text-muted-foreground">
                <p className="text-foreground">重复提醒 · 第 {task.series_revision} 版</p>
                <p>此详情仅代表本次实例，取消仅跳过本次。</p>
                <Link
                  href="/tasks?tab=recurring"
                  className="text-primary underline underline-offset-4"
                >
                  管理重复提醒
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
                查看来源提醒确认
              </Button>
            ) : task.source_invocation_id ? (
              <details className="along-disclosure text-xs text-muted-foreground">
                <summary className="cursor-pointer py-0.5 text-foreground">
                  本人委托直接创建
                </summary>
                <p className="mt-1 select-text font-mono text-[11px]">
                  {task.source_invocation_id}
                </p>
              </details>
            ) : (
              <p className="text-xs text-muted-foreground">无来源批准引用</p>
            )}
          </div>
        </div>
      </div>
      <p className="text-[11px] leading-4.5 text-muted-foreground">
        状态与回执为本次读取结果，不保证通知必达；通知记录不表示用户已收到或看过。
      </p>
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
  return (
    <div className="along-stagger min-w-0 space-y-5">
      <TaskSummary task={task} compact={compact} />

      <section
        className="min-w-0 space-y-3 border-t border-separator/80 pt-5"
        aria-labelledby="notifications-heading"
      >
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="notifications-heading" className="text-xs font-semibold text-foreground">
            站内通知
          </h2>
          <span className="text-[11px] text-muted-foreground">
            {task.notifications.length} 条记录
          </span>
        </div>
        {task.notifications.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-separator bg-muted/20 px-4 py-5 text-center text-xs text-muted-foreground">
            暂无站内通知记录
          </div>
        ) : (
          <ul className="along-stagger space-y-2.5">
            {task.notifications.map((notice) => (
              <li key={notice.id} className="min-w-0 [overflow-wrap:anywhere]">
                <article className="min-w-0 space-y-2.5 rounded-2xl border border-separator/85 bg-surface p-4 shadow-2xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="whitespace-pre-wrap text-sm font-semibold leading-5 text-foreground">
                      {notice.title}
                    </h3>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                      {notice.status}
                    </span>
                  </div>
                  <p className="max-w-4xl whitespace-pre-wrap text-xs leading-5 text-secondary-foreground">
                    {notice.body}
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/65 pt-2 text-[11px] text-muted-foreground">
                    <span>
                      发送（UTC）：
                      {notice.sent_at ? (
                        <time dateTime={notice.sent_at} className="tabular-nums">
                          {notice.sent_at}
                        </time>
                      ) : (
                        '未记录'
                      )}
                    </span>
                    <details className="along-disclosure">
                      <summary className="cursor-pointer">通知 ID</summary>
                      <p className="mt-1 select-text font-mono">{notice.id}</p>
                    </details>
                  </div>
                </article>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        className="min-w-0 space-y-3 border-t border-separator/80 pt-5"
        aria-labelledby="external-deliveries-heading"
      >
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="external-deliveries-heading" className="text-xs font-semibold text-foreground">
            外部通道外推
          </h2>
          <span className="text-[11px] text-muted-foreground">
            {task.external_deliveries?.length ?? 0} 条记录
          </span>
        </div>
        {(task.external_deliveries?.length ?? 0) === 0 ? (
          <div className="rounded-2xl border border-dashed border-separator bg-muted/20 px-4 py-5 text-center text-xs text-muted-foreground">
            暂无外部通道外推记录
          </div>
        ) : (
          <ul className="along-stagger space-y-2.5">
            {(task.external_deliveries ?? []).map((delivery) => {
              const statusLabel =
                delivery.status === 'accepted'
                  ? '通道已受理'
                  : delivery.status === 'unknown'
                    ? '结果未知（不会自动重发）'
                    : delivery.status === 'failed'
                      ? '发送失败'
                      : delivery.status === 'skipped'
                        ? '已跳过'
                        : delivery.status === 'sending'
                          ? '发送中'
                          : '待外推';
              return (
                <li key={delivery.id} className="min-w-0 [overflow-wrap:anywhere]">
                  <article className="min-w-0 space-y-2.5 rounded-2xl border border-separator/85 bg-surface p-4 shadow-2xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold leading-5 text-foreground">
                        {delivery.channel_kind === 'feishu_bot' ? '飞书' : '微信'}
                      </h3>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                        {statusLabel}
                      </span>
                    </div>
                    <p className="text-xs leading-5 text-muted-foreground">
                      {delivery.status === 'accepted'
                        ? '仅代表通道接口已受理本次请求，不声称手机实收或用户已读。'
                        : delivery.status === 'unknown'
                          ? '未取得确定回执，不会自动重发。'
                          : delivery.status === 'skipped'
                            ? (delivery.attempt_count ?? 0) > 0
                              ? '本次已跳过发送，不再继续发送。'
                              : '已在发送前拦截，未发起外部发送。'
                            : delivery.status === 'failed'
                              ? delivery.failure_code === 'recipient_mismatch' ||
                                delivery.failure_code === 'credential_unavailable' ||
                                delivery.failure_code === 'channel_unsupported'
                                ? '本地预检未通过，未发起外部发送。'
                                : '通道返回明确未受理。'
                              : '等待或正在处理外部通道请求。'}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/65 pt-2 text-[11px] text-muted-foreground">
                      <span>
                        许可（UTC）：
                        {delivery.permitted_at ? (
                          <time dateTime={delivery.permitted_at} className="tabular-nums">
                            {delivery.permitted_at}
                          </time>
                        ) : (
                          '未记录'
                        )}
                      </span>
                      <details className="along-disclosure">
                        <summary className="cursor-pointer">外推技术信息</summary>
                        <dl className="mt-1 space-y-0.5 font-mono">
                          <div>
                            <dt className="inline">client_id: </dt>
                            <dd className="inline select-text">{delivery.client_id}</dd>
                          </div>
                          {delivery.provider_receipt_id ? (
                            <div>
                              <dt className="inline">receipt_id: </dt>
                              <dd className="inline select-text">{delivery.provider_receipt_id}</dd>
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
        )}
      </section>

      <section
        className="min-w-0 space-y-4 border-t border-separator/80 pt-5"
        aria-label="提醒操作与技术信息"
      >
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
        <div className="min-w-0 border-t border-separator/70 pt-3">
          <details className="along-disclosure text-xs [overflow-wrap:anywhere]">
            <summary className="cursor-pointer py-1.5 font-medium text-muted-foreground hover:text-foreground">
              任务技术信息
            </summary>
            <dl className="mt-2.5 grid gap-y-1.5 rounded-xl border border-separator/75 bg-muted/25 p-3 font-mono text-[11px]">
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
        </div>
      </section>
    </div>
  );
}
