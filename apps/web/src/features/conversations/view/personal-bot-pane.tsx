'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Bot, MessageSquareText, PanelLeft, Pencil, Plus, RefreshCw } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import type { ConversationLocation } from '@/shell/model/navigation';
import { Brand } from '@/shared/ui/brand';
import {
  instant,
  pillSpring,
  softSpring,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { BotAvatar, SectionIcon } from '@/shared/ui/workspace-icons';
import { HintTooltip } from '@/shared/ui/hint-tooltip';
import { ErrorNotice } from '@/shared/ui/page';
import { AccountModelGuideBanner } from '@/features/model-settings/view/model-setup-guide';
import {
  botHref,
  createBotConversation,
  readBotOpening,
  readBotSelection,
  type ConversationKind,
  type PersonalBot,
  type SavedPersonalBot,
} from '../model/personal-bot';
import type { TaskIntent } from '../model/task';
import { usePersonalBotList } from '../viewmodel/personal-bot-list-context';
import {
  useConversationHistory,
  type ConversationHistoryResource,
} from '../viewmodel/use-conversation-history';
import { ConversationHistory } from './conversation-history';
import { ConversationFollowups } from './conversation-followups';
import ConversationPane from './conversation-pane';
import { ConversationSidebar } from './conversation-sidebar';
import { PersonalBotSettings } from './personal-bot-settings';

const actionClass =
  'along-control inline-flex min-h-8 min-w-8 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2.5 text-[13px] text-secondary-foreground hover:bg-muted/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 max-lg:min-h-11 max-lg:min-w-11';

type Selection =
  | { key: string; bot: PersonalBot; conversationKind: ConversationKind | null; error: null }
  | { key: string; bot: null; conversationKind: null; error: string | null };

export default function PersonalBotPane({
  botId,
  conversationId,
  runId,
  initialIntent,
  newsEditionId,
  userAvatar,
  headerActions,
  sidebar,
}: ConversationLocation & {
  userAvatar?: string | null;
  headerActions?: ReactNode;
  sidebar: boolean;
}) {
  const router = useRouter();
  const reduced = useReducedContentMotion();
  const bots = usePersonalBotList();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [retry, setRetry] = useState(0);
  const selectionKey = conversationId ? `conversation:${conversationId}` : `bot:${botId ?? ''}`;
  const [lastKey, setLastKey] = useState(selectionKey);
  const [lastVerifiedBot, setLastVerifiedBot] = useState<PersonalBot | null>(null);
  const [openingCheckedBotId, setOpeningCheckedBotId] = useState<string | null>(null);
  const current = selection?.key === selectionKey ? selection : null;
  const resolvedBot = current?.bot ?? null;
  const wrongParent = Boolean(resolvedBot && botId && resolvedBot.id !== botId);
  const listedByUrl = botId ? (bots.state.items.find((item) => item.id === botId) ?? null) : null;
  // A refresh after editing in the Bot list can provide a newer config for the verified parent.
  const listedBot = resolvedBot && bots.state.items.find((item) => item.id === resolvedBot.id);
  const bot = wrongParent
    ? null
    : listedBot && resolvedBot && listedBot.revision > resolvedBot.revision
      ? listedBot
      : resolvedBot;
  const error = wrongParent ? '此会话不属于所选的 Bot。' : current?.error;
  const loading = Boolean(botId || conversationId) && !current;
  // While validating a Bot or opening/switching a conversation under a known Bot, keep
  // its already-known identity visible in the sidebar and header so switching Bots never
  // blinks the active indicator off or tears down the shell ("hazard-light" flicker).
  const previewBot =
    bot ??
    (loading && !wrongParent && botId
      ? lastVerifiedBot?.id === botId
        ? lastVerifiedBot
        : listedByUrl
      : null);
  const activeBotId = wrongParent ? null : (bot?.id ?? (loading && !error ? botId : null));
  const [editor, setEditor] = useState<'create' | string | null>(null);
  const [editorSection, setEditorSection] = useState<'identity' | 'capabilities'>('identity');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const creatingBot = editor === 'create';
  // Keep history mounted for the active Bot while validating a conversation or switching to a known Bot.
  const historyBotId = bot?.id ?? previewBot?.id ?? null;
  const history = useConversationHistory(historyBotId ?? '');
  const [newIntent, setNewIntent] = useState<{ id: string; intent: TaskIntent | null } | null>(
    null,
  );
  if (lastKey !== selectionKey) {
    setLastKey(selectionKey);
    setSelection(null);
    setEditor(null);
  }

  useEffect(() => {
    if ((!botId && !conversationId) || resolvedBot) return;
    const request = new AbortController();
    void readBotSelection(botId, conversationId, request.signal).then(
      (result) => {
        if (request.signal.aborted) return;
        setLastVerifiedBot(result?.bot ?? null);
        setSelection({
          key: selectionKey,
          ...(result ?? { bot: null, conversationKind: null }),
          error: null,
        });
      },
      (failure: unknown) => {
        if (!request.signal.aborted)
          setSelection({
            key: selectionKey,
            bot: null,
            conversationKind: null,
            error: failure instanceof Error ? failure.message : 'Bot 读取失败。',
          });
      },
    );
    return () => request.abort();
  }, [botId, conversationId, resolvedBot, retry, selectionKey]);

  const shouldCheckOpening = Boolean(
    resolvedBot &&
    !resolvedBot.read_only &&
    !wrongParent &&
    !conversationId &&
    (!initialIntent || initialIntent === 'chat') &&
    !newsEditionId,
  );

  useEffect(() => {
    if (!shouldCheckOpening || !resolvedBot) return;
    const targetBotId = resolvedBot.id;
    const request = new AbortController();
    void readBotOpening(targetBotId, request.signal).then(
      (opening) => {
        if (request.signal.aborted) return;
        if (opening?.conversation_id) {
          router.replace(botHref(targetBotId, opening.conversation_id), { scroll: false });
        } else {
          setOpeningCheckedBotId(targetBotId);
        }
      },
      () => {
        /* The verified Bot's regular conversation list remains available. */
        if (!request.signal.aborted) setOpeningCheckedBotId(targetBotId);
      },
    );
    return () => request.abort();
  }, [resolvedBot, router, shouldCheckOpening]);

  const awaitingOpening = Boolean(
    shouldCheckOpening && resolvedBot && openingCheckedBotId !== resolvedBot.id,
  );

  function saved(result: SavedPersonalBot) {
    setEditor(null);
    void bots.read(true);
    if (result.opening_conversation_id) {
      router.push(botHref(result.id, result.opening_conversation_id), { scroll: false });
    } else if (bot?.id === result.id) {
      setSelection({
        key: selectionKey,
        bot: result,
        conversationKind: current?.conversationKind ?? null,
        error: null,
      });
    } else {
      router.push(botHref(result.id, null, initialIntent), { scroll: false });
    }
  }

  const sidebarExpanded = sidebar && !sidebarCollapsed;
  const sidebarLabel = sidebarExpanded ? 'sr-only lg:not-sr-only' : 'sr-only';
  const desktopWidth = 'lg:w-68';
  const sidebarActionLabel = sidebarExpanded ? '收起侧栏' : '展开侧栏';

  return (
    <>
      <aside
        id="bot-conversation-sidebar"
        aria-label="我的 Bot"
        data-collapsed={sidebarCollapsed}
        className={`along-chat-sidebar relative flex w-14 shrink-0 flex-col ${sidebarExpanded ? desktopWidth : ''}`}
      >
        {/* Top brand + sidebar collapse header */}
        <div
          className={`flex h-14 shrink-0 items-center ${sidebarExpanded ? 'justify-between px-3' : 'justify-center px-1.5'}`}
        >
          <Link
            href="/conversations"
            aria-label="Along 欢迎页"
            className={`flex min-w-0 items-center gap-2 rounded-lg py-1 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${sidebar && !sidebarExpanded ? 'lg:hidden' : 'px-1'}`}
          >
            <Bot
              className={
                sidebarExpanded ? 'size-5 text-brand-ink lg:hidden' : 'size-5 text-brand-ink'
              }
              aria-hidden="true"
            />
            {sidebarExpanded ? (
              <span className="hidden lg:block">
                <Brand height={21} />
              </span>
            ) : null}
          </Link>
          {sidebar ? (
            <HintTooltip
              title={sidebarActionLabel}
              description={
                sidebarExpanded
                  ? '折叠左侧 Bot 与会话记录，留出更大阅读空间。'
                  : '展开左侧 Bot 列表与最近会话记录。'
              }
              side="right"
            >
              <button
                type="button"
                className="along-sidebar-toggle hidden size-9 shrink-0 cursor-pointer place-items-center rounded-xl text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring lg:grid"
                aria-controls="bot-conversation-sidebar"
                aria-expanded={sidebarExpanded}
                aria-label={sidebarActionLabel}
                onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
              >
                <span className="grid size-8 place-items-center rounded-lg">
                  <PanelLeft className="size-[17px]" strokeWidth={1.6} aria-hidden="true" />
                </span>
              </button>
            </HintTooltip>
          ) : null}
        </div>

        {/* Compact Bot Roster */}
        <nav
          aria-label="Bot 列表"
          className={`along-thin-scroll max-h-[34dvh] min-h-0 overflow-y-auto overscroll-contain pb-3 ${sidebarExpanded ? 'px-2 lg:px-3' : 'px-0'}`}
        >
          <div
            className={`mb-1.5 flex items-center ${sidebarExpanded ? 'justify-between px-1.5' : 'justify-center'}`}
          >
            <h2
              className={`${sidebarLabel} text-[11px] font-semibold tracking-wider text-muted-foreground/85`}
            >
              我的 Bot
            </h2>
            <HintTooltip
              title="创建新 Bot"
              description="定制拥有独立角色人设、默认模型和权限范围的专属助理。"
              side="right"
            >
              <button
                type="button"
                aria-label="创建 Bot"
                aria-expanded={creatingBot}
                onClick={() => setEditor('create')}
                className={`along-control inline-flex cursor-pointer items-center justify-center gap-1 rounded-full text-xs font-medium text-secondary-foreground hover:bg-surface hover:text-foreground hover:shadow-xs focus-visible:outline-2 focus-visible:outline-ring ${
                  sidebarExpanded
                    ? 'h-7 bg-surface/75 px-2.5 shadow-[inset_0_1px_0_var(--along-light-rim),0_1px_3px_rgba(24,48,35,0.06)]'
                    : 'size-8 bg-surface/75 shadow-[inset_0_1px_0_var(--along-light-rim),0_1px_3px_rgba(24,48,35,0.06)]'
                }`}
              >
                <Plus className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                <span className={sidebarLabel}>新建</span>
              </button>
            </HintTooltip>
          </div>
          <ul className={sidebarExpanded ? 'space-y-1' : 'space-y-1.5'}>
            {bots.state.items.map((item) => {
              const active = item.id === activeBotId;
              const subtitle = (item.config.introduction || item.config.role || '').trim();
              if (!sidebarExpanded) {
                return (
                  <li key={item.id} className="relative flex justify-center">
                    {active ? (
                      <motion.span
                        layoutId="along-active-bot-rail-indicator"
                        transition={reduced ? instant : pillSpring}
                        aria-hidden="true"
                        className="pointer-events-none absolute top-1/2 left-0 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-brand shadow-[0_0_8px_color-mix(in_oklab,var(--brand)_55%,transparent)]"
                      />
                    ) : null}
                    <HintTooltip
                      title={item.config.name}
                      description={subtitle || (active ? '当前对话 Bot' : '点击切换到此 Bot')}
                      side="right"
                      sideOffset={10}
                    >
                      <Link
                        href={botHref(item.id, null, initialIntent)}
                        aria-current={active ? 'page' : undefined}
                        data-active={active ? 'true' : 'false'}
                        onClick={creatingBot && active ? () => setEditor(null) : undefined}
                        className="along-bot-tile group relative flex size-10 items-center justify-center rounded-xl border border-transparent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                      >
                        {active ? (
                          <motion.span
                            layoutId="along-active-bot-rail-pill"
                            transition={reduced ? instant : pillSpring}
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-0 rounded-xl border border-brand/25 bg-(--along-selection)/80 shadow-[inset_0_1px_0_var(--along-light-rim),0_4px_12px_-10px_var(--along-floating-shadow)] dark:border-white/10 dark:bg-surface/90"
                          />
                        ) : null}
                        <div className="along-bot-tile-avatar relative z-10 shrink-0 rounded-full">
                          <BotAvatar
                            id={item.id}
                            avatar={item.config.avatar}
                            className="size-7.5"
                          />
                        </div>
                        <span className="sr-only">{item.config.name}</span>
                      </Link>
                    </HintTooltip>
                  </li>
                );
              }
              return (
                <li key={item.id}>
                  <Link
                    href={botHref(item.id, null, initialIntent)}
                    title={item.config.name}
                    aria-current={active ? 'page' : undefined}
                    data-active={active ? 'true' : 'false'}
                    onClick={creatingBot && active ? () => setEditor(null) : undefined}
                    className={`along-bot-card group relative flex min-h-12 items-center gap-2.5 rounded-[14px] px-2.5 py-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
                      active ? 'text-foreground' : 'text-secondary-foreground hover:text-foreground'
                    }`}
                  >
                    {active ? (
                      <motion.span
                        layoutId="along-active-bot-pill"
                        transition={reduced ? instant : pillSpring}
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-[14px] bg-surface/95 shadow-[inset_0_1px_0_var(--along-light-rim),0_1px_2px_rgba(24,48,35,0.05),0_8px_20px_-14px_rgba(24,48,35,0.18)] dark:bg-surface/92 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_10px_24px_-16px_rgba(0,0,0,0.75)]"
                      />
                    ) : null}
                    <div
                      className={`along-bot-card-avatar relative z-10 shrink-0 rounded-full ${active ? 'ring-2 ring-brand/35 ring-offset-1 ring-offset-surface' : ''}`}
                    >
                      <BotAvatar id={item.id} avatar={item.config.avatar} className="size-8" />
                    </div>
                    <div className={`${sidebarLabel} relative z-10 min-w-0 flex-1`}>
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`truncate text-[13.5px] leading-5 ${active ? 'font-semibold text-foreground' : 'font-medium'}`}
                        >
                          {item.config.name}
                        </span>
                      </div>
                      {subtitle ? (
                        <p className="truncate text-[11px] leading-4 text-muted-foreground/85">
                          {subtitle}
                        </p>
                      ) : null}
                    </div>
                    {active ? (
                      <span
                        className="along-presence-dot relative z-10 hidden shrink-0 lg:inline-block"
                        aria-hidden="true"
                      />
                    ) : null}
                  </Link>
                </li>
              );
            })}
          </ul>
          {bots.state.reading && !bots.state.loaded ? (
            <p
              role="status"
              className={`${sidebarLabel} along-feedback px-2 py-2 text-xs text-muted-foreground`}
            >
              正在读取 Bot…
            </p>
          ) : null}
          {bots.state.error ? (
            <Button
              type="button"
              variant="glass"
              color="default"
              className="mt-2 w-full px-1"
              disabled={bots.state.reading}
              onClick={() => void bots.read(true)}
            >
              <RefreshCw className="size-4 shrink-0" aria-hidden="true" />
              <span className={sidebarLabel}>重试读取 Bot</span>
            </Button>
          ) : null}
        </nav>
        <AnimatePresence initial={false}>
          {sidebar && sidebarExpanded && historyBotId ? (
            <motion.div
              key="sidebar-history"
              initial={reduced ? false : { opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              exit={reduced ? undefined : { opacity: 0, x: -8 }}
              transition={reduced ? instant : softSpring}
              className="hidden min-h-0 flex-1 overflow-clip pt-1 lg:block"
            >
              <div className="along-soft-divider mx-3 mb-2.5" aria-hidden="true" />
              <ConversationSidebar history={history} activeId={conversationId} />
            </motion.div>
          ) : null}
        </AnimatePresence>
      </aside>
      {bot ? (
        <BotConversations
          key={bot.id}
          bot={bot}
          userAvatar={userAvatar}
          conversationId={conversationId}
          conversationKind={current?.conversationKind ?? null}
          awaitingOpening={awaitingOpening}
          runId={runId}
          initialIntent={newIntent?.id === conversationId ? newIntent.intent : initialIntent}
          newsEditionId={newsEditionId}
          headerActions={headerActions}
          history={history}
          onOpenSettings={(section = 'identity') => {
            setEditorSection(section);
            setEditor(bot.id);
          }}
          sidebar={sidebarExpanded}
          onCreated={(id) => {
            setNewIntent({ id, intent: initialIntent });
            router.push(botHref(bot.id, id), { scroll: false });
          }}
        />
      ) : (
        <>
          <section
            className="along-chat-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            aria-label="Bot 与对话"
          >
            <BotHeader
              actions={headerActions}
              bot={previewBot ?? undefined}
              onEditBot={
                previewBot && !previewBot.read_only
                  ? () => {
                      setEditorSection('identity');
                      setEditor(previewBot.id);
                    }
                  : undefined
              }
            />
            <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col justify-center gap-5 overflow-y-auto px-5 py-10">
              {loading ? (
                <p
                  role="status"
                  className={
                    previewBot ? 'sr-only' : 'along-feedback text-sm text-muted-foreground'
                  }
                >
                  正在读取 Bot…
                </p>
              ) : null}
              {error ? (
                <ErrorNotice message={error}>
                  {!wrongParent ? (
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      onClick={() => {
                        setSelection(null);
                        setRetry((value) => value + 1);
                      }}
                    >
                      重新读取
                    </Button>
                  ) : null}
                  <Link
                    href="/conversations"
                    className="inline-flex min-h-11 items-center px-2 text-brand-ink underline"
                  >
                    返回欢迎页
                  </Link>
                </ErrorNotice>
              ) : null}
              {!loading && !error ? (
                <div className="along-page-enter along-stagger mx-auto flex w-full max-w-md flex-col items-center gap-4 text-center">
                  <div className="along-hero-aura">
                    <div className="along-welcome-emblem grid size-16 place-items-center rounded-[20px]">
                      <SectionIcon
                        icon={MessageSquareText}
                        className="size-8 bg-transparent! text-brand-ink"
                      />
                    </div>
                  </div>
                  <div className="space-y-2">
                    <h1 className="type-headline-md sm:type-headline-lg tracking-[-0.025em]">
                      欢迎来到 Along
                    </h1>
                    <p className="mx-auto max-w-sm text-sm leading-6 text-muted-foreground sm:text-[15px]">
                      {bots.state.items.length
                        ? '选一位助理，随时开启新对话或接着上次聊。'
                        : bots.state.error
                          ? '暂时无法读取 Bot，请在侧栏重试。'
                          : bots.state.loaded
                            ? '创建你的第一个专属助理，设定角色、模型与工具，马上开始对话。'
                            : '正在读取你的 Bot…'}
                    </p>
                  </div>
                  {bots.state.loaded && !bots.state.error && bots.state.items.length === 0 ? (
                    <div className="pt-1">
                      <Button
                        type="button"
                        color="primary"
                        className="along-primary-action h-10! rounded-full px-5! shadow-[0_8px_22px_-10px_rgba(24,48,35,0.45)]"
                        onClick={() => setEditor('create')}
                      >
                        <Plus className="size-4" aria-hidden="true" />
                        创建第一个 Bot
                      </Button>
                    </div>
                  ) : bots.state.items.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                      {bots.state.items.slice(0, 4).map((item) => (
                        <Link
                          key={item.id}
                          href={botHref(item.id, null, initialIntent)}
                          className="along-prompt-chip inline-flex items-center gap-2 rounded-full py-1.5 pl-2 pr-3.5 text-xs font-medium text-foreground/90 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <BotAvatar id={item.id} avatar={item.config.avatar} className="size-6" />
                          <span className="max-w-36 truncate">{item.config.name}</span>
                        </Link>
                      ))}
                    </div>
                  ) : null}
                  <div className="w-full pt-2 text-left">
                    <AccountModelGuideBanner compact />
                  </div>
                </div>
              ) : null}
            </div>
          </section>
        </>
      )}
      {creatingBot ? (
        <PersonalBotSettings
          key="create-personal-bot"
          bot={null}
          inDialog
          onClose={() => setEditor(null)}
          onSaved={saved}
        />
      ) : null}
      {bot && !bot.read_only && editor === bot.id ? (
        <PersonalBotSettings
          key={`settings:${bot.id}:${editorSection}`}
          bot={bot}
          initialSection={editorSection}
          inDialog
          onClose={() => setEditor(null)}
          onSaved={saved}
        />
      ) : null}
    </>
  );
}

function BotHeader({
  children,
  actions,
  bot,
  onEditBot,
}: {
  children?: ReactNode;
  actions?: ReactNode;
  bot?: PersonalBot;
  onEditBot?: () => void;
}) {
  return (
    <header className="along-chat-header sticky top-0 z-10 flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2.5 sm:px-6">
      <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
        {bot ? (
          <div className="along-floating-surface inline-flex min-w-0 items-center gap-2 rounded-full py-1 pl-1.5 pr-2">
            <BotAvatar
              id={bot.id}
              avatar={bot.config.avatar}
              className="size-7 shrink-0 shadow-[0_2px_6px_-2px_rgba(24,48,35,0.18)]"
            />
            <h1
              className="min-w-0 truncate pr-1 text-[13.5px] font-semibold tracking-[-0.01em]"
              title={bot.config.name}
            >
              {bot.config.name}
            </h1>
            {!bot.read_only && onEditBot ? (
              <HintTooltip
                title="编辑 Bot"
                description="调整当前 Bot 的头像、角色说明、默认模型与授权范围。"
                side="bottom"
              >
                <button
                  type="button"
                  aria-label="编辑 Bot"
                  className="along-control inline-flex size-6.5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-muted/65 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  onClick={onEditBot}
                >
                  <Pencil className="size-3" aria-hidden="true" />
                </button>
              </HintTooltip>
            ) : null}
          </div>
        ) : null}
      </div>
      <nav
        className="along-floating-surface ml-auto flex max-w-full shrink-0 flex-wrap justify-end gap-0.5 rounded-full p-1 empty:hidden"
        aria-label="Bot 与会话操作"
      >
        {children}
        {actions}
      </nav>
    </header>
  );
}

function BotConversations({
  bot,
  userAvatar,
  conversationId,
  conversationKind,
  awaitingOpening,
  runId,
  initialIntent,
  newsEditionId,
  headerActions,
  history,
  onOpenSettings,
  sidebar,
  onCreated,
}: {
  bot: PersonalBot;
  userAvatar?: string | null;
  conversationId: string | null;
  conversationKind: ConversationKind | null;
  awaitingOpening: boolean;
  runId: string | null;
  initialIntent: TaskIntent | null;
  newsEditionId?: string;
  headerActions?: ReactNode;
  history: ConversationHistoryResource;
  onOpenSettings: (section?: 'identity' | 'capabilities') => void;
  sidebar: boolean;
  onCreated: (id: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  // Retain the key for an explicit retry; reads, reloads and re-login never replay POST.
  const key = useRef<string | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function create() {
    if (bot.read_only || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setCreating(true);
    setError(null);
    try {
      key.current ??= crypto.randomUUID();
      const id = await createBotConversation(bot.id, key.current, controller.signal);
      if (!controller.signal.aborted) {
        key.current = null;
        void history.read(true);
        onCreated(id);
      }
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : '创建对话失败。');
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setCreating(false);
      }
    }
  }

  function header(blockNewConversation: boolean) {
    return (
      <>
        <BotHeader actions={headerActions} bot={bot} onEditBot={() => onOpenSettings('identity')}>
          <div className={sidebar ? 'contents lg:hidden' : 'contents'}>
            <ConversationHistory history={history} />
          </div>
          {conversationId && !bot.read_only && (
            <ConversationFollowups
              key={conversationId}
              conversationId={conversationId}
              triggerClass={actionClass}
            />
          )}
          {conversationId && !bot.read_only ? (
            <HintTooltip
              title={blockNewConversation ? '当前会话处理中' : '开启新对话'}
              description={
                blockNewConversation
                  ? '请先等待或停止当前正在进行的回复。'
                  : '在当前 Bot 下新建一段空白对话。'
              }
              side="bottom"
            >
              <button
                type="button"
                className={actionClass}
                aria-label={creating ? '正在创建对话' : '新对话'}
                disabled={creating || blockNewConversation}
                onClick={() => void create()}
              >
                <Plus className="size-4" aria-hidden="true" />
                <span className="hidden sm:inline">{creating ? '正在创建…' : '新对话'}</span>
              </button>
            </HintTooltip>
          ) : null}
        </BotHeader>
        {error ? (
          <div className="px-3">
            <ErrorNotice message={`创建对话失败，可明确重试同一请求。${error}`} />
          </div>
        ) : null}
        <span role="status" className="sr-only">
          {creating ? '正在创建空对话…' : ''}
        </span>
      </>
    );
  }

  return (
    <>
      {conversationId && conversationKind ? (
        <ConversationPane
          key={conversationId}
          bot={bot}
          userAvatar={userAvatar}
          conversationId={conversationId}
          conversationKind={conversationKind}
          runId={runId}
          initialIntent={initialIntent}
          newsEditionId={newsEditionId}
          creatingConversation={creating}
          header={header}
          onEditBot={() => onOpenSettings('identity')}
          onEditBotPermissions={() => onOpenSettings('capabilities')}
          onMessageAdmitted={() => {
            // Check live refs at admission time (not send-start closure state) so loading
            // deeper history pages while a message is in flight is never discarded by a reset.
            if (!history.hasTitle(conversationId) && !history.isPaginated()) {
              void history.read(true);
            }
          }}
        />
      ) : (
        <section
          className="along-chat-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          aria-label="当前 Bot"
        >
          {header(false)}
          {awaitingOpening ? (
            <div className="min-h-0 flex-1" aria-busy="true" />
          ) : (
            <div className="along-panel-switch mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col items-center justify-center gap-5 overflow-y-auto px-5 py-10 text-center">
              <div className="along-hero-aura">
                <BotAvatar
                  id={bot.id}
                  avatar={bot.config.avatar}
                  className="size-16 shadow-[0_12px_28px_-12px_rgba(24,48,35,0.28)]"
                />
              </div>
              <div className="space-y-1.5">
                <h2 className="type-headline-md tracking-[-0.02em] [overflow-wrap:anywhere]">
                  {bot.config.name}
                </h2>
                {bot.config.introduction ? (
                  <p className="mx-auto max-w-md whitespace-pre-wrap text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]">
                    {bot.config.introduction}
                  </p>
                ) : null}
              </div>
              {bot.read_only ? (
                <p className="text-sm text-secondary-foreground">
                  请从会话历史中选择要查看的会话。
                </p>
              ) : (
                <div className="pt-1">
                  <Button
                    type="button"
                    color="primary"
                    className="along-primary-action h-10! rounded-full px-5! shadow-[0_8px_22px_-10px_rgba(24,48,35,0.45)]"
                    disabled={creating}
                    onClick={() => void create()}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    {creating ? '正在创建对话…' : '新对话'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </>
  );
}
