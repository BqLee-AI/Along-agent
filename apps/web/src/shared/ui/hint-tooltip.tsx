'use client';

import type { ReactElement } from 'react';
import { Tooltip } from '@lorelum/lumen-ui/components/tooltip';

interface HintTooltipProps {
  title: string;
  description?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  disabled?: boolean;
  children: ReactElement;
}

/** Styled hover/focus guidance tooltip using Base UI render composition (zero extra DOM wrappers). */
export function HintTooltip({
  title,
  description,
  side = 'top',
  align = 'center',
  sideOffset = 8,
  disabled = false,
  children,
}: HintTooltipProps) {
  if (disabled) return children;
  return (
    <Tooltip disabled={disabled}>
      <Tooltip.Trigger render={children} delay={220} closeDelay={0} />
      <Tooltip.Content
        side={side}
        align={align}
        sideOffset={sideOffset}
        className="max-w-[232px] px-3 py-2 text-left"
      >
        <p className="text-xs leading-4 font-semibold">{title}</p>
        {description ? (
          <p className="mt-1 text-[11px] leading-4.5 font-normal opacity-80">{description}</p>
        ) : null}
      </Tooltip.Content>
    </Tooltip>
  );
}
