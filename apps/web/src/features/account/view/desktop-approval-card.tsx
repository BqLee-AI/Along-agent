'use client';

import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import type { PendingDesktopApprovalItem } from '../model/desktop-devices';

export function DesktopApprovalCard({
  approval,
  deciding,
  onDecide,
}: {
  approval: PendingDesktopApprovalItem;
  deciding: boolean;
  onDecide: (approval: PendingDesktopApprovalItem, decision: 'approve' | 'deny') => void;
}) {
  return (
    <div
      data-testid="desktop-approval-card"
      className="along-pop-in space-y-3 rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="mt-0.5 size-5 shrink-0 text-amber-600" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="type-title-sm text-foreground">待审批的高风险桌面动作</span>
            <Badge variant="glass">
              {approval.reason === 'out_of_scope_app' ? '跨应用切换' : '高风险操作'}
            </Badge>
            <span className="type-label-sm text-muted-foreground">
              控制代次 #{approval.controlGeneration}
            </span>
          </div>
          <p className="type-body-sm text-foreground">{approval.actionSummary}</p>
          <p className="type-body-sm text-muted-foreground">
            前台应用：{approval.foregroundApp ?? '未知'} · 摘要指纹：
            <code className="font-mono text-xs">{approval.presentationHash.slice(0, 12)}</code>
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="solid"
          size="sm"
          disabled={deciding}
          onClick={() => onDecide(approval, 'approve')}
          className="along-brand-action along-control rounded-control!"
        >
          <ShieldCheck className="size-4" aria-hidden="true" />
          {deciding ? '提交中…' : '批准执行一次'}
        </Button>
        <Button
          type="button"
          color="danger"
          variant="glass"
          size="sm"
          disabled={deciding}
          onClick={() => onDecide(approval, 'deny')}
          className="along-control rounded-control!"
        >
          {deciding ? '处理中…' : '拒绝'}
        </Button>
      </div>
    </div>
  );
}
