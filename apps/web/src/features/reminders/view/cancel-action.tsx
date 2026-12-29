'use client';

import { useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import type { ReminderDetailController } from '../viewmodel/use-reminder-detail';
import { cancellationAllowed, taskStateLabel } from '../model/data';
import { ResourceError } from './resource-ui';

export default function CancelAction({ controller }: { controller: ReminderDetailController }) {
  const [confirming, setConfirming] = useState(false);
  const { task, identity, failure } = controller;
  if (!task || !identity) return null;
  const { state } = task;
  const recurring = Boolean(task.series_id);
  const busy = controller.busy === 'read' || controller.busy === 'cancel';
  const error = failure?.source === 'read' ? failure.error : controller.cancelError;
  const returnTo = `/tasks/${encodeURIComponent(task.task_id)}`;
  return (
    <section
      className="min-w-0 space-y-3.5 rounded-2xl border border-separator/85 bg-surface p-4 shadow-2xs [overflow-wrap:anywhere]"
      aria-labelledby="cancel-heading"
      aria-busy={busy}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="cancel-heading" className="text-sm font-semibold text-foreground">
          {recurring ? '跳过本次提醒' : '取消这条提醒'}
        </h2>
        <span
          role="status"
          className="rounded-full bg-muted/80 px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground"
        >
          {taskStateLabel(state)}
        </span>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        {recurring ? '仅跳过这一次，不影响后续重复计划。' : '仅取消这一次提醒。'}
        已发出的通知无法撤回，实际取消以系统确认为准。
      </p>
      {!identity.ok ? (
        <ResourceError error={identity} returnTo={returnTo}>
          <Button
            variant="glass"
            color="default"
            size="sm"
            disabled={busy}
            onClick={() => void controller.recover('identity')}
          >
            重新读取身份
          </Button>
        </ResourceError>
      ) : !identity.data.csrf_token ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <span>登录凭据尚未就绪，暂不能提交取消。</span>
          <Button
            variant="glass"
            color="default"
            size="sm"
            disabled={busy}
            onClick={() => void controller.recover('identity')}
          >
            重新读取身份
          </Button>
        </div>
      ) : null}
      {controller.uncertain ? (
        <Alert variant="glass" className="along-feedback">
          <Alert.Content>
            <Alert.Title>取消结果待确认</Alert.Title>
            <Alert.Description>
              请求可能已被处理，请先刷新状态；系统不会自动补发取消。
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {controller.accepted && (state === 'cancelled' || state === 'cancel_pending') ? (
        <Alert variant="glass" className="along-feedback">
          <Alert.Content>
            <Alert.Title>{state === 'cancelled' ? '提醒已取消' : '已提交取消申请'}</Alert.Title>
            <Alert.Description>
              {state === 'cancelled'
                ? '系统已确认取消，历史通知记录仍会保留。'
                : '取消请求正在等待系统确认，暂不能视作已取消。'}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {!cancellationAllowed(state) ? (
        <p className="text-xs text-muted-foreground">
          {state === 'cancel_pending'
            ? '取消请求处理中，请稍后刷新查看最终结果。'
            : '当前状态无需或不支持取消。'}
        </p>
      ) : null}
      {error ? <ResourceError error={error} returnTo={returnTo} /> : null}
      {confirming && controller.canCancel ? (
        <div className="along-reveal space-y-3 rounded-xl border border-destructive/25 bg-destructive/5 p-3">
          <p className="text-xs font-medium text-foreground">
            {recurring ? '确定跳过这一次提醒？后续周期不受影响。' : '确定要取消这条提醒吗？'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="glass" color="default" size="sm" onClick={() => setConfirming(false)}>
              保留提醒
            </Button>
            <Button
              color="danger"
              size="sm"
              disabled={!controller.canCancel}
              onClick={() => {
                setConfirming(false);
                void controller.cancel();
              }}
            >
              确认取消此提醒
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2 pt-0.5">
          <Button
            variant="glass"
            color="default"
            size="sm"
            disabled={!controller.canCancel}
            onClick={() => setConfirming(true)}
          >
            {controller.busy === 'cancel' ? '正在提交…' : '取消这条提醒'}
          </Button>
          <Button
            variant="clear"
            color="default"
            size="sm"
            disabled={busy}
            onClick={() => void controller.recover()}
          >
            {controller.busy === 'read' ? '刷新中…' : '读取取消状态'}
          </Button>
        </div>
      )}
    </section>
  );
}
