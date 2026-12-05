import type { ReactNode } from 'react';
import { Check, type LucideIcon } from 'lucide-react';
import { Card } from '@lorelum/lumen-ui/components/card';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Tooltip } from '@lorelum/lumen-ui/components/tooltip';

export function ConnectionCard({
  name,
  logo,
  connected,
  detail,
  actions,
  children,
}: {
  name: string;
  logo: ReactNode;
  connected: boolean;
  detail?: string;
  actions: ReactNode;
  children?: ReactNode;
}) {
  return (
    <Card variant="soft" className="w-full max-w-72 gap-3 rounded-2xl p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="relative grid size-11 shrink-0 place-items-center">
            {logo}
            {connected && (
              <span
                role="status"
                title="已连接"
                className="absolute -end-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full bg-brand text-primary-foreground ring-2 ring-surface"
              >
                <Check className="size-2.5 stroke-[3]" aria-hidden="true" />
                <span className="sr-only">已连接</span>
              </span>
            )}
          </span>
          <div className="min-w-0">
            <span className="text-sm font-medium">{name}</span>
            {detail && (
              <p className="truncate text-xs text-muted-foreground" title={detail}>
                {detail}
              </p>
            )}
          </div>
        </div>
        <div
          className={`flex shrink-0 items-center gap-1${connected ? ' border-s border-separator ps-2' : ''}`}
        >
          {actions}
        </div>
      </div>
      {children}
    </Card>
  );
}

export function ConnectionAction({
  icon: Icon,
  label,
  disabled,
  destructive = false,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  disabled: boolean;
  destructive?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip>
      <Tooltip.Trigger
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={`along-control grid size-9 shrink-0 place-items-center rounded-xl focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40 max-lg:size-11 ${
          destructive
            ? 'text-destructive hover:bg-destructive/10'
            : 'text-secondary-foreground hover:bg-muted hover:text-foreground'
        }`}
      >
        <Icon className="size-4" aria-hidden="true" />
      </Tooltip.Trigger>
      <Tooltip.Content>{label}</Tooltip.Content>
    </Tooltip>
  );
}

export function DisconnectConfirmation({
  children,
  label,
  busy,
  onConfirm,
  onCancel,
}: {
  children: ReactNode;
  label: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="space-y-2">
      <p className="text-sm">{children}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" color="danger" disabled={busy} onClick={onConfirm}>
          {label}
        </Button>
        <Button type="button" variant="glass" color="default" disabled={busy} onClick={onCancel}>
          取消
        </Button>
      </div>
    </div>
  );
}
