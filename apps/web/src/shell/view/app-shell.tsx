'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Bell, Brain, CalendarDays, MessageSquareText, Settings, UserRound, X } from 'lucide-react';
import { AppShell as LumenAppShell } from '@lorelum/lumen-ui/pro/app-shell';
import { PersonalBotListProvider } from '@/features/conversations/viewmodel/personal-bot-list-context';
import PersonalBotPane from '@/features/conversations/view/personal-bot-pane';
import { isSettingsPath } from '@/features/capabilities/model/capabilities';
import { ModelCatalogProvider } from '@/features/model-settings/viewmodel/model-catalog-context';
import { SettingsPanel } from '@/features/capabilities/view/settings-panel';
import { ErrorNotice } from '@/shared/ui/page';
import { headerIconClass } from '@/shared/ui/header-icon';
import { ThemeToggle } from '@/shared/ui/theme-toggle';
import { workspaceItems } from '../model/navigation';
import { useWorkspaceShell } from '../viewmodel/use-workspace-shell';
import WorkspaceLink from './workspace-link';
import { WorkspaceNavigationContext } from '../viewmodel/workspace-navigation-context';
import { FollowupNoticesControl } from './followup-notices';

const icons = { today: CalendarDays, reminders: Bell, memory: Brain, profile: UserRound };
const workspaceItemClass =
  'along-control relative flex min-h-14 w-full flex-col items-center justify-center gap-1 rounded-control text-xs text-secondary-foreground hover:bg-(--along-selection) focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-(--along-selection) aria-[current=page]:font-semibold aria-[current=page]:text-brand-ink aria-[current=page]:after:absolute aria-[current=page]:after:inset-e-0 aria-[current=page]:after:h-5 aria-[current=page]:after:w-0.5 aria-[current=page]:after:rounded-full aria-[current=page]:after:bg-current';

export function AppShell({
  children,
  ownerId,
  displayName,
  userAvatar,
}: {
  children: ReactNode;
  ownerId: string | null;
  displayName: string | null;
  userAvatar: string | null;
}) {
  const { pathname, location: rawLocation, selection, href, switchSurface } = useWorkspaceShell();
  const router = useRouter();
  const [settingsPending, setSettingsPending] = useState(false);
  const settingsRoute = isSettingsPath(pathname);
  const settingsOpen = settingsRoute || settingsPending;
  useEffect(() => {
    if (settingsRoute) setSettingsPending(false);
  }, [settingsRoute]);
  const location = settingsOpen ? { ...rawLocation, workspaceOpen: false } : rawLocation;
  if (location.authPage)
    return (
      <main
        id="main-content"
        tabIndex={-1}
        className={`flex min-h-dvh min-w-0 items-center justify-center px-4 py-10 sm:px-6 ${pathname === '/login' ? 'along-workspace-surface' : ''}`}
      >
        {children}
      </main>
    );
  const active =
    pathname === '/' || /^\/(approvals|activity|document-approvals|news)(\/|$)/.test(pathname)
      ? '/'
      : /^\/tasks(?:\/|$)/.test(pathname)
        ? '/tasks'
        : /^\/memories(?:\/|$)/.test(pathname)
          ? '/memories'
          : /^\/(profile|journal)(\/|$)/.test(pathname)
            ? '/profile'
            : null;
  const settingsLink = (
    <WorkspaceLink
      href="/account"
      onClick={() => setSettingsPending(true)}
      aria-label="设置"
      title="设置"
      className={headerIconClass}
    >
      <Settings className="size-4" aria-hidden="true" />
    </WorkspaceLink>
  );
  const shell = (
    <WorkspaceNavigationContext value={href}>
      <ModelCatalogProvider>
        <LumenAppShell
          className="along-workbench flex h-dvh w-full min-w-0 flex-col overflow-hidden"
          data-testid="workspace-shell"
        >
          {ownerId && <FollowupNoticesControl key={ownerId} />}
          <LumenAppShell.Main
            id="main-content"
            tabIndex={-1}
            scroll="panels"
            className="relative flex min-h-0 w-full min-w-0 flex-1 flex-row overflow-hidden"
          >
            <div
              className={`${location.workspaceOpen ? 'hidden lg:flex' : 'flex w-full'} along-chat-surface min-h-0 min-w-0 flex-col lg:flex-1`}
              data-testid="persistent-chat-pane"
            >
              {!location.invalid ? (
                <div className="relative flex min-h-0 w-full min-w-0 flex-1 lg:overflow-hidden">
                  <PersonalBotPane
                    {...selection}
                    userAvatar={userAvatar}
                    sidebar={!location.workspaceOpen}
                    headerActions={
                      <div className="contents lg:hidden">
                        <ThemeToggle />
                        {settingsLink}
                      </div>
                    }
                  />
                </div>
              ) : null}
              {location.invalid ? (
                <section className="mx-auto w-full max-w-xl space-y-5 p-6">
                  <h1 className="text-2xl leading-8 font-semibold">Bot 或会话地址无法读取</h1>
                  <ErrorNotice message="Bot、会话或运行地址无效，未读取或执行该地址中的操作。" />
                  <Link
                    className="inline-flex min-h-11 items-center text-brand-ink underline"
                    href="/conversations"
                  >
                    返回 Bot 列表
                  </Link>
                </section>
              ) : null}
            </div>
            <section
              id="assistant-workspace"
              aria-label="助理工作区"
              className={`${location.workspaceOpen ? 'flex w-full' : 'hidden'} along-workspace-entry min-h-0 min-w-0 flex-col overflow-hidden bg-background lg:shrink-0 lg:border-s lg:border-separator`}
              data-testid="assistant-workspace"
              inert={!location.workspaceOpen}
            >
              <header className="flex min-h-14 shrink-0 items-center justify-end px-4 lg:justify-between lg:border-b lg:border-separator">
                <span className="hidden text-xs font-semibold text-secondary-foreground lg:inline">
                  工作区
                </span>
                <div className="along-floating-surface flex rounded-full lg:hidden">
                  <ThemeToggle />
                  {settingsLink}
                </div>
                <button
                  type="button"
                  aria-label="收起工作区"
                  className={`${headerIconClass} max-lg:hidden`}
                  title="收起工作区"
                  onClick={switchSurface}
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </header>
              <div
                className="@container/workspace min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-5 pb-12 outline-none sm:px-6 [&_h1[tabindex='-1']]:outline-none"
                data-testid="workspace-body"
                tabIndex={-1}
              >
                {settingsOpen ? null : (
                  <div
                    key={pathname}
                    className={`${location.workspaceOpen ? 'along-module-entry' : ''} mx-auto w-full max-w-[41rem]`}
                  >
                    {children}
                  </div>
                )}
              </div>
            </section>
            <nav
              aria-label="工作区工具"
              className="hidden w-16 shrink-0 flex-col gap-1 border-s border-separator bg-surface px-1.5 py-3 lg:flex"
            >
              {workspaceItems.map((item) => {
                const Icon = icons[item.icon];
                const current = location.workspaceOpen && active === item.href;
                return (
                  <WorkspaceLink
                    key={item.href}
                    href={item.href === '/' ? '/?surface=workspace' : item.href}
                    scroll={false}
                    aria-controls="assistant-workspace"
                    aria-current={current ? 'page' : undefined}
                    data-workspace-return={active === item.href ? '' : undefined}
                    className={workspaceItemClass}
                    onNavigate={(event) => {
                      if (!current) return;
                      event.preventDefault();
                      switchSurface();
                    }}
                  >
                    <Icon className="size-[18px]" aria-hidden="true" />
                    {item.label}
                  </WorkspaceLink>
                );
              })}
              <div className="mt-auto mb-8 flex flex-col items-center gap-1">
                <ThemeToggle />
                {settingsLink}
              </div>
            </nav>
          </LumenAppShell.Main>
          <nav
            aria-label="移动端主要导航"
            className="along-floating-surface z-10 grid shrink-0 grid-cols-5 rounded-t-2xl px-1 pb-[env(safe-area-inset-bottom)] lg:hidden"
          >
            <button
              type="button"
              id="mobile-chat-toggle"
              aria-current={!location.workspaceOpen ? 'page' : undefined}
              className="along-mobile-nav-item along-control flex min-h-16 flex-col items-center justify-center gap-1 text-xs text-secondary-foreground focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:font-semibold aria-[current=page]:text-brand-ink"
              onClick={switchSurface}
            >
              <MessageSquareText className="size-5" aria-hidden="true" />
              聊天
            </button>
            {workspaceItems.map((item) => {
              const Icon = icons[item.icon];
              return (
                <WorkspaceLink
                  key={item.href}
                  href={item.href === '/' ? '/?surface=workspace' : item.href}
                  scroll={false}
                  aria-current={location.workspaceOpen && active === item.href ? 'page' : undefined}
                  className="along-mobile-nav-item along-control flex min-h-16 flex-col items-center justify-center gap-1 text-xs text-secondary-foreground focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:font-semibold aria-[current=page]:text-brand-ink"
                >
                  <Icon className="size-5" aria-hidden="true" />
                  {item.label}
                </WorkspaceLink>
              );
            })}
          </nav>
          {settingsOpen ? (
            <SettingsPanel
              pathname={pathname}
              onClose={() => {
                setSettingsPending(false);
                router.push(href('/?surface=chat'));
              }}
            >
              {settingsRoute ? children : null}
            </SettingsPanel>
          ) : null}
          <span className="sr-only" aria-live="polite">
            {displayName ? '账户信息已加载' : '账户状态以账户页为准'}
          </span>
        </LumenAppShell>
      </ModelCatalogProvider>
    </WorkspaceNavigationContext>
  );
  return <PersonalBotListProvider>{shell}</PersonalBotListProvider>;
}
