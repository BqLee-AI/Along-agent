import type { Ref } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { formatLocalTime } from '@/shared/format/local-time';
import Link from '@/shell/view/workspace-link';
import { draftHref, type StandingRun } from '../model/standing-task';
import { standingReasonLabel } from '../viewmodel/run-reason';
import { deliveryLabels, linkClass, muted } from './standing-task-presentation';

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
const actionKindLabels = {
  email_send: '发送邮件',
  feishu_calendar_upsert: '飞书日历新建',
  feishu_doc_write: '飞书文档变更',
} as const;
const actionBlockLabels: Record<string, string> = {
  related_dispatch_permitted: '同事项已有在途写许可',
  related_effect_unknown: '同事项存在未解除的结果未知项',
  contradictory_upstream_receipt: '同事项存在矛盾上游回执',
  delegation_rejected: '本委托下同事项已被拒绝',
  duplicate_in_batch: '本次运行内重复动作已拦截',
  missing_correlation_identity: '缺少可靠业务身份，未建案',
  ambiguous_correlation_identity: '业务身份存在歧义，未建案',
};
const deliveryStatus: Record<NonNullable<StandingRun['delivery']>['status'], string> = {
  pending: '待投递',
  sending: '正在投递',
  accepted: '微信已受理（未确认手机实收）',
  failed: '投递失败',
  unknown: '投递结果未知（不会自动重发）',
  skipped: '未投递',
  recorded: '已站内记录',
};

export function StandingRunRow({
  taskId,
  run,
  selected,
  ref,
}: {
  taskId: string;
  run: StandingRun;
  selected: boolean;
  ref?: Ref<HTMLLIElement>;
}) {
  const started = formatLocalTime(run.startedAt);
  const { delivery } = run;
  return (
    <li
      ref={ref}
      aria-current={selected ? 'true' : undefined}
      className={`scroll-mt-4 space-y-1 rounded-control px-2 py-3${selected ? ' bg-(--along-selection)' : ''}`}
    >
      <p className="type-body-sm flex flex-wrap items-center gap-2">
        <span>{run.trigger === 'trial' ? '立即试跑' : '到点运行'}</span>
        <Badge variant="glass">{runLabels[run.status]}</Badge>
        {selected ? <span className={muted}>所选运行</span> : null}
      </p>
      {run.slotAt && run.slotDisplay ? (
        <p className={muted}>
          触发槽位：<time dateTime={run.slotAt}>{run.slotDisplay}</time>
        </p>
      ) : null}
      {started ? (
        <p className={muted}>
          运行记录起点：<time dateTime={run.startedAt}>{started}</time>
        </p>
      ) : null}
      {run.recordedAt !== run.startedAt ? (
        <p className={muted}>
          运行状态记录：<time dateTime={run.recordedAt}>{formatLocalTime(run.recordedAt)}</time>
        </p>
      ) : null}
      {run.reason ? <p className={muted}>{standingReasonLabel(run.reason, 'run')}</p> : null}
      {run.actionProposals?.length ? (
        <ul className="space-y-1 border-l-2 border-border pl-3" aria-label="外部行动提案">
          {run.actionProposals.map((proposal) => (
            <li key={proposal.approval_id} className={muted}>
              <span>
                {actionKindLabels[proposal.action_kind]}（决议：{proposal.state} · 效果：
                {proposal.effect_state}）· 私人草稿投递不代表已批准或已执行。
              </span>{' '}
              <Link
                className={linkClass}
                href={`/external-action-approvals/${encodeURIComponent(proposal.approval_id)}`}
              >
                核对完整预览
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {run.actionBlocks?.length ? (
        <ul className="space-y-1 border-l-2 border-warning pl-3" aria-label="被阻断的行动提案">
          {run.actionBlocks.map((block) => (
            <li key={`${block.ordinal}-${block.action_kind}`} className={muted}>
              <span>
                {actionKindLabels[block.action_kind]}：
                {actionBlockLabels[block.reason] ?? block.reason}
              </span>
              {block.blocked_by_approval_id ? (
                <>
                  {' · '}
                  <Link
                    className={linkClass}
                    href={`/external-action-approvals/${encodeURIComponent(block.blocked_by_approval_id)}`}
                  >
                    查看原核对项
                  </Link>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {delivery ? (
        <>
          <p className={muted}>
            投递 · {deliveryLabels[delivery.channel]}：{deliveryStatus[delivery.status]}
            {delivery.reason ? `。${standingReasonLabel(delivery.reason, 'delivery')}` : null}
          </p>
          <p className={muted}>
            计划投递：<time dateTime={delivery.dueAt}>{formatLocalTime(delivery.dueAt)}</time>
            {delivery.permittedAt ? (
              <>
                {' · 获准发送：'}
                <time dateTime={delivery.permittedAt}>{formatLocalTime(delivery.permittedAt)}</time>
              </>
            ) : null}
            {' · 投递状态记录：'}
            <time dateTime={delivery.recordedAt}>{formatLocalTime(delivery.recordedAt)}</time>
          </p>
        </>
      ) : null}
      {run.draftAvailable || delivery?.conversationId ? (
        <div className="flex flex-wrap gap-x-3">
          {run.draftAvailable ? (
            <a className={linkClass} href={draftHref(taskId, run.id)} download>
              下载私人草稿
            </a>
          ) : null}
          {delivery?.conversationId ? (
            <Link
              className={linkClass}
              href={`/conversations?${new URLSearchParams({ conversation_id: delivery.conversationId })}`}
            >
              查看站内会话
            </Link>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
