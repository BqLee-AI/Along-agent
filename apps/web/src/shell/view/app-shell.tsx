'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Activity,
  Bell,
  Brain,
  CalendarDays,
  MessageSquareText,
  Settings,
  UserRound,
  X,
} from 'lucide-react';
import { AppShell as LumenAppShell } from '@lorelum/lumen-ui/pro/app-shell';
import { Tooltip } from '@lorelum/lumen-ui/components/tooltip';
import { motion } from 'motion/react';
import { PersonalBotListProvider } from '@/features/conversations/viewmodel/personal-bot-list-context';
import PersonalBotPane from '@/features/conversations/view/personal-bot-pane';
import { isSettingsPath } from '@/features/capabilities/model/capabilities';
import { ModelCatalogProvider } from '@/features/model-settings/viewmodel/model-catalog-context';
import { SettingsPanel } from '@/features/capabilities/view/settings-panel';
import { ErrorNotice } from '@/shared/ui/page';
import {
  instant,
  panelVariants,
  pillSpring,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { headerIconClass } from '@/shared/ui/header-icon';
import { HintTooltip } from '@/shared/ui/hint-tooltip';
import { ThemeToggle } from '@/shared/ui/theme-toggle';
import { workspaceItems } from '../model/navigation';
import { useWorkspaceShell } from '../viewmodel/use-workspace-shell';
import WorkspaceLink from './workspace-link';
import { WorkspaceNavigationContext } from '../viewmodel/workspace-navigation-context';
import { FollowupNoticesControl } from './followup-notices';

const icons = {
  today: CalendarDays,
  activity: Activity,
  reminders: Bell,
  memory: Brain,
  profile: UserRound,
};
const workspaceHints: Record<keyof typeof icons, string> = {
  today: '查看每日简报、近期关注重点与今日安排。',
  activity: '查看后台执行时间线、授权边界，或一键暂停后台服务。',
  reminders: '管理定时提醒、待确认项与提醒执行记录。',
  memory: '查看并管理从对话和飞书自动沉淀的长期认识。',
  profile: '查看个人资料、Bot 列表与当前工作区概况。',
};
const animateWorkspace = panelVariants(false, true);
const instantWorkspace = panelVariants(true, true);
const workspaceItemClass =
  'along-control type-label-sm relative flex min-h-16 w-full flex-col items-center justify-center gap-1 rounded-control text-secondary-foreground hover:bg-(--along-selection)/60 focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:font-semibold aria-[current=page]:text-brand-ink lg:min-h-14';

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
  const reduced = useReducedContentMotion();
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
        className={`flex min-h-dvh min-w-0 items-center justify-center px-4 py-8 sm:px-6 sm:py-10 ${pathname === '/login' ? 'along-workspace-surface along-login-stage' : ''}`}
      >
        {children}
      </main>
    );
  const active =
    pathname === '/' || /^\/(document-approvals|news)(\/|$)/.test(pathname)
      ? '/'
      : /^\/activity(?:\/|$)/.test(pathname)
        ? '/activity'
        : /^\/(tasks|approvals)(?:\/|$)/.test(pathname)
          ? '/tasks'
          : /^\/memories(?:\/|$)/.test(pathname)
            ? '/memories'
            : /^\/(profile|journal)(\/|$)/.test(pathname)
              ? '/profile'
              : null;
  const settingsLink = (
    <HintTooltip
      title="设置"
      description="配置账户、模型服务商、资料目录、技能与飞书等连接应用。"
      side="left"
    >
      <WorkspaceLink
        href="/account"
        onClick={() => setSettingsPending(true)}
        aria-label="设置"
        className={headerIconClass}
      >
        <Settings className="size-4" aria-hidden="true" />
      </WorkspaceLink>
    </HintTooltip>
  );
  const shell = (
    <Tooltip.Provider delay={220} timeout={300}>
      <WorkspaceNavigationContext value={href}>
        <ModelCatalogProvider>
          <LumenAppShell
            className="along-workbench flex h-dvh w-full min-w-0 flex-col overflow-hidden lg:flex-row"
            data-testid="workspace-shell"
          >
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
              <motion.section
                id="assistant-workspace"
                aria-label="助理工作区"
                className={`w-full min-h-0 min-w-0 flex-col overflow-hidden bg-background motion-reduce:transform-none! motion-reduce:opacity-100! lg:w-[min(27.5rem,42vw)] lg:shrink-0 lg:border-s lg:border-separator ${
                  location.workspaceOpen
                    ? 'flex!'
                    : 'pointer-events-none absolute inset-0 z-[1] motion-reduce:hidden! lg:start-auto'
                }`}
                data-testid="assistant-workspace"
                inert={!location.workspaceOpen}
                initial={false}
                animate={location.workspaceOpen ? 'shown' : 'hidden'}
                variants={reduced ? instantWorkspace : animateWorkspace}
              >
                <header className="flex min-h-14 shrink-0 items-center justify-end px-4 lg:justify-between lg:border-b lg:border-separator">
                  <span className="type-label-sm hidden text-secondary-foreground lg:inline">
                    工作区
                  </span>
                  <div className="along-floating-surface flex rounded-full lg:hidden">
                    <ThemeToggle />
                    {settingsLink}
                  </div>
                  <HintTooltip
                    title="收起工作区"
                    description="折叠右侧面板，回到专注对话视图。"
                    side="left"
                  >
                    <button
                      type="button"
                      aria-label="收起工作区"
                      className={`${headerIconClass} max-lg:hidden`}
                      onClick={switchSurface}
                    >
                      <X className="size-4" aria-hidden="true" />
                    </button>
                  </HintTooltip>
                </header>
                <div
                  className="@container/workspace min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-5 pb-12 outline-none sm:px-6 [&_h1[tabindex='-1']]:outline-none"
                  data-testid="workspace-body"
                  tabIndex={-1}
                >
                  {settingsOpen ? null : (
                    <div key={pathname} className="along-page-enter mx-auto w-full max-w-[41rem]">
                      {children}
                    </div>
                  )}
                </div>
              </motion.section>
            </LumenAppShell.Main>
            <nav
              aria-label="工作区工具"
              className="z-10 grid auto-cols-fr grid-flow-col shrink-0 border-separator bg-surface max-lg:rounded-t-2xl max-lg:border-t max-lg:px-1 max-lg:pb-[env(safe-area-inset-bottom)] lg:flex lg:w-16 lg:flex-col lg:gap-1 lg:border-s lg:px-1.5 lg:py-3"
            >
              <button
                type="button"
                id="mobile-chat-toggle"
                aria-current={!location.workspaceOpen ? 'page' : undefined}
                className={`along-mobile-nav-item ${workspaceItemClass} lg:hidden`}
                onClick={switchSurface}
              >
                <MessageSquareText className="size-5" aria-hidden="true" />
                聊天
              </button>
              {ownerId && <FollowupNoticesControl key={ownerId} className={workspaceItemClass} />}
              {workspaceItems.map((item) => {
                const Icon = icons[item.icon];
                const current = location.workspaceOpen && active === item.href;
                return (
                  <HintTooltip
                    key={item.href}
                    title={item.label}
                    description={workspaceHints[item.icon]}
                    side="left"
                  >
                    <WorkspaceLink
                      href={item.href === '/' ? '/?surface=workspace' : item.href}
                      scroll={false}
                      aria-controls="assistant-workspace"
                      aria-current={current ? 'page' : undefined}
                      data-workspace-return={active === item.href ? '' : undefined}
                      className={`along-mobile-nav-item ${workspaceItemClass}`}
                      onNavigate={(event) => {
                        if (!current || !window.matchMedia('(min-width: 1024px)').matches) return;
                        event.preventDefault();
                        switchSurface();
                      }}
                    >
                      {current ? (
                        <motion.span
                          layoutId="along-workspace-rail-pill"
                          transition={reduced ? instant : pillSpring}
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 hidden rounded-control bg-(--along-selection) lg:block"
                        >
                          <span className="absolute inset-e-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-brand" />
                        </motion.span>
                      ) : null}
                      <Icon
                        className="relative z-10 size-5 transition-transform duration-150 lg:size-[18px]"
                        aria-hidden="true"
                      />
                      <span className="relative z-10">{item.label}</span>
                    </WorkspaceLink>
                  </HintTooltip>
                );
              })}
              <div className="mt-auto mb-8 hidden flex-col items-center gap-1 lg:flex">
                <ThemeToggle />
                {settingsLink}
              </div>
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
    </Tooltip.Provider>
  );
  return <PersonalBotListProvider>{shell}</PersonalBotListProvider>;
}
