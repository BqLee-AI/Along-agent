'use client';

import { useContext, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { WorkspaceNavigationContext } from '@/shell/viewmodel/workspace-navigation-context';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import {
  listStandingTasks,
  standingError,
  standingHref,
  type ReplyReference,
  type StandingPrefill,
} from '../model/standing-task';
import { useStandingResource } from '../viewmodel/use-standing-task';
import { StandingEditorLoader } from './standing-task-editor-loader';
import {
  cadenceLabel,
  linkClass,
  muted,
  StandingSchedule,
  taskLabels,
} from './standing-task-presentation';
import { StandingTaskDetail } from './standing-task-detail';

export function StandingTasksScreen({
  taskId,
  runId,
  reminderStatus,
  prefillReference,
  initialPrefill,
}: {
  taskId?: string;
  runId?: string;
  reminderStatus?: string;
  prefillReference?: ReplyReference;
  initialPrefill?: StandingPrefill;
}) {
  const router = useRouter();
  const workspaceHref = useContext(WorkspaceNavigationContext);
  const tasks = useStandingResource(listStandingTasks);
  const [creating, setCreating] = useState(() => Boolean(prefillReference || initialPrefill));
  const [activePrefillRef, setActivePrefillRef] = useState<ReplyReference | undefined>(
    prefillReference,
  );
  const [activeInitialPrefill, setActiveInitialPrefill] = useState<StandingPrefill | undefined>(
    initialPrefill,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const selected = tasks.value?.find((item) => item.id === taskId);
  function openTask(id: string, run?: string) {
    const href = standingHref(id, run, reminderStatus);
    router.push(workspaceHref?.(href) ?? href, { scroll: false });
  }
  return (
    <section
      aria-labelledby="standing-list-heading"
      className="min-w-0 space-y-4 [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="standing-list-heading" className="type-title-md">
          常事
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={tasks.loading}
            onClick={tasks.reload}
          >
            刷新常事
          </Button>
          {creating ? null : (
            <Button
              id="new-standing-task"
              type="button"
              onClick={() => {
                setNotice(null);
                setCreating(true);
              }}
            >
              新建常事
            </Button>
          )}
        </div>
      </div>
      {notice ? (
        <p role="status" className={muted}>
          {notice}
        </p>
      ) : null}
      {creating ? (
        <StandingEditorLoader
          reference={activePrefillRef}
          initialPrefill={activeInitialPrefill}
          onCancel={() => {
            setCreating(false);
            setActivePrefillRef(undefined);
            setActiveInitialPrefill(undefined);
            requestAnimationFrame(() => document.getElementById('new-standing-task')?.focus());
          }}
          onSaved={(task) => {
            setCreating(false);
            setActivePrefillRef(undefined);
            setActiveInitialPrefill(undefined);
            setNotice('常事已启用。');
            tasks.reload();
            openTask(task.id);
          }}
        />
      ) : null}
      {tasks.error ? <ErrorNotice message={standingError(tasks.error)} /> : null}
      {tasks.loading ? (
        <p role="status" className={muted}>
          正在读取常事…
        </p>
      ) : null}
      {tasks.value?.length === 0 ? (
        <EmptyState title="暂无常事" description="可以创建一条常事，或从 Bot 回复预填草稿。" />
      ) : null}
      {tasks.value?.length ? (
        <ul className="along-workspace-card divide-y divide-separator">
          {tasks.value.map((item) => (
            <li
              key={item.id}
              className={`min-w-0 space-y-1 rounded-control px-4 py-3${item.id === taskId ? ' bg-(--along-selection)' : ''}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link
                  href={standingHref(item.id, undefined, reminderStatus)}
                  scroll={false}
                  aria-current={item.id === taskId ? 'location' : undefined}
                  className={`${linkClass} type-title-sm`}
                >
                  {item.title}
                </Link>
                <Badge variant="glass">{taskLabels[item.status]}</Badge>
              </div>
              <p className={muted}>
                {item.botName} · {cadenceLabel(item.cadence)} · {item.timezone}
              </p>
              <StandingSchedule task={item} />
            </li>
          ))}
        </ul>
      ) : null}
      {selected ? (
        <StandingTaskDetail
          key={selected.id}
          task={selected}
          runId={runId}
          reminderStatus={reminderStatus}
          reloadTasks={tasks.reload}
          selectRun={(id) => openTask(selected.id, id)}
        />
      ) : null}
      {taskId && tasks.value && !tasks.loading && !tasks.error && !selected ? (
        <ErrorNotice message="找不到这条常事。" />
      ) : null}
    </section>
  );
}
