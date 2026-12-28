import type { ReactNode } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Tooltip } from '@lorelum/lumen-ui/components/tooltip';

export const CONNECTOR_TILE_CLASS =
  'along-card-interactive flex items-center gap-3.5 rounded-2xl border border-separator bg-surface px-4 py-3.5 hover:bg-(--along-sidebar)/60';

export const CONNECTOR_BOUNDARY_TAG_CLASS =
  'inline-flex shrink-0 items-center rounded-md bg-(--along-selection) px-1.5 py-0.5 text-[11px] font-medium text-brand-ink';

export const CONNECTOR_CONNECT_CHIP_CLASS =
  'along-control grid size-9 shrink-0 cursor-pointer place-items-center rounded-control bg-(--along-selection) text-brand-ink hover:bg-(--brand) hover:text-(--primary-foreground) focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40';

export const CONNECTOR_MANAGE_CHIP_CLASS =
  'along-control inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-brand/35 bg-surface px-3 text-xs font-medium text-brand-ink hover:bg-(--along-selection)/60 focus-visible:outline-2 focus-visible:outline-ring';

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
