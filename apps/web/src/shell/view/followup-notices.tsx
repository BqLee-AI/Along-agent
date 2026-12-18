'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Bell } from 'lucide-react';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { FollowupNoticesSchema, type FollowupNotices } from '@along/contracts';
import { api } from '@/shared/http/eden';
import { readEnvelope } from '@/shared/http/client';
import { HintTooltip } from '@/shared/ui/hint-tooltip';

export function FollowupNoticesControl({ className }: { className: string }) {
  const [open, setOpen] = useState(false);
  const [notices, setNotices] = useState<FollowupNotices['notices'] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let pending = false;
    async function refresh() {
      if (document.visibilityState === 'hidden' || pending) return;
      pending = true;
      try {
        const response = await api.api.v1['followup-notices'].get({ fetch: { signal } });
        signal.throwIfAborted();
        if (response.response.status === 401 || response.response.status === 403) setNotices(null);
        const page = FollowupNoticesSchema.parse(await readEnvelope(response));
        signal.throwIfAborted();
        setNotices(page.notices);
        setFailed(false);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <HintTooltip
        title="复查通知"
        description="当你让助理到期核查某份资料且条件命中时，通知会汇总到这里，点开可回到原会话。"
        side="left"
      >
        <Dialog.Trigger
          className={className}
          aria-label={notices?.length ? `复查通知，最近 ${notices.length} 条` : '复查通知'}
        >
          <span className="relative">
            <Bell className="size-5 lg:size-[18px]" aria-hidden="true" />
            {!!notices?.length && (
              <span
                aria-hidden="true"
                className="absolute -end-3 -top-2 min-w-4 rounded-full bg-(--along-selection) px-1 text-center text-[10px] leading-4 text-brand-ink"
              >
                {notices.length}
              </span>
            )}
          </span>
          <span className="lg:hidden">通知</span>
        </Dialog.Trigger>
      </HintTooltip>
      <Dialog.Content className="flex max-h-[85dvh] max-w-xl flex-col">
        <Dialog.Header>
          <Dialog.Title>复查通知</Dialog.Title>
          <Dialog.Description>查看最近已受理的通知，并返回发起复查的会话。</Dialog.Description>
        </Dialog.Header>
        <div className="min-h-0 overflow-y-auto py-2 text-sm">
          {failed && <p role="status">暂时无法获取最新复查通知。</p>}
          {!failed && !notices && <p role="status">正在读取复查通知…</p>}
          {!failed && notices?.length === 0 && <p>还没有复查通知。</p>}
          <ul className="divide-y divide-separator">
            {notices?.map((notice) => (
              <li key={notice.notice_id} className="space-y-1 py-3 [overflow-wrap:anywhere]">
                <p className="font-medium">已触发通知条件：{notice.condition}</p>
                <time className="block text-secondary-foreground" dateTime={notice.accepted_at}>
                  {notice.accepted_at}
                </time>
                <Link
                  className="inline-flex min-h-11 items-center text-brand-ink underline"
                  href={`/conversations?${new URLSearchParams({ conversation_id: notice.conversation_id })}`}
                  onNavigate={() => setOpen(false)}
                >
                  打开原会话
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
