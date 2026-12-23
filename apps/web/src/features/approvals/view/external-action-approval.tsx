'use client';

import { useEffect, useRef, useState } from 'react';
import type { ExternalActionApprovalDetail } from '@along/contracts';
import Link from '@/shell/view/workspace-link';
import type { Me } from '@/shared/session/identity';
import { PageHeading, ErrorNotice } from '@/shared/ui/page';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { useExternalActionApproval } from '../viewmodel/use-external-action-approval';
import { ExternalActionRevision } from './external-action-revision';

const kinds = {
  email_send: '发送邮件',
  feishu_calendar_upsert: '飞书日历变更',
  feishu_doc_write: '飞书文档变更',
};
const decisions = {
  pending: '等待本人核对',
  approved: '已记录批准',
  rejected: '已拒绝',
  expired: '已过期',
  superseded: '已被替换',
};
const effects = {
  not_started: '未开始执行',
  dispatching: '写许可已占用，尚无确定结果',
  executed: '已获上游回执',
  failed: '上游明确未受理',
  unknown: '结果未知',
};
const receipts = {
  confirm: '已记录批准。批准本身不是外部执行，也不承诺对方实际收到或阅读。',
  reject: '已记录拒绝。此次批准不授权外部执行。',
  revise: '原批准已被替换。新方案仍需完整核对和独立确认。',
  resolve_not_effective:
    '已登记本人核对结论。未恢复旧许可，也未重新执行；后续动作须另建提案并重新批准。',
};

export default function ExternalActionApproval({
  detail: initial,
  me,
}: {
  detail: ExternalActionApprovalDetail;
  me: Me;
}) {
  const state = useExternalActionApproval(initial, me);
  const { detail, current, busy, receipt } = state;
  const [editing, setEditing] = useState(false);
  const [basis, setBasis] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const errorSummary = useRef<HTMLDivElement>(null);
  const reviseTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (state.error) errorSummary.current?.focus();
  }, [state.error]);
  const preview =
    current &&
    detail.preview?.action.kind === detail.action_kind &&
    detail.presentation_version &&
    detail.presentation_hash
      ? detail.preview
      : null;
  const canAct = current && busy === null && Boolean(state.me?.csrf_token);
  const successor = receipt?.successor_approval_id ?? detail.successor_approval_id;
  const status = receipt?.status ?? detail.state;
  const reconcile =
    canAct &&
    detail.can_reconcile &&
    detail.effect.status === 'unknown' &&
    detail.effect.dispatch_ended_at &&
    !detail.effect.resolved_at &&
    detail.effect.permit_id &&
    detail.action_correlation_key;
  if (!state.me)
    return (
      <section className="space-y-4">
        <PageHeading title="批准身份无法核验" description="当前会话身份发生变化，已隐藏原批准。" />
        <ErrorNotice message="请重新打开原批准核对当前身份。">
          <Button
            variant="glass"
            color="default"
            role="link"
            nativeButton={false}
            render={<Link href={`/external-action-approvals/${initial.approval_id}`} />}
          >
            重新打开原批准
          </Button>
        </ErrorNotice>
      </section>
    );
  return (
    <div className="min-w-0 space-y-6 text-sm leading-6 [overflow-wrap:anywhere]">
      <PageHeading
        eyebrow="外部行动 · 独立批准"
        title={kinds[detail.action_kind]}
        description="每次批准仅对应一个冻结动作。本人决议、写许可和上游效果独立记录；不会自动重放或恢复原运行。"
      />
      <section className="space-y-3 border-b border-border pb-6" aria-labelledby="decision-heading">
        <h2 id="decision-heading" className="type-title-sm">
          本人决议
        </h2>
        <div role="status" className="flex flex-wrap items-center gap-3">
          <Badge variant="glass">{decisions[status]}</Badge>
          <span className="text-muted-foreground">
            有效期至 <time dateTime={detail.expires_at}>{detail.expires_at}</time>
          </span>
          {!current && !receipt && (
            <span className="text-muted-foreground">上次读取的状态，尚未重新核验</span>
          )}
        </div>
        <dl className="grid gap-2 sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">批准 ID</dt>
          <dd className="font-mono">{detail.approval_id}</dd>
          <dt className="text-muted-foreground">创建时间</dt>
          <dd>
            <time dateTime={detail.created_at}>{detail.created_at}</time>
          </dd>
          {detail.decision && (
            <>
              <dt className="text-muted-foreground">决议记录时间</dt>
              <dd>
                <time dateTime={detail.decision.created_at}>{detail.decision.created_at}</time>
              </dd>
            </>
          )}
        </dl>
        <div className="flex flex-wrap gap-4">
          {detail.replaces_approval_id && (
            <Link
              className="text-primary underline underline-offset-4"
              href={`/external-action-approvals/${detail.replaces_approval_id}`}
            >
              查看被替换的原批准
            </Link>
          )}
          {successor && (
            <Link
              className="text-primary underline underline-offset-4"
              href={`/external-action-approvals/${successor}`}
            >
              查看新的待批方案
            </Link>
          )}
          {detail.blocked_by_approval_id && (
            <Link
              className="text-primary underline underline-offset-4"
              href={`/external-action-approvals/${detail.blocked_by_approval_id}`}
            >
              查看阻断此次动作的批准
            </Link>
          )}
        </div>
        {receipt && <p role="status">{receipts[receipt.action]}</p>}
      </section>
      {state.error && (
        <div ref={errorSummary} tabIndex={-1}>
          <ErrorNotice message={state.error} />
        </div>
      )}
      {preview && editing && canAct && detail.can_revise ? (
        <ExternalActionRevision
          action={preview.action}
          submit={(replacement) => void state.submit({ action: 'revise', replacement })}
          cancel={() => {
            setEditing(false);
            requestAnimationFrame(() => reviseTrigger.current?.focus());
          }}
        />
      ) : (
        <section className="space-y-4" aria-labelledby="frozen-heading">
          <h2 id="frozen-heading" className="type-title-sm">
            完整冻结影响
          </h2>
          {preview ? (
            <>
              <p className="text-muted-foreground">
                下方为服务端完整所见内容。请核对所有目标、正文及影响，再逐项决定；确认和拒绝均使用此精确版本。
              </p>
              <pre className="min-w-0 whitespace-pre-wrap rounded-lg border border-border p-4 font-mono text-sm leading-6 [overflow-wrap:anywhere]">
                {preview.body}
              </pre>
              <details className="text-muted-foreground">
                <summary className="cursor-pointer">冻结展示版本与摘要</summary>
                <dl className="mt-2 space-y-1">
                  <dt>展示版本</dt>
                  <dd className="font-mono">{detail.presentation_version}</dd>
                  <dt>展示摘要</dt>
                  <dd className="font-mono">{detail.presentation_hash}</dd>
                </dl>
              </details>
              {detail.state === 'pending' && (
                <>
                  {!detail.can_confirm && (
                    <p className="text-muted-foreground">当前服务端未开放批准资格。</p>
                  )}
                  {!state.me?.csrf_token && (
                    <ErrorNotice message="当前会话不具备提交决议的资格。请重新登录核对。" />
                  )}
                  <div className="flex flex-wrap gap-3">
                    {detail.can_confirm && (
                      <Button
                        disabled={!canAct}
                        onClick={() => void state.submit({ action: 'confirm' })}
                      >
                        确认此动作（仅授权）
                      </Button>
                    )}
                    {detail.can_reject && (
                      <Button
                        disabled={!canAct}
                        variant="glass"
                        color="danger"
                        onClick={() => void state.submit({ action: 'reject' })}
                      >
                        拒绝此动作
                      </Button>
                    )}
                    {detail.can_revise && (
                      <Button
                        disabled={!canAct}
                        ref={reviseTrigger}
                        variant="clear"
                        color="default"
                        onClick={() => setEditing(true)}
                      >
                        修改待批方案
                      </Button>
                    )}
                  </div>
                </>
              )}
            </>
          ) : (
            <p className="rounded-lg border border-dashed border-border p-4 text-muted-foreground">
              {current
                ? '当前披露资格无法核验，冻结内容已遮蔽。'
                : '旧预览已遮蔽，重新读取后才可核对最新资格及冻结内容。'}
            </p>
          )}
        </section>
      )}
      <section
        className="space-y-4 border-t border-border pt-6"
        aria-labelledby="effect-heading"
        aria-busy={busy !== null}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="effect-heading" className="type-title-sm">
            外部效果
          </h2>
          <Button
            variant="glass"
            color="default"
            disabled={busy !== null}
            onClick={() => {
              setEditing(false);
              setBasis('');
              setConfirmed(false);
              void state.refresh();
            }}
          >
            {busy === 'read' ? '正在读取…' : '重新读取批准与效果'}
          </Button>
        </div>
        <div role="status" className="space-y-2">
          <Badge variant="glass">{effects[detail.effect.status]}</Badge>
          {!current && (
            <p className="text-muted-foreground">
              这是上次读取的效果，不能据此认定本次请求后的实际结果。
            </p>
          )}
          {busy && busy !== 'read' && <p>正在登记操作，等待服务端回执…</p>}
          {detail.effect.status === 'unknown' && (
            <p>尚无可核验的确定效果。仅查不到回执不等于未生效；不会自动重试。</p>
          )}
          {detail.effect.status === 'executed' && (
            <p>上游回执与原许可绑定，不承诺对方实际收到或阅读。</p>
          )}
          {detail.effect.conflict && (
            <p>存在效果证据冲突，可能发生重复外部行动；仍禁止新的写许可，单项核对不会解除冲突。</p>
          )}
        </div>
        <dl className="grid gap-2 sm:grid-cols-[max-content_1fr]">
          {current && detail.effect.permit_id && (
            <>
              <dt className="text-muted-foreground">原写许可</dt>
              <dd className="font-mono">{detail.effect.permit_id}</dd>
            </>
          )}
          {detail.effect.permitted_at && (
            <>
              <dt className="text-muted-foreground">许可时间</dt>
              <dd>
                <time dateTime={detail.effect.permitted_at}>{detail.effect.permitted_at}</time>
              </dd>
            </>
          )}
          {current && detail.effect.upstream_receipt_id && (
            <>
              <dt className="text-muted-foreground">上游回执 ID</dt>
              <dd className="whitespace-pre-wrap font-mono">{detail.effect.upstream_receipt_id}</dd>
            </>
          )}
          {detail.effect.dispatch_ended_at && (
            <>
              <dt className="text-muted-foreground">在途执行结束记录</dt>
              <dd>
                <time dateTime={detail.effect.dispatch_ended_at}>
                  {detail.effect.dispatch_ended_at}
                </time>
              </dd>
            </>
          )}
          {detail.effect.resolved_at && (
            <>
              <dt className="text-muted-foreground">已登记未生效核对</dt>
              <dd>
                <time dateTime={detail.effect.resolved_at}>{detail.effect.resolved_at}</time>
              </dd>
            </>
          )}
        </dl>
        {reconcile && (
          <form
            className="space-y-4 rounded-lg border border-border p-4"
            aria-labelledby="reconciliation-heading"
            onSubmit={(event) => {
              event.preventDefault();
              void state.submit({ action: 'reconcile', basis, confirmed });
            }}
          >
            <h3 id="reconciliation-heading" className="font-semibold">
              登记本人未生效核对
            </h3>
            <p>
              仅在已确认原动作无在途执行且上游确实未生效时登记。此结论不改写原批准、效果证据或许可，不会发起新的外部请求。
            </p>
            <p className="text-muted-foreground">
              原动作关联键：<span className="font-mono">{detail.action_correlation_key}</span>
            </p>
            <div className="grid gap-2">
              <Label htmlFor="reconciliation-basis">上游核对依据（必填）</Label>
              <Textarea
                id="reconciliation-basis"
                required
                maxLength={4000}
                rows={4}
                value={basis}
                onChange={(event) => setBasis(event.target.value)}
              />
            </div>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                className="mt-1 size-4 accent-primary"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              我已核实原动作没有在途执行，且上游明确未生效。
            </label>
            <Button type="submit" disabled={!confirmed || !basis.trim()}>
              登记未生效核对（不重发）
            </Button>
          </form>
        )}
      </section>
    </div>
  );
}
