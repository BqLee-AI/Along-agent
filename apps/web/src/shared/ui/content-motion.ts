'use client';

import { useSyncExternalStore } from 'react';
import type { Transition, Variants } from 'motion/react';

const arrive = [0.16, 1, 0.3, 1] as const;
const depart = [0.32, 0, 0.67, 0] as const;
export const instant = { duration: 0 } satisfies Transition;
export const pillSpring = {
  type: 'spring',
  stiffness: 460,
  damping: 34,
  mass: 0.72,
} as const satisfies Transition;
const rest = { opacity: 1, y: 0 };
const enter = { duration: 0.28, ease: arrive } satisfies Transition;
const exit = { duration: 0.14, ease: depart } satisfies Transition;
export const contentStart = { opacity: 0, y: 12 };
export const contentEnter = { ...rest, transition: enter };
export const contentExit = { opacity: 0, y: -6, transition: exit };

// Persistent panels keep their React and scroll state; only visibility changes.
export function panelVariants(reduced: boolean, workspace = false): Variants {
  const offset = workspace ? 14 : contentStart.y;
  return {
    shown: {
      ...rest,
      display: workspace ? 'flex' : 'block',
      transition: reduced ? instant : workspace ? { ...enter, duration: 0.34 } : enter,
    },
    hidden: {
      y: offset,
      opacity: 0,
      transition: reduced ? instant : workspace ? { ...exit, duration: 0.23 } : exit,
      transitionEnd: { display: 'none' },
    },
  };
}

const reducedMotionQuery = '(prefers-reduced-motion: reduce)';

function subscribe(onChange: () => void) {
  const preference = window.matchMedia(reducedMotionQuery);
  preference.addEventListener('change', onChange);
  return () => preference.removeEventListener('change', onChange);
}

export function useReducedContentMotion() {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(reducedMotionQuery).matches,
    () => true,
  );
}
