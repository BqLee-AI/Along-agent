'use client';

import type { ReactNode } from 'react';
import { motion } from 'motion/react';
import Link from '@/shell/view/workspace-link';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';

export type TaskSegmentItem = {
  id: 'reminders' | 'recurring' | 'standing';
  label: string;
  href: string;
};

export function TaskSegmentNav({
  segments,
  activeTab,
  trailing,
}: {
  segments: ReadonlyArray<TaskSegmentItem>;
  activeTab: TaskSegmentItem['id'];
  trailing?: ReactNode;
}) {
  const reduced = useReducedContentMotion();

  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-separator pb-3">
      <nav
        aria-label="任务类型"
        className="inline-flex items-center rounded-full border border-separator/85 bg-muted/50 p-0.5"
      >
        {segments.map(({ id, label, href }) => {
          const current = activeTab === id;
          return (
            <Link
              key={id}
              href={href}
              aria-current={current ? 'page' : undefined}
              className={`along-control relative inline-flex h-8 items-center rounded-full px-3.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-10 ${
                current ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {current && (
                <motion.span
                  layoutId="along-tasks-tab-pill"
                  transition={reduced ? instant : pillSpring}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-full bg-surface shadow-2xs"
                />
              )}
              <span className="relative z-10">{label}</span>
            </Link>
          );
        })}
      </nav>
      {trailing}
    </div>
  );
}
