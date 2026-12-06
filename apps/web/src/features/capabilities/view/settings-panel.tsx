'use client';

import { useContext, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { LayoutRouterContext } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { X } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import {
  contentEnter,
  contentExit,
  contentStart,
  instant,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { SettingsCategoryPicker, SettingsNav } from './settings-nav';

const moduleHeading = '[data-settings-module]:not([inert]) h1[tabindex="-1"]';

function SettingsModule({
  children,
  reduced,
  sectionKey,
}: {
  children: ReactNode;
  reduced: boolean;
  sectionKey: string;
}) {
  const present = useIsPresent();
  const activeSection: unknown = usePresenceData();
  const router = useContext(LayoutRouterContext);
  const lastRouter = useRef(router);
  const layer = useRef<HTMLDivElement>(null);
  const [discarded, setDiscarded] = useState(false);
  useLayoutEffect(() => {
    if (present) lastRouter.current = router;
  }, [present, router]);
  // Next's route slot reads live context even when AnimatePresence retains its old React element.
  // Keep the outgoing slot on its old route; don't render two copies of a revisited section.
  // Portaled overlays don't inherit DOM inert. Unmount those branches on navigation.
  const outgoing = present || discarded ? null : layer.current;
  const hasOpenPortal =
    outgoing?.closest('[data-nested-dialog-open]') ||
    (outgoing &&
      Array.from(outgoing.querySelectorAll('[aria-expanded="true"][aria-controls]')).some(
        (trigger) => {
          const popup = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
          return popup && !outgoing.contains(popup);
        },
      ));
  if (outgoing && (activeSection === sectionKey || hasOpenPortal)) setDiscarded(true);
  return (
    <motion.div
      data-settings-module
      inert={!present}
      ref={layer}
      className={
        present
          ? 'relative z-[1] motion-reduce:transform-none! motion-reduce:opacity-100!'
          : 'pointer-events-none absolute inset-0 overflow-hidden motion-reduce:hidden'
      }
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

export function SettingsPanel({
  pathname,
  onClose,
  children,
}: {
  pathname: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const popup = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const search = useSearchParams();
  const section = pathname === '/account' ? search.get('section') : null;
  const app = pathname === '/connectors' ? search.get('app') : null;
  const sectionKey = `${pathname}:${section ?? app ?? ''}`;
  const [module, setModule] = useState({ sectionKey, revision: 0 });
  if (module.sectionKey !== sectionKey) {
    setModule({ sectionKey, revision: module.revision + 1 });
  }
  const reduced = useReducedContentMotion();
  const previousSection = useRef(sectionKey);

  useLayoutEffect(() => {
    const content = body.current;
    if (previousSection.current === sectionKey || !content) return;
    previousSection.current = sectionKey;
    content.scrollTop = 0;
    const heading = content.querySelector<HTMLElement>(moduleHeading);
    (heading ?? content).focus({ preventScroll: true });
    if (heading) return;

    // A streamed route may first render a loading state without its page heading.
    const observer = new MutationObserver(() => {
      const loadedHeading = content.querySelector<HTMLElement>(moduleHeading);
      if (!loadedHeading) return;
      observer.disconnect();
      if (document.activeElement === content) loadedHeading.focus({ preventScroll: true });
    });
    observer.observe(content, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [sectionKey]);

  return (
    <Dialog open={open} onOpenChange={setOpen} onOpenChangeComplete={(next) => !next && onClose()}>
      <Dialog.Content
        material="panel"
        data-testid="settings-panel"
        ref={popup}
        initialFocus={() => popup.current}
        showCloseButton={false}
        className="h-[calc(100dvh-2rem)] max-w-5xl! flex-col gap-0 overflow-hidden! rounded-2xl border border-border p-0 outline-none focus-visible:outline-none lg:h-[min(80dvh,680px)]"
      >
        <header className="flex shrink-0 items-center gap-2 border-b border-separator bg-(--along-sidebar) px-3 py-2 sm:px-5">
          <Dialog.Title className="shrink-0 text-base font-semibold lg:mr-auto">设置</Dialog.Title>
          <SettingsCategoryPicker pathname={pathname} />
          <Dialog.Close
            aria-label="关闭设置"
            render={
              <Button color="default" variant="clear" size="icon" className="size-11 shrink-0" />
            }
          >
            <X className="size-5" aria-hidden="true" />
          </Dialog.Close>
        </header>
        <div className="flex min-h-0 flex-1">
          <aside className="hidden w-52 shrink-0 overflow-y-auto border-r border-separator bg-(--along-sidebar) p-3 lg:block">
            <SettingsNav pathname={pathname} />
          </aside>
          <div
            ref={body}
            className="@container/workspace min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-5 pb-10 focus:outline-none sm:px-8 sm:pt-6"
            data-testid="workspace-body"
            tabIndex={-1}
          >
            <div className="relative">
              <AnimatePresence custom={sectionKey}>
                <SettingsModule key={module.revision} reduced={reduced} sectionKey={sectionKey}>
                  {children}
                </SettingsModule>
              </AnimatePresence>
            </div>
          </div>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
