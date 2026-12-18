'use client';

import { useEffect, useRef, useState } from 'react';
import { ListChecks } from 'lucide-react';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Button } from '@lorelum/lumen-ui/components/button';
import {
  FollowupPageSchema,
  FollowupViewSchema,
  type FollowupListedPayload,
} from '@along/contracts';
import { api, writeOptions } from '@/shared/http/eden';
import { readEnvelope } from '@/shared/http/client';
import { MeSchema } from '@/shared/session/identity';
import { HintTooltip } from '@/shared/ui/hint-tooltip';

type Item = FollowupListedPayload['followups'][number];

const statusText: Record<Item['status'], string> = {
  scheduled: '等待到期',
  queued: '等待复查',
  expired: '已过执行时限',
  rejected: '无法执行',
  running: '正在复查',
  paused: '已暂停',
  suspended_approval: '等待批准',
  done: '已结束',
  failed: '复查失败',
  cancelled: '已撤销',
};
const outcomeText: Record<NonNullable<Item['outcome']>, string> = {
  condition_met: '已触发通知条件',
  condition_not_met: '未触发通知条件',
  needs_input: '需要补充信息',
  failed: '无法完成复查',
};
const deliveryText: Record<NonNullable<Item['delivery_status']>, string> = {
  pending: '站内通知等待受理',
  unknown: '站内通知受理状态待核对',
  accepted: '站内通知已受理',
};

export function ConversationFollowups({
  conversationId,
  triggerClass,
}: {
  conversationId: string;
  triggerClass: string;
}) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      await action(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : '无法读取复查记录。');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function load(after: string | null) {
    return perform(async (signal) => {
      const response = await api.api.v1
        .conversations({ id: conversationId })
        .followups.get({ query: after ? { after } : {}, fetch: { signal } });
      const page = FollowupPageSchema.parse(await readEnvelope(response));
      signal.throwIfAborted();
      setItems((previous) => (after ? [...previous, ...page.followups] : page.followups));
      setCursor(page.next_cursor);
    });
  }

  function cancel(id: string) {
    return perform(async (signal) => {
      const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
      signal.throwIfAborted();
      const response = await api.api.v1
        .conversations({ id: conversationId })
        .followups({ followup: id })
        .actions.cancel.post({}, writeOptions(me.csrf_token, signal));
      const result = FollowupViewSchema.parse(await readEnvelope(response));
      signal.throwIfAborted();
      setItems((previous) =>
        previous.map((row) => (row.followup_id === result.followup_id ? result : row)),
      );
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value) void load(null);
        else {
          request.current?.abort();
          request.current = null;
          setBusy(false);
          setItems([]);
          setCursor(null);
        }
      }}
    >
      <HintTooltip
        title="本会话的资料复查"
        description="查看你在这段对话里安排的一次性到期资料检查与触发状态，也可随时撤销。"
        side="bottom"
      >
        <Dialog.Trigger className={triggerClass} aria-label="本会话的复查">
          <ListChecks className="size-4" aria-hidden="true" />
          <span className="hidden sm:inline">复查</span>
        </Dialog.Trigger>
      </HintTooltip>
      <Dialog.Content className="flex max-h-[85dvh] max-w-xl flex-col">
        <Dialog.Header>
          <Dialog.Title>本会话的复查</Dialog.Title>
          <Dialog.Description>查看复查结果，或撤销等待执行的委托。</Dialog.Description>
        </Dialog.Header>
        <div className="min-h-0 space-y-3 overflow-y-auto py-2 text-sm">
          {error && <p role="alert">{error}</p>}
          {busy && <p role="status">处理中…</p>}
          {!busy && !error && !items.length && <p>还没有复查记录。</p>}
          <ul className="divide-y divide-separator">
            {items.map((row) => (
              <li key={row.followup_id} className="space-y-1 py-3 [overflow-wrap:anywhere]">
                <p className="font-medium">{row.path}</p>
                <p>通知条件：{row.condition}</p>
                <p>
                  到期时间：<time dateTime={row.due_at}>{row.due_at}</time>
                </p>
                <p>{row.outcome ? outcomeText[row.outcome] : statusText[row.status]}</p>
                {row.delivery_status && <p>{deliveryText[row.delivery_status]}</p>}
                {row.receipt_id && <p>受理回执：{row.receipt_id}</p>}
                {(row.status === 'scheduled' || row.status === 'queued') && (
                  <Button
                    variant="glass"
                    disabled={busy}
                    onClick={() => void cancel(row.followup_id)}
                  >
                    撤销复查
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {cursor && (
            <Button variant="glass" disabled={busy} onClick={() => void load(cursor)}>
              更多记录
            </Button>
          )}
          <Button variant="glass" disabled={busy} onClick={() => void load(null)}>
            刷新
          </Button>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
