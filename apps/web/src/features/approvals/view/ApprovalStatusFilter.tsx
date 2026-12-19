'use client';

import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Layers,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { WorkspaceFilterForm } from '@/shell/view/workspace-filter-form';
import Link from '@/shell/view/workspace-link';
import { approvalStatusLabels } from '../model/approval';
import type { ApprovalFilter } from '../model/approval';

const PRIMARY_TABS: ReadonlyArray<{
  value: ApprovalFilter;
  label: string;
  icon: typeof Clock3;
}> = [
  { value: 'pending', label: '待确认', icon: Clock3 },
  { value: 'consumed', label: '已确认', icon: CheckCircle2 },
  { value: 'all', label: '全部', icon: Layers },
];

const SECONDARY_ITEMS: ReadonlyArray<{
  value: ApprovalFilter;
  label: string;
  hint: string;
  dot: string;
}> = [
  { value: 'rejected', label: '已拒绝', hint: '你已明确拒绝的提醒提议', dot: 'bg-red-500' },
  { value: 'expired', label: '已过期', hint: '超出有效确认窗口，自动失效', dot: 'bg-amber-500' },
  {
    value: 'superseded',
    label: '已被替代',
    hint: '已修订生成了更新版本的提议',
    dot: 'bg-muted-foreground/55',
  },
];

function statusHref(next: ApprovalFilter): string {
  return next === 'pending' ? '/approvals' : `/approvals?${new URLSearchParams({ status: next })}`;
}

export function ApprovalStatusFilter({ status }: { status: ApprovalFilter }) {
  const reduced = useReducedContentMotion();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeSecondary = SECONDARY_ITEMS.find((item) => item.value === status) ?? null;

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
    <WorkspaceFilterForm
      action="/approvals"
      className="relative z-20 flex items-center justify-between gap-2"
    >
      <input type="hidden" name="status" value={status} />

      {/* Single-row primary segmented dock */}
      <div
        id="approval-status"
        role="group"
        aria-label="提议状态筛选"
        className="inline-flex min-w-0 items-center rounded-2xl border border-separator/85 bg-muted/45 p-1"
      >
        {PRIMARY_TABS.map(({ value, label, icon: Icon }) => {
          const active = status === value;
          return (
            <Link
              key={value}
              href={statusHref(value)}
              scroll={false}
              aria-current={active ? 'page' : undefined}
              title={approvalStatusLabels[value]}
              onClick={() => setMenuOpen(false)}
              className={`along-control relative inline-flex h-7 items-center gap-1.5 rounded-xl px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {active ? (
                <motion.span
                  layoutId="along-approval-status-pill"
                  transition={reduced ? instant : pillSpring}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-xl border border-border/70 bg-surface shadow-2xs"
                />
              ) : null}
              <Icon
                className={`relative z-10 size-3.5 shrink-0 ${
                  active
                    ? value === 'pending'
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-brand-ink'
                    : 'opacity-70'
                }`}
                aria-hidden="true"
              />
              <span className="relative z-10 whitespace-nowrap">{label}</span>
            </Link>
          );
        })}
      </div>

      {/* Edge-state popover */}
      <div ref={menuRef} className="relative shrink-0">
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label="更多提议状态"
            onClick={() => setMenuOpen((v) => !v)}
            className={`along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-2xl border px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
              activeSecondary
                ? 'border-brand/40 bg-(--along-selection)/75 text-brand-ink'
                : menuOpen
                  ? 'border-brand/40 bg-surface text-foreground shadow-2xs'
                  : 'border-separator/85 bg-surface text-secondary-foreground hover:border-brand/35 hover:text-foreground'
            }`}
          >
            {activeSecondary ? (
              <>
                <span className={`size-2 rounded-full ${activeSecondary.dot}`} aria-hidden="true" />
                <span>{activeSecondary.label}</span>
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

          {activeSecondary ? (
            <Link
              href={statusHref('pending')}
              scroll={false}
              aria-label="重置为待确认"
              title="回到待确认"
              onClick={() => setMenuOpen(false)}
              className="along-control inline-flex size-8 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden="true" />
            </Link>
          ) : null}
        </div>

        {menuOpen ? (
          <div
            role="menu"
            aria-label="其他提议状态"
            className="along-pop-in absolute end-0 top-[calc(100%+8px)] z-30 w-60 origin-top-right overflow-hidden rounded-2xl border border-border/90 bg-surface p-2 shadow-xl"
          >
            <p className="px-2.5 pt-1 pb-1 text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
              已结束状态
            </p>
            <div className="space-y-0.5">
              {SECONDARY_ITEMS.map((item) => {
                const active = status === item.value;
                return (
                  <Link
                    key={item.value}
                    href={statusHref(item.value)}
                    scroll={false}
                    role="menuitemradio"
                    aria-checked={active}
                    onClick={() => setMenuOpen(false)}
                    className={`along-control flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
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
                  </Link>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>
    </WorkspaceFilterForm>
  );
}
