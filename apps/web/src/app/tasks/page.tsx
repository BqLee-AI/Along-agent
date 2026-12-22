import { EXTENSION_PREFILL_REF_PATTERN } from '@along/contracts';
import { ClipboardCheck } from 'lucide-react';
import type { PageQuery } from '@/shared/session/navigation';
import { RemindersScreen } from '@/features/reminders/view/reminders-screen';
import { TaskSegmentNav } from '@/features/reminders/view/task-segment-nav';
import { RecurringScreen } from '@/features/reminders/view/recurring-screen';
import { StandingTasksScreen } from '@/features/standing-tasks/view/standing-tasks-screen';
import { standingHref, type ReplyReference } from '@/features/standing-tasks/model/standing-task';
import { PageHeading } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';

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
  const tab = first(query.tab);
  const activeTab = tab === 'standing' || tab === 'recurring' ? tab : 'reminders';
  const status = first(query.status);
  const { prefillReference, prefillRef } =
    activeTab === 'standing' ? parseStandingPrefillParams(query) : {};
  const segments = [
    {
      id: 'reminders' as const,
      label: '一次性提醒',
      href: status ? `/tasks?${new URLSearchParams({ status })}` : '/tasks',
    },
    {
      id: 'recurring' as const,
      label: '重复提醒',
      href: `/tasks?${new URLSearchParams({ tab: 'recurring', ...(status ? { status } : {}) })}`,
    },
    {
      id: 'standing' as const,
      label: '常事',
      href: standingHref(undefined, undefined, status),
    },
  ];
  return (
    <div className="min-w-0">
      <PageHeading title="提醒" />
      <TaskSegmentNav
        segments={segments}
        activeTab={activeTab}
        trailing={
          activeTab === 'reminders' ? (
            <Link
              href="/approvals"
              className="along-control inline-flex h-8 items-center gap-1.5 rounded-full border border-separator/85 bg-surface px-3 text-xs font-medium text-secondary-foreground hover:border-brand/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ClipboardCheck className="size-3.5 text-brand-ink" aria-hidden="true" />
              待确认
            </Link>
          ) : null
        }
      />
      <div key={activeTab} className="along-panel-switch">
        {activeTab === 'standing' ? (
          <StandingTasksScreen
            taskId={first(query.taskId)}
            runId={first(query.runId)}
            reminderStatus={status}
            prefillReference={prefillReference}
            prefillRef={prefillRef}
          />
        ) : activeTab === 'recurring' ? (
          <RecurringScreen />
        ) : (
          <RemindersScreen query={query} />
        )}
      </div>
    </div>
  );
}
