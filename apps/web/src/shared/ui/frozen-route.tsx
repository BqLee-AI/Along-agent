'use client';

import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { LayoutRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import {
  contentEnter,
  contentExit,
  contentStart,
  instant,
  useReducedContentMotion,
} from './content-motion';

type RouteProps = {
  scope: 'workspace' | 'settings';
  routeKey: string;
  children: ReactNode;
};

// DOM inert does not reach a portal. Drop the outgoing subtree if it owns an open overlay.
function hasOpenPortal(layer: HTMLElement) {
  if (layer.closest('[data-nested-dialog-open]')) return true;
  for (const trigger of layer.querySelectorAll('[aria-expanded="true"][aria-controls]')) {
    const popup = layer.ownerDocument.getElementById(trigger.getAttribute('aria-controls')!);
    if (popup && !layer.contains(popup)) return true;
  }
  return false;
}

function RouteLayer({ scope, routeKey, children }: RouteProps) {
  const present = useIsPresent();
  const activeRoute: unknown = usePresenceData();
  const reduced = useReducedContentMotion();
  const router = useContext(LayoutRouterContext);
  const lastRouter = useRef(router);
  const layer = useRef<HTMLDivElement>(null);
  const [discarded, setDiscarded] = useState(false);
  // Next's retained slot otherwise reads the incoming route while its exit is still playing.
  useLayoutEffect(() => {
    if (present) lastRouter.current = router;
  }, [present, router]);
  if (
    !present &&
    !discarded &&
    (activeRoute === routeKey || (layer.current && hasOpenPortal(layer.current)))
  ) {
    setDiscarded(true);
  }
  const workspace = scope === 'workspace';
  return (
    <motion.div
      ref={layer}
      data-workspace-module={workspace ? '' : undefined}
      data-settings-module={workspace ? undefined : ''}
      inert={!present}
      className={`${workspace ? 'mx-auto w-full max-w-[41rem]' : ''} ${
        present
          ? 'relative z-[1] motion-reduce:transform-none! motion-reduce:opacity-100!'
          : `pointer-events-none absolute overflow-hidden motion-reduce:hidden ${workspace ? 'inset-x-0 top-0' : 'inset-0'}`
      }`}
      initial={reduced ? false : contentStart}
      animate={reduced ? { ...contentEnter, transition: instant } : contentEnter}
      exit={reduced ? undefined : contentExit}
    >
      <LayoutRouterContext.Provider value={present ? router : lastRouter.current}>
        {!discarded && children}
      </LayoutRouterContext.Provider>
    </motion.div>
  );
}

export function FrozenRoute(props: RouteProps) {
  const { routeKey, scope } = props;
  // A → B → A must create a fresh A, not revive the still-exiting first visit.
  const [visit, setVisit] = useState({ routeKey, revision: 0 });
  if (visit.routeKey !== routeKey) setVisit({ routeKey, revision: visit.revision + 1 });
  return (
    <div className="relative">
      <AnimatePresence initial={scope === 'settings'} custom={routeKey}>
        <RouteLayer key={visit.revision} {...props} />
      </AnimatePresence>
    </div>
  );
}

export function focusRouteHeading(body: HTMLElement, selector: string) {
  const heading = body.querySelector<HTMLElement>(selector);
  (heading ?? body).focus({ preventScroll: true });
  if (heading) return;

  // A streamed route may start with a loading shell. Never steal focus back from a user or dialog.
  const observer = new MutationObserver(() => {
    const loaded = body.querySelector<HTMLElement>(selector);
    if (!loaded) return;
    observer.disconnect();
    if (body.ownerDocument.activeElement === body) loaded.focus({ preventScroll: true });
  });
  observer.observe(body, { childList: true, subtree: true });
  return () => observer.disconnect();
}
