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
import { AnimatePresence, motion } from 'motion/react';
import { PersonalBotListProvider } from '@/features/conversations/viewmodel/personal-bot-list-context';
import PersonalBotPane from '@/features/conversations/view/personal-bot-pane';
import { isSettingsPath } from '@/features/capabilities/model/capabilities';
import { ModelCatalogProvider } from '@/features/model-settings/viewmodel/model-catalog-context';
import { SettingsPanel } from '@/features/capabilities/view/settings-panel';
import { ErrorNotice } from '@/shared/ui/page';
import {
  drawerVariants,
  instant,
  pillSpring,
  softSpring,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { FrozenRoute } from '@/shared/ui/frozen-route';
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
const animateWorkspace = drawerVariants(false);
const instantWorkspace = drawerVariants(true);

const workspaceItemClass =
  'along-control type-label-sm relative flex min-h-16 w-full flex-col items-center justify-center gap-1 rounded-full text-secondary-foreground/85 hover:bg-surface/65 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:font-semibold aria-[current=page]:text-foreground lg:min-h-8 lg:w-auto lg:flex-row lg:gap-1.5 lg:px-3 lg:py-1.5';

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
      : /^\/(?:activity|external-action-approvals)(?:\/|$)/.test(pathname)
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
                className={`along-workspace-drawer w-full min-h-0 min-w-0 flex-col overflow-hidden motion-reduce:transform-none! motion-reduce:opacity-100! lg:my-2.5 lg:me-2.5 lg:w-[min(36rem,48vw)] lg:shrink-0 lg:rounded-[28px] ${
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
                <header className="flex min-h-16 shrink-0 items-center justify-end px-5 lg:min-h-[4.25rem]">
                  <div className="along-floating-surface flex rounded-full lg:hidden">
                    <ThemeToggle />
                    {settingsLink}
                  </div>
                </header>
                <div
                  className="@container/workspace min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-2 pb-12 outline-none sm:px-7 [&_h1[tabindex='-1']]:outline-none"
                  data-testid="workspace-body"
                  tabIndex={-1}
                >
                  {settingsOpen ? null : (
                    <FrozenRoute scope="workspace" routeKey={pathname}>
                      {children}
                    </FrozenRoute>
                  )}
                </div>
              </motion.section>
            </LumenAppShell.Main>
            <nav
              aria-label="工作区工具"
              className={`z-20 grid auto-cols-fr grid-flow-col shrink-0 border-separator/50 bg-surface/90 backdrop-blur-xl max-lg:rounded-t-2xl max-lg:border-t max-lg:px-1 max-lg:pb-[env(safe-area-inset-bottom)] ${
                location.workspaceOpen
                  ? 'lg:fixed lg:top-5.5 lg:right-[1.875rem] lg:flex lg:w-[calc(min(36rem,48vw)-2.5rem)] lg:flex-row lg:items-center lg:justify-between lg:gap-2 lg:border-0 lg:bg-transparent lg:p-0 lg:backdrop-blur-none'
                  : 'lg:my-auto lg:me-3 lg:flex lg:w-14 lg:flex-col lg:items-center lg:gap-1 lg:rounded-[28px] lg:border lg:border-(--along-light-rim) lg:bg-(--along-floating-fill) lg:px-1.5 lg:py-2.5 lg:shadow-[inset_0_1px_0_var(--along-light-rim),0_12px_32px_-16px_rgba(24,48,35,0.2)] lg:backdrop-blur-xl'
              }`}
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
              <div
                className={
                  location.workspaceOpen
                    ? 'contents lg:flex lg:shrink-0 lg:items-center lg:gap-0.5 lg:rounded-full lg:border lg:border-(--along-light-rim) lg:bg-(--along-floating-fill) lg:p-1 lg:shadow-[inset_0_1px_0_var(--along-light-rim),0_6px_20px_-10px_rgba(24,48,35,0.16)] lg:backdrop-blur-xl'
                    : 'contents'
                }
              >
                {workspaceItems.map((item) => {
                  const Icon = icons[item.icon];
                  const current = location.workspaceOpen && active === item.href;
                  return (
                    <HintTooltip
                      key={item.href}
                      title={item.label}
                      description={workspaceHints[item.icon]}
                      side={location.workspaceOpen ? 'bottom' : 'left'}
                    >
                      <WorkspaceLink
                        href={item.href === '/' ? '/?surface=workspace' : item.href}
                        scroll={false}
                        aria-controls="assistant-workspace"
                        aria-current={current ? 'page' : undefined}
                        data-workspace-return={active === item.href ? '' : undefined}
                        className={`along-mobile-nav-item ${
                          location.workspaceOpen
                            ? workspaceItemClass
                            : 'along-control type-label-sm relative flex min-h-16 w-full flex-col items-center justify-center gap-0.5 rounded-2xl text-secondary-foreground/85 hover:bg-surface/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:font-semibold aria-[current=page]:text-brand-ink lg:min-h-11 lg:w-11'
                        }`}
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
                            className="pointer-events-none absolute inset-0 hidden rounded-full bg-surface shadow-[inset_0_1px_0_var(--along-light-rim),0_2px_10px_-4px_rgba(24,48,35,0.2)] dark:bg-surface/95 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_4px_14px_-6px_rgba(0,0,0,0.7)] lg:block"
                          />
                        ) : null}
                        <Icon
                          className={`relative z-10 size-5 transition-transform duration-150 ${
                            location.workspaceOpen ? 'lg:hidden' : 'lg:size-[17px]'
                          }`}
                          aria-hidden="true"
                        />
                        <span
                          className={`relative z-10 whitespace-nowrap ${
                            location.workspaceOpen ? 'lg:text-[13px]' : 'lg:text-[10px]'
                          }`}
                        >
                          {item.label}
                        </span>
                      </WorkspaceLink>
                    </HintTooltip>
                  );
                })}
              </div>
              <div
                className={
                  location.workspaceOpen
                    ? 'contents lg:flex lg:shrink-0 lg:items-center lg:gap-2'
                    : 'contents'
                }
              >
                <div
                  className={
                    location.workspaceOpen
                      ? 'contents lg:flex lg:items-center lg:gap-0.5 lg:rounded-full lg:border lg:border-(--along-light-rim) lg:bg-(--along-floating-fill) lg:p-1 lg:shadow-[inset_0_1px_0_var(--along-light-rim),0_6px_20px_-10px_rgba(24,48,35,0.16)] lg:backdrop-blur-xl'
                      : 'contents lg:mt-1 lg:flex lg:flex-col lg:items-center lg:gap-1 lg:border-t lg:border-separator/45 lg:pt-2'
                  }
                >
                  {ownerId && (
                    <FollowupNoticesControl
                      key={ownerId}
                      className={
                        location.workspaceOpen
                          ? `${headerIconClass} max-lg:min-h-16 max-lg:w-full max-lg:rounded-none`
                          : 'along-control type-label-sm relative flex min-h-16 w-full flex-col items-center justify-center gap-0.5 rounded-2xl text-secondary-foreground/85 hover:bg-surface/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring lg:size-9 lg:min-h-9 lg:w-9 lg:rounded-full'
                      }
                    />
                  )}
                  <div className="hidden lg:contents">
                    <ThemeToggle />
                    {settingsLink}
                  </div>
                </div>
                <AnimatePresence initial={false}>
                  {location.workspaceOpen ? (
                    <motion.div
                      key="workspace-close-btn"
                      initial={reduced ? false : { opacity: 0, scale: 0.84 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={reduced ? undefined : { opacity: 0, scale: 0.84 }}
                      transition={reduced ? instant : softSpring}
                      className="hidden shrink-0 lg:block"
                    >
                      <HintTooltip
                        title="收起工作区"
                        description="折叠右侧面板，回到专注对话视图。"
                        side="bottom"
                      >
                        <button
                          type="button"
                          aria-label="收起工作区"
                          className="along-glass-circle inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-secondary-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                          onClick={switchSurface}
                        >
                          <X className="size-4" aria-hidden="true" />
                        </button>
                      </HintTooltip>
                    </motion.div>
                  ) : null}
                </AnimatePresence>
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
