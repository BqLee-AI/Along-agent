import { ArrowUpRight, BookOpen, ListChecks, Monitor } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import WorkspaceLink from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import { capabilities } from '../model/capabilities';
import type { Capability } from '../model/capabilities';

const icons: Record<Capability, LucideIcon> = {
  journal: BookOpen,
  devices: Monitor,
  todos: ListChecks,
};

export function CapabilityScreen({ capability }: { capability: Capability }) {
  const page = capabilities[capability];
  const Icon = icons[capability];
  return (
    <div className="w-full min-w-0" data-testid="capability-page">
      <PageHeading title={page.title} />
      <section
        className="flex min-w-0 flex-wrap items-center gap-3 rounded-xl border border-separator bg-muted px-4 py-3"
        aria-label="开放状态"
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-control bg-foreground/5">
          <Icon className="size-4" strokeWidth={1.5} aria-hidden="true" />
        </span>
        <p className="min-w-0 flex-1 text-sm text-muted-foreground">{page.boundary}</p>
        {page.related.length ? (
          <nav aria-label="相关入口" className="flex flex-wrap gap-2">
            {page.related.map((link) => (
              <WorkspaceLink
                key={link.href}
                href={link.href}
                className="along-control inline-flex h-9 items-center gap-1.5 rounded-full bg-foreground px-4 text-[13px] font-medium text-background hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:min-h-11"
              >
                {link.label}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </WorkspaceLink>
            ))}
          </nav>
        ) : null}
      </section>
    </div>
  );
}
