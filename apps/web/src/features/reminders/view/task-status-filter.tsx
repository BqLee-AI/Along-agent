'use client';

import { useContext, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'motion/react';
import { Bell, Check, CheckCircle2, ChevronDown, Layers, SlidersHorizontal, X } from 'lucide-react';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { WorkspaceNavigationContext } from '@/shell/viewmodel/workspace-navigation-context';
import type { TaskFilter } from '../model/data';
import { taskStateLabel } from '../model/data';

const PRIMARY_TABS: ReadonlyArray<{
  value: TaskFilter;
  label: string;
  icon: typeof Layers;
}> = [
  { value: 'all', label: '全部', icon: Layers },
  { value: 'scheduled', label: taskStateLabel('scheduled'), icon: Bell },
  { value: 'fired', label: taskStateLabel('fired'), icon: CheckCircle2 },
];

const LIFECYCLE_GROUPS: ReadonlyArray<{
  title: string;
  items: ReadonlyArray<{
    value: TaskFilter;
    label: string;
    hint: string;
    dot: string;
  }>;
}> = [
  {
    title: '排期流程',
    items: [
      {
        value: 'saved',
        label: '已保存',
        hint: '刚创建，尚未进入调度队列',
        dot: 'bg-muted-foreground/55',
      },
      {
        value: 'pending_schedule',
        label: '排期中',
        hint: '正在等待系统确认排期',
        dot: 'bg-amber-500',
      },
      { value: 'scheduled', label: '已排期', hint: '已排入计划，等待到点提醒', dot: 'bg-brand' },
    ],
  },
  {
    title: '触发结果',
    items: [
      { value: 'fired', label: '已触发', hint: '已记录到点触发', dot: 'bg-brand' },
      { value: 'missed', label: '已错过', hint: '超过计划触发窗口', dot: 'bg-red-500' },
    ],
  },
  {
    title: '取消记录',
    items: [
      {
        value: 'cancel_pending',
        label: '取消中',
        hint: '已提交取消，等待确认',
        dot: 'bg-amber-500',
      },
      {
        value: 'cancelled',
        label: '已取消',
        hint: '已确认撤销，不再触发',
        dot: 'bg-muted-foreground/55',
      },
    ],
  },
];

const SECONDARY_META: Partial<Record<TaskFilter, { label: string; dot: string }>> = {
  saved: { label: taskStateLabel('saved'), dot: 'bg-muted-foreground/60' },
  pending_schedule: { label: taskStateLabel('pending_schedule'), dot: 'bg-amber-500' },
  missed: { label: taskStateLabel('missed'), dot: 'bg-red-500' },
  cancel_pending: { label: taskStateLabel('cancel_pending'), dot: 'bg-amber-500' },
  cancelled: { label: taskStateLabel('cancelled'), dot: 'bg-muted-foreground/60' },
};

export function TaskStatusFilter({ status }: { status: TaskFilter }) {
  const router = useRouter();
  const workspaceHref = useContext(WorkspaceNavigationContext);
  const reduced = useReducedContentMotion();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const secondary = SECONDARY_META[status] ?? null;

  function navigateStatus(next: TaskFilter) {
    setMenuOpen(false);
    if (next === status) return;
    const href = next === 'all' ? '/tasks' : `/tasks?${new URLSearchParams({ status: next })}`;
    router.push(workspaceHref?.(href) ?? href, { scroll: false });
  }

  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: PointerEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenuOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <div className="relative z-20 flex items-center justify-between gap-2">
      {/* Unified single-row primary segmented dock */}
      <div
        role="group"
        aria-label="提醒状态筛选"
        className="inline-flex min-w-0 items-center rounded-2xl border border-separator/85 bg-muted/45 p-1"
      >
        {PRIMARY_TABS.map(({ value, label, icon: Icon }) => {
          const active = status === value;
          return (
            <button
              key={value}
              type="button"
              aria-pressed={active}
              title={taskStateLabel(value)}
              onClick={() => navigateStatus(value)}
              className={`along-control relative inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {active && (
                <motion.span
                  layoutId="along-task-status-pill"
                  transition={reduced ? instant : pillSpring}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-xl border border-border/70 bg-surface shadow-2xs"
                />
              )}
              <Icon
                className={`relative z-10 size-3.5 shrink-0 ${active ? 'text-brand-ink' : 'opacity-70'}`}
                aria-hidden="true"
              />
              <span className="relative z-10 whitespace-nowrap">{label}</span>
            </button>
          );
        })}
      </div>

      {/* Precision Lifecycle Lens Popover for edge states */}
      <div ref={menuRef} className="relative shrink-0">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label="按生命周期细分状态筛选"
            onClick={() => setMenuOpen((v) => !v)}
            className={`along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-2xl border px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
              secondary
                ? 'border-brand/40 bg-(--along-selection)/75 text-brand-ink'
                : menuOpen
                  ? 'border-brand/40 bg-surface text-foreground shadow-2xs'
                  : 'border-separator/85 bg-surface text-secondary-foreground hover:border-brand/35 hover:text-foreground'
            }`}
          >
            {secondary ? (
              <>
                <span className={`size-2 rounded-full ${secondary.dot}`} aria-hidden="true" />
                <span>{secondary.label}</span>
              </>
            ) : (
              <>
                <SlidersHorizontal className="size-3.5 opacity-75" aria-hidden="true" />
                <span>更多状态</span>
              </>
            )}
            <ChevronDown
              className={`size-3.5 opacity-70 transition-transform duration-150 ${menuOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>

          {secondary ? (
            <button
              type="button"
              aria-label="重置状态筛选"
              title="回到全部"
              onClick={() => navigateStatus('all')}
              className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {menuOpen ? (
          <div
            role="menu"
            aria-label="提醒生命周期状态"
            className="along-pop-in absolute end-0 top-[calc(100%+8px)] z-30 w-64 origin-top-right overflow-hidden rounded-2xl border border-border/90 bg-surface p-2 shadow-xl"
          >
            <div className="space-y-2.5">
              {LIFECYCLE_GROUPS.map((group) => (
                <div key={group.title} className="space-y-0.5">
                  <p className="px-2.5 pt-1 text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
                    {group.title}
                  </p>
                  {group.items.map((item) => {
                    const active = status === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => navigateStatus(item.value)}
                        className={`along-control flex w-full cursor-pointer items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          active ? 'bg-(--along-selection)/80 text-foreground' : 'hover:bg-muted/75'
                        }`}
                      >
                        <span
                          className={`mt-1.5 size-2 shrink-0 rounded-full ${item.dot}`}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-medium text-foreground">
                            {item.label}
                          </span>
                          <span className="block text-[11px] leading-4 text-muted-foreground">
                            {item.hint}
                          </span>
                        </span>
                        {active ? (
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
