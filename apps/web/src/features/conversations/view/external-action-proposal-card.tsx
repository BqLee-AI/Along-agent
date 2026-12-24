'use client';

import type { ExternalActionProposalReceipt } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Card } from '@lorelum/lumen-ui/components/card';
import { CalendarPlus, FileEdit, Mail } from 'lucide-react';
import { formatLocalTime } from '@/shared/format/local-time';

const kindMeta = {
  email_send: { label: '发送邮件提案', Icon: Mail },
  feishu_calendar_upsert: { label: '飞书日程新建提案', Icon: CalendarPlus },
  feishu_doc_write: { label: '飞书文档变更提案', Icon: FileEdit },
} as const;

/**
 * Read-only card for independent external action proposals returned inside a conversation.
 * Clearly distinguishes proposal creation from owner approval or upstream execution.
 */
export function ExternalActionProposalCard({
  receipt,
}: {
  receipt: ExternalActionProposalReceipt;
}) {
  const { label, Icon } = kindMeta[receipt.action_kind];
  const expires = formatLocalTime(receipt.expires_at);
  return (
    <Card material="panel" size="sm" className="space-y-3 px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Icon className="size-4 shrink-0 text-primary" aria-hidden="true" />
          {label}
        </h3>
        <Badge variant="glass">待本人核对</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        仅已创建独立待核对提案，未挂起当前运行、未获批准、也未执行外部操作。
        {expires ? ` 有效期至 ${expires}。` : ''}
      </p>
      <a
        className="inline-flex min-h-8 max-lg:min-h-11 items-center text-sm text-primary underline underline-offset-4"
        href={`/external-action-approvals/${encodeURIComponent(receipt.approval_id)}`}
        target="_blank"
        rel="noopener noreferrer"
      >
        打开完整冻结预览与核对 ↗ 新标签页
      </a>
    </Card>
  );
}
