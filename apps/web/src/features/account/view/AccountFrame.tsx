import type { ReactNode } from 'react';
import { Card } from '@lorelum/lumen-ui/components/card';
import { PageHeading } from '@/shared/ui/page';
import { Brand } from '@/shared/ui/brand';
import type { AccountView } from '../model/account';

/** `account` is the inline profile page; every other kind is a focused panel without the shell. */
export type AccountFrameKind = AccountView | 'standalone';

export function AccountFrame({
  view,
  title,
  description,
  actions,
  children,
}: {
  view: AccountFrameKind;
  title: string;
  description: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  if (view === 'login') {
    return (
      <div className="along-login-typography along-reveal mx-auto w-full min-w-0 max-w-md space-y-5">
        <div className="flex justify-center">
          <a
            href="/"
            aria-label="Along 首页"
            className="inline-flex min-h-11 items-center rounded-control px-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <Brand height={32} />
          </a>
        </div>
        <Card material="panel" shadow="sm" className="gap-0 rounded-3xl wrap-anywhere">
          <header className="space-y-2 px-6 pt-7 pb-6 sm:px-9 sm:pt-9">
            <h1 className="text-2xl leading-8 font-semibold">{title}</h1>
            <p className="text-sm leading-6 text-secondary-foreground">{description}</p>
            {actions}
          </header>
          <div className="min-w-0 space-y-4 px-6 pb-5 sm:px-9">{children}</div>
        </Card>
      </div>
    );
  }

  return (
    <div
      className={
        view === 'account'
          ? 'w-full min-w-0 max-w-2xl [overflow-wrap:anywhere]'
          : 'mx-auto w-full min-w-0 max-w-md space-y-7 px-5 py-8 [overflow-wrap:anywhere] sm:py-12'
      }
    >
      {view !== 'account' ? (
        <a
          href="/"
          aria-label="Along 首页"
          className="inline-flex min-h-8 max-lg:min-h-11 items-center rounded-lg text-base font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Brand height={24} />
        </a>
      ) : null}
      <PageHeading title={title} description={description} actions={actions} />
      {view === 'account' ? (
        <div className="min-w-0 space-y-5">{children}</div>
      ) : (
        <Card
          material="panel"
          shadow="sm"
          className="gap-0 rounded-2xl border border-border bg-(--surface) px-5 py-6 sm:px-7"
        >
          <div className="min-w-0 space-y-7">{children}</div>
        </Card>
      )}
    </div>
  );
}
