'use client';

import type { ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Inbox, type LucideIcon } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';

export function PageHeading({
  title,
  description,
  eyebrow,
  actions,
}: {
  title: string;
  description?: ReactNode;
  eyebrow?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="mb-6 flex min-w-0 flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        {eyebrow && <p className="type-label-sm mb-1 text-muted-foreground">{eyebrow}</p>}
        <h1 tabIndex={-1} className="type-title-lg">
          {title}
        </h1>
        {description && (
          <div className="type-body-sm mt-0.5 max-w-2xl text-muted-foreground">{description}</div>
        )}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}

export function EmptyState({
  title,
  description,
  icon: Icon = Inbox,
  children,
}: {
  title: string;
  description?: ReactNode;
  icon?: LucideIcon;
  children?: ReactNode;
}) {
  return (
    <section className="along-feedback rounded-lg border border-dashed border-border px-6 py-10">
      <div className="flex max-w-md flex-col items-start">
        <Icon className="mb-3 size-5 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
        <h3 className="type-title-sm">{title}</h3>
        {description && <p className="type-body-sm mt-1 text-muted-foreground">{description}</p>}
        {children && <div className="mt-4 flex flex-wrap items-center gap-3">{children}</div>}
      </div>
    </section>
  );
}

export function StatusNotice({ message }: { message: string }) {
  return (
    <div
      role="status"
      className="along-toast-enter flex items-center gap-2 rounded-2xl border border-brand/25 bg-brand/10 px-4 py-2.5 text-sm text-brand-ink"
    >
      <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </div>
  );
}

export function ErrorNotice({ message, children }: { message: string; children?: ReactNode }) {
  return (
    <Alert color="danger" role="alert" variant="glass" className="along-feedback">
      <Alert.Icon>
        <AlertCircle aria-hidden="true" />
      </Alert.Icon>
      <Alert.Content>
        <Alert.Title className="type-title-sm">未能完成此次操作</Alert.Title>
        <Alert.Description className="type-body-sm break-words [overflow-wrap:anywhere]">
          <p>{message}</p>
          {children && <div className="mt-3 flex flex-wrap gap-3">{children}</div>}
        </Alert.Description>
      </Alert.Content>
    </Alert>
  );
}
