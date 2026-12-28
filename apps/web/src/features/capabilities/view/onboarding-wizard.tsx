'use client';

import type { ReactNode } from 'react';
import { Check } from 'lucide-react';
import { motion, useIsPresent, usePresenceData } from 'motion/react';
import { instant } from '@/shared/ui/content-motion';

export const STEP_ARRIVE_EASE = [0.22, 0.75, 0.25, 1] as const;
export const STEP_DEPART_EASE = [0.32, 0, 0.67, 0] as const;

export const WIZARD_INPUT_CLASS =
  'h-11 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

export const WIZARD_BRAND_CTA_CLASS =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

export interface WizardStepItem<Id extends string | number = string> {
  readonly id: Id;
  readonly num: number;
  readonly label: string;
}

export function StepStage({ reduced, children }: { reduced: boolean; children: ReactNode }) {
  const present = useIsPresent();
  const customDirection = usePresenceData();
  const direction = typeof customDirection === 'number' ? customDirection : 1;
  const enterX = direction >= 0 ? 24 : -24;
  const exitX = direction >= 0 ? -18 : 18;

  return (
    <motion.div
      inert={!present}
      aria-hidden={!present || undefined}
      className={
        present ? 'relative z-[1] min-w-0' : 'pointer-events-none absolute inset-x-0 top-0 min-w-0'
      }
      initial={reduced ? false : { opacity: 0, x: enterX }}
      animate={{
        opacity: 1,
        x: 0,
        transition: reduced ? instant : { duration: 0.22, ease: STEP_ARRIVE_EASE },
      }}
      exit={
        reduced
          ? undefined
          : {
              opacity: 0,
              x: exitX,
              transition: { duration: 0.14, ease: STEP_DEPART_EASE },
            }
      }
    >
      {children}
    </motion.div>
  );
}

export function StepBar<Id extends string | number>({
  steps,
  activeIndex,
  ariaLabel,
  reduced = false,
  className,
}: {
  steps: ReadonlyArray<WizardStepItem<Id>>;
  activeIndex: number;
  ariaLabel: string;
  reduced?: boolean;
  className?: string;
}) {
  const gridCols = steps.length === 2 ? 'grid-cols-2 gap-2.5' : 'grid-cols-3 gap-2 pr-7';
  return (
    <ol
      aria-label={ariaLabel}
      className={`grid border-b border-separator pb-3.5 ${gridCols} ${className ?? ''}`.trim()}
    >
      {steps.map((item, idx) => {
        const done = idx < activeIndex;
        const active = idx === activeIndex;
        const filled = done || active;
        return (
          <li key={String(item.id)} className="space-y-1.5">
            <div className="h-1 overflow-hidden rounded-full bg-separator">
              <motion.div
                className="h-full w-full origin-left rounded-full bg-(--brand)"
                initial={false}
                animate={{ scaleX: filled ? 1 : 0 }}
                transition={reduced ? instant : { duration: 0.26, ease: STEP_ARRIVE_EASE }}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <motion.span
                key={done ? 'done' : 'pending'}
                initial={done && !reduced ? { scale: 0.82 } : false}
                animate={{ scale: 1 }}
                transition={reduced ? instant : { duration: 0.2, ease: STEP_ARRIVE_EASE }}
                className={`grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-semibold transition-colors ${
                  done
                    ? 'bg-(--brand) text-(--primary-foreground)'
                    : active
                      ? 'bg-(--along-selection) text-brand-ink'
                      : 'bg-muted text-muted-foreground'
                }`}
              >
                {done ? (
                  <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                ) : (
                  item.num
                )}
              </motion.span>
              <span
                className={`truncate text-xs transition-colors ${
                  active ? 'font-semibold text-foreground' : 'text-muted-foreground'
                }`}
              >
                {item.label}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
