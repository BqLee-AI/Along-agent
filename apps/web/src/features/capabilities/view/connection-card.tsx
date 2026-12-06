import type { ReactNode } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import type { LucideIcon } from 'lucide-react';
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
    <section aria-label={name} className="along-settings-surface flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 flex-1 basis-36 items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center [&_img]:max-h-full">{logo}</span>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="type-title-sm wrap-anywhere">{name}</h2>
              {connected && <Badge variant="glass">已连接</Badge>}
            </div>
            {detail && <p className="type-body-sm text-muted-foreground wrap-anywhere">{detail}</p>}
          </div>
        </div>
        {actions && (
          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1">{actions}</div>
        )}
      </div>
      {children}
    </section>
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
    <div className="space-y-3 border-t border-separator pt-3">
      <p className="type-body-sm text-muted-foreground">{children}</p>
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
