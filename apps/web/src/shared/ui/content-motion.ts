'use client';

import { useSyncExternalStore } from 'react';
import type { Transition, Variants } from 'motion/react';

const arrive = [0.16, 1, 0.3, 1] as const;
const depart = [0.32, 0.72, 0, 1] as const;
export const instant = { duration: 0 } satisfies Transition;

/** Crisp iOS-style pill glide for segmented controls, sidebar selection, and filter tabs. */
export const pillSpring = {
  type: 'spring',
  stiffness: 460,
  damping: 34,
  mass: 0.72,
} as const satisfies Transition;

/** Apple sheet / drawer spring: silky glide with zero wobble on open and close. */
export const sheetSpring = {
  type: 'spring',
  stiffness: 360,
  damping: 33,
  mass: 0.86,
} as const satisfies Transition;

/** Smooth tactile spring for composer dock transitions and live message arrival. */
export const dockSpring = {
  type: 'spring',
  stiffness: 420,
  damping: 34,
  mass: 0.78,
} as const satisfies Transition;

/** Soft spring for floating cards, setup guides, and inline status banners. */
export const softSpring = {
  type: 'spring',
  stiffness: 380,
  damping: 30,
  mass: 0.75,
} as const satisfies Transition;

const rest = { opacity: 1, y: 0, scale: 1 };
const enter = { duration: 0.28, ease: arrive } satisfies Transition;
const exit = { duration: 0.18, ease: depart } satisfies Transition;
export const contentStart = { opacity: 0, y: 10, scale: 0.992 };
export const contentEnter = { ...rest, transition: enter };
export const contentExit = { opacity: 0, y: -6, scale: 0.992, transition: exit };

/**
 * Right workspace sheet slide-in / slide-out variants.
 * Uses horizontal spring arrival and smooth horizontal exit while preserving scroll/React state.
 */
export function drawerVariants(reduced: boolean): Variants {
  return {
    shown: {
      opacity: 1,
      x: 0,
      scale: 1,
      display: 'flex',
      transition: reduced ? instant : sheetSpring,
    },
    hidden: {
      opacity: 0,
      x: 28,
      scale: 0.986,
      transition: reduced ? instant : { duration: 0.22, ease: depart },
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
