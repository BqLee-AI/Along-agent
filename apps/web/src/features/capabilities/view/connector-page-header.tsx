'use client';

import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';

export function ConnectorPageHeader({
  title,
  description,
  showBack = true,
  backHref = '/connectors',
  backLabel = '返回连接应用',
  error,
  notice,
  pending,
  retryLabel,
  onRetry,
  actions,
}: {
  title: string;
  description: string;
  showBack?: boolean;
  backHref?: string;
  backLabel?: string;
  error?: string | null;
  notice?: string | null;
  pending?: string | null;
  retryLabel?: string;
  onRetry?: () => void;
  actions?: ReactNode;
}) {
  return (
    <>
      <div className="space-y-3">
        {showBack && (
          <Button
            render={<WorkspaceLink href={backHref} />}
            nativeButton={false}
            role="link"
            variant="clear"
            size="sm"
            className="-ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-4" aria-hidden="true" />
            {backLabel}
          </Button>
        )}
        <PageHeading title={title} description={description} actions={actions} />
      </div>
      {error && <ErrorNotice message={error} />}
      {notice && (
        <p
          className="rounded-2xl border border-separator bg-surface px-4 py-3 type-body-sm text-foreground"
          role="status"
        >
          {notice}
        </p>
      )}
      {pending && (
        <p className="type-body-sm text-muted-foreground" role="status">
          {pending}
        </p>
      )}
      {retryLabel && onRetry && (
        <Button type="button" variant="glass" className="min-h-10" onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
    </>
  );
}
