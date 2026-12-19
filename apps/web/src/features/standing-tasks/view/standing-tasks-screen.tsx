'use client';

import { useContext, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarClock, Plus, RefreshCw } from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { WorkspaceNavigationContext } from '@/shell/viewmodel/workspace-navigation-context';
import { ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import {
  listStandingTasks,
  standingError,
  standingHref,
  type ReplyReference,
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
  prefillRef,
}: {
  taskId?: string;
  runId?: string;
  reminderStatus?: string;
  prefillReference?: ReplyReference;
  prefillRef?: string;
}) {
  const router = useRouter();
  const workspaceHref = useContext(WorkspaceNavigationContext);
  const tasks = useStandingResource(listStandingTasks);
  const [creating, setCreating] = useState(() => Boolean(prefillReference || prefillRef));
  const [activePrefillRef, setActivePrefillRef] = useState<ReplyReference | undefined>(
    prefillReference,
  );
  const [activeOpaquePrefillRef, setActiveOpaquePrefillRef] = useState<string | undefined>(
    prefillRef,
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
      className="along-stagger min-w-0 space-y-4 [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="standing-list-heading"
          className="type-label-sm tracking-wide text-muted-foreground"
        >
          常事列表
        </h2>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={tasks.loading}
            onClick={tasks.reload}
            aria-label="刷新常事"
            title="刷新常事"
            className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-separator/85 bg-surface text-muted-foreground hover:border-brand/40 hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw
              className={`size-3.5 ${tasks.loading ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
          </button>
          {creating ? null : (
            <button
              id="new-standing-task"
              type="button"
              onClick={() => {
                setNotice(null);
                setCreating(true);
              }}
              className="along-control inline-flex h-8 cursor-pointer items-center gap-1 rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground shadow-xs hover:opacity-92"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              新建常事
            </button>
          )}
        </div>
      </div>
      {notice ? (
        <p
          role="status"
          className="along-toast-enter inline-flex items-center rounded-full bg-(--along-selection) px-3 py-1 text-xs font-medium text-brand-ink"
        >
          {notice}
        </p>
      ) : null}
      {creating ? (
        <div className="along-panel-switch">
          <StandingEditorLoader
            reference={activePrefillRef}
            prefillRef={activeOpaquePrefillRef}
            onCancel={() => {
              setCreating(false);
              setActivePrefillRef(undefined);
              setActiveOpaquePrefillRef(undefined);
              requestAnimationFrame(() => document.getElementById('new-standing-task')?.focus());
            }}
            onSaved={(task) => {
              setCreating(false);
              setActivePrefillRef(undefined);
              setActiveOpaquePrefillRef(undefined);
              setNotice('常事已启用。');
              tasks.reload();
              openTask(task.id);
            }}
          />
        </div>
      ) : null}
      {tasks.error ? <ErrorNotice message={standingError(tasks.error)} /> : null}
      {tasks.loading ? (
        <p role="status" className={muted}>
          正在读取常事…
        </p>
      ) : null}
      {tasks.value?.length === 0 ? (
        <div className="along-panel-switch flex flex-col items-center justify-center rounded-[22px] border border-dashed border-border/85 bg-muted/20 px-6 py-10 text-center">
          <div
            className="grid size-14 place-items-center rounded-full bg-(--along-selection)/45"
            aria-hidden="true"
          >
            <div className="grid size-10 place-items-center rounded-full bg-surface text-brand-ink shadow-2xs">
              <CalendarClock className="size-5" strokeWidth={1.8} />
            </div>
          </div>
          <p className="mt-3 text-xs font-medium text-foreground">暂无常事</p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            可以新建固定节律任务，或从 Bot 回复直接预填草稿。
          </p>
        </div>
      ) : null}
      {tasks.value?.length ? (
        <ul className="along-stagger space-y-2.5">
          {tasks.value.map((item) => (
            <li
              key={item.id}
              className={`along-card-interactive min-w-0 space-y-1.5 rounded-[20px] border px-4 py-3.5 shadow-2xs ${
                item.id === taskId
                  ? 'border-brand/45 bg-(--along-selection)/55'
                  : 'border-separator/90 bg-surface'
              }`}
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
        <div key={selected.id} className="along-panel-switch">
          <StandingTaskDetail
            key={selected.id}
            task={selected}
            runId={runId}
            reminderStatus={reminderStatus}
            reloadTasks={tasks.reload}
            selectRun={(id) => openTask(selected.id, id)}
          />
        </div>
      ) : null}
      {taskId && tasks.value && !tasks.loading && !tasks.error && !selected ? (
        <ErrorNotice message="找不到这条常事。" />
      ) : null}
    </section>
  );
}
