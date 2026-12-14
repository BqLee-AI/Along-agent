import { EXTENSION_PREFILL_REF_PATTERN } from '@along/contracts';
import type { PageQuery } from '@/shared/session/navigation';
import { RemindersScreen } from '@/features/reminders/view/reminders-screen';
import { StandingTasksScreen } from '@/features/standing-tasks/view/standing-tasks-screen';
import { standingHref, type ReplyReference } from '@/features/standing-tasks/model/standing-task';
import Link from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function parseStandingPrefillParams(query: PageQuery): {
  prefillReference?: ReplyReference;
  prefillRef?: string;
} {
  const conversationId = first(query.prefillConversationId)?.trim();
  const messageId = first(query.prefillMessageId)?.trim();
  if (conversationId && messageId && UUID_RE.test(conversationId) && UUID_RE.test(messageId)) {
    return { prefillReference: { conversationId, messageId } };
  }
  const ref = first(query.prefillRef)?.trim();
  if (ref && EXTENSION_PREFILL_REF_PATTERN.test(ref)) {
    return { prefillRef: ref };
  }
  return {};
}

export default async function TasksPage({ searchParams }: { searchParams: Promise<PageQuery> }) {
  const query = await searchParams;
  const standing = first(query.tab) === 'standing';
  const status = first(query.status);
  const { prefillReference, prefillRef } = standing ? parseStandingPrefillParams(query) : {};
  const segments = [
    {
      label: '提醒（一次性）',
      href: status ? `/tasks?${new URLSearchParams({ status })}` : '/tasks',
    },
    { label: '常事（按固定节律）', href: standingHref(undefined, undefined, status) },
  ];
  return (
    <div className="min-w-0">
      <PageHeading title="任务" />
      <nav
        aria-label="任务类型"
        className="mb-4 flex flex-wrap gap-2 border-b border-separator pb-2"
      >
        {segments.map(({ label, href }, index) => {
          const current = standing === (index === 1);
          return (
            <Link
              key={label}
              href={href}
              aria-current={current ? 'page' : undefined}
              className={`along-control inline-flex min-h-8 items-center rounded-control px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11 ${
                current
                  ? 'bg-muted text-foreground'
                  : 'text-secondary-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {label}
            </Link>
          );
        })}
      </nav>
      {standing ? (
        <StandingTasksScreen
          taskId={first(query.taskId)}
          runId={first(query.runId)}
          reminderStatus={status}
          prefillReference={prefillReference}
          prefillRef={prefillRef}
        />
      ) : (
        <RemindersScreen query={query} />
      )}
    </div>
  );
}
