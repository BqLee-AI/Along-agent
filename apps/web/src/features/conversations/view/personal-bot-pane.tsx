'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Bot, MessageSquareText, PanelLeft, Pencil, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import type { ConversationLocation } from '@/shell/model/navigation';
import { Brand } from '@/shared/ui/brand';
import { BotAvatar, SectionIcon } from '@/shared/ui/workspace-icons';
import { ErrorNotice } from '@/shared/ui/page';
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
  'along-control inline-flex min-h-8 min-w-8 items-center justify-center gap-1.5 rounded-control px-2 text-[13px] text-secondary-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 max-lg:min-h-11 max-lg:min-w-11';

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
  const bots = usePersonalBotList();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [retry, setRetry] = useState(0);
  const selectionKey = conversationId ? `conversation:${conversationId}` : `bot:${botId ?? ''}`;
  const [lastKey, setLastKey] = useState(selectionKey);
  const [lastVerifiedBotId, setLastVerifiedBotId] = useState<string | null>(null);
  const current = selection?.key === selectionKey ? selection : null;
  const resolvedBot = current?.bot ?? null;
  const wrongParent = Boolean(resolvedBot && botId && resolvedBot.id !== botId);
  // A refresh after editing in the Bot list can provide a newer config for the verified parent.
  const listedBot = resolvedBot && bots.state.items.find((item) => item.id === resolvedBot.id);
  const bot = wrongParent
    ? null
    : listedBot && resolvedBot && listedBot.revision > resolvedBot.revision
      ? listedBot
      : resolvedBot;
  const error = wrongParent ? '此会话不属于所选的 Bot。' : current?.error;
  const loading = Boolean(botId || conversationId) && !current;
  const [editor, setEditor] = useState<'create' | string | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const creatingBot = editor === 'create';
  // Keep same-Bot history mounted while validating a different conversation's parent.
  const historyBotId = bot?.id ?? (loading && botId === lastVerifiedBotId ? botId : null);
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
        setLastVerifiedBotId(result?.bot.id ?? null);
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

  useEffect(() => {
    if (
      !resolvedBot ||
      resolvedBot.read_only ||
      wrongParent ||
      conversationId ||
      (initialIntent && initialIntent !== 'chat') ||
      newsEditionId
    )
      return;
    const request = new AbortController();
    void readBotOpening(resolvedBot.id, request.signal).then(
      (opening) => {
        if (!request.signal.aborted && opening?.conversation_id)
          router.replace(botHref(resolvedBot.id, opening.conversation_id), { scroll: false });
      },
      () => {
        /* The verified Bot's regular conversation list remains available. */
      },
    );
    return () => request.abort();
  }, [conversationId, initialIntent, newsEditionId, resolvedBot, router, wrongParent]);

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
  const desktopWidth = creatingBot ? 'lg:w-80' : 'lg:w-68';
  const sidebarActionLabel = sidebarExpanded ? '收起侧栏' : '展开侧栏';

  return (
    <>
      <aside
        id="bot-conversation-sidebar"
        aria-label="我的 Bot"
        data-collapsed={sidebarCollapsed}
        className={`along-chat-sidebar relative flex w-14 shrink-0 flex-col ${sidebarExpanded ? desktopWidth : ''}`}
      >
        <div className="flex h-14 shrink-0 items-center">
          {sidebar ? (
            <button
              type="button"
              className="along-sidebar-toggle mx-1.5 hidden size-11 shrink-0 cursor-pointer place-items-center rounded-control text-secondary-foreground hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring lg:grid"
              aria-controls="bot-conversation-sidebar"
              aria-expanded={sidebarExpanded}
              aria-label={sidebarActionLabel}
              title={sidebarActionLabel}
              onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
            >
              <span className="grid size-8 place-items-center rounded-lg">
                <PanelLeft className="size-[18px]" strokeWidth={1.5} aria-hidden="true" />
              </span>
            </button>
          ) : null}
          <Link
            href="/conversations"
            aria-label="Along 欢迎页"
            className={`flex h-full min-w-0 flex-1 items-center justify-center px-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${sidebar ? (sidebarExpanded ? 'lg:mr-14' : 'lg:hidden') : ''}`}
          >
            <Bot
              className={
                sidebarExpanded ? 'size-5 text-brand-ink lg:hidden' : 'size-5 text-brand-ink'
              }
              aria-hidden="true"
            />
            {sidebarExpanded ? (
              <span className="hidden lg:block">
                <Brand height={22} />
              </span>
            ) : null}
          </Link>
        </div>
        <div className={`shrink-0 px-1.5 pb-4 ${sidebarExpanded ? 'lg:px-3' : ''}`}>
          <Button
            type="button"
            variant="clear"
            color="default"
            className={`w-full justify-center overflow-hidden rounded-lg border border-separator bg-(--surface) px-1 ${sidebarExpanded ? 'lg:justify-start' : ''}`}
            title="创建 Bot"
            aria-expanded={creatingBot}
            aria-controls={creatingBot ? 'create-personal-bot' : undefined}
            onClick={() => setEditor('create')}
          >
            <Plus className="size-4 shrink-0" aria-hidden="true" />
            <span className={sidebarLabel}>创建 Bot</span>
          </Button>
        </div>
        <nav
          aria-label="Bot 列表"
          className={`max-h-[30dvh] min-h-0 overflow-y-auto overscroll-contain px-1.5 pb-4 ${sidebarExpanded ? 'lg:px-3' : ''}`}
        >
          <h2 className={`${sidebarLabel} px-2 pb-2 text-xs font-medium text-muted-foreground`}>
            我的 Bot
          </h2>
          <ul className="space-y-1">
            {bots.state.items.map((item) => {
              const active = item.id === bot?.id;
              return (
                <li key={item.id}>
                  <Link
                    href={botHref(item.id, null, initialIntent)}
                    title={item.config.name}
                    aria-current={active ? 'page' : undefined}
                    onClick={creatingBot && active ? () => setEditor(null) : undefined}
                    className={`along-control type-label-md flex min-h-11 items-center gap-2 rounded-lg px-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring lg:min-h-9 ${active ? 'bg-secondary font-semibold text-foreground' : 'text-secondary-foreground hover:bg-muted hover:text-foreground'}`}
                  >
                    <BotAvatar
                      id={item.id}
                      avatar={item.config.avatar}
                      className="size-7 lg:size-6"
                    />
                    <span className={`${sidebarLabel} min-w-0 truncate`}>{item.config.name}</span>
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
        {creatingBot ? (
          <div
            id="create-personal-bot"
            className={`absolute inset-y-0 left-full z-20 flex w-[min(20rem,calc(100vw-3.5rem))] flex-col border-r border-separator bg-background ${sidebarExpanded ? 'lg:static lg:z-auto lg:min-h-0 lg:w-full lg:flex-1 lg:border-r-0' : ''}`}
          >
            <PersonalBotSettings bot={null} onClose={() => setEditor(null)} onSaved={saved} />
          </div>
        ) : null}
        {sidebar && historyBotId && !creatingBot ? (
          <div
            inert={!sidebarExpanded}
            className="along-bot-history hidden min-h-0 flex-1 overflow-clip border-t border-separator pt-2"
          >
            <ConversationSidebar history={history} activeId={conversationId} />
          </div>
        ) : null}
      </aside>
      {bot ? (
        <BotConversations
          key={bot.id}
          bot={bot}
          userAvatar={userAvatar}
          conversationId={conversationId}
          conversationKind={current?.conversationKind ?? null}
          runId={runId}
          initialIntent={newIntent?.id === conversationId ? newIntent.intent : initialIntent}
          newsEditionId={newsEditionId}
          headerActions={headerActions}
          history={history}
          onOpenSettings={() => setEditor(bot.id)}
          sidebar={sidebarExpanded}
          onCreated={(id) => {
            setNewIntent({ id, intent: initialIntent });
            router.push(botHref(bot.id, id), { scroll: false });
          }}
        />
      ) : (
        <>
          <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Bot 与对话">
            <BotHeader actions={headerActions} />
            <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col justify-center gap-4 overflow-y-auto px-5 py-8">
              {loading ? (
                <p role="status" className="along-feedback text-sm text-muted-foreground">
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
                <div className="mx-auto w-full max-w-md space-y-3 text-center">
                  <SectionIcon icon={MessageSquareText} className="mx-auto size-12" />
                  <h1 className="type-headline-md sm:type-headline-lg">欢迎来到 Along</h1>
                  <p className="text-sm leading-6 text-secondary-foreground sm:text-base">
                    {bots.state.items.length
                      ? '选择一个 Bot，开始对话或继续之前的会话。'
                      : bots.state.error
                        ? '暂时无法读取 Bot，请在侧栏重试。'
                        : bots.state.loaded
                          ? '在侧栏创建你的第一个 Bot，即可开始对话。'
                          : '正在读取你的 Bot…'}
                  </p>
                </div>
              ) : null}
            </div>
          </section>
        </>
      )}
      {bot && !bot.read_only && editor === bot.id ? (
        <PersonalBotSettings
          key={`settings:${bot.id}`}
          bot={bot}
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
    <header className="flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-1 px-2 py-2 sm:px-4">
      <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
        {bot ? (
          <>
            <BotAvatar id={bot.id} avatar={bot.config.avatar} className="size-7" />
            <h1 className="min-w-0 truncate text-sm font-semibold" title={bot.config.name}>
              {bot.config.name}
            </h1>
            {!bot.read_only && onEditBot ? (
              <button
                type="button"
                className={`${actionClass} shrink-0`}
                title="编辑 Bot"
                onClick={onEditBot}
              >
                <Pencil className="size-3.5" aria-hidden="true" />
                编辑 Bot
              </button>
            ) : null}
          </>
        ) : null}
      </div>
      <nav
        className="along-floating-surface ml-auto flex max-w-full shrink-0 flex-wrap justify-end gap-0.5 rounded-full p-0.5 empty:hidden"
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
  runId: string | null;
  initialIntent: TaskIntent | null;
  newsEditionId?: string;
  headerActions?: ReactNode;
  history: ConversationHistoryResource;
  onOpenSettings: () => void;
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
        <BotHeader actions={headerActions} bot={bot} onEditBot={onOpenSettings}>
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
            <button
              type="button"
              className={actionClass}
              aria-label={creating ? '正在创建对话' : '新对话'}
              title={blockNewConversation ? '请先处理当前会话' : '新对话'}
              disabled={creating || blockNewConversation}
              onClick={() => void create()}
            >
              <Plus className="size-4" aria-hidden="true" />
              <span className="hidden sm:inline">{creating ? '正在创建…' : '新对话'}</span>
            </button>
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
        />
      ) : (
        <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="当前 Bot">
          {header(false)}
          <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col items-center justify-center gap-3 overflow-y-auto px-5 py-8 text-center">
            <BotAvatar id={bot.id} avatar={bot.config.avatar} className="size-12" />
            <h2 className="type-headline-md [overflow-wrap:anywhere]">{bot.config.name}</h2>
            {bot.config.introduction ? (
              <p className="whitespace-pre-wrap text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {bot.config.introduction}
              </p>
            ) : null}
            {bot.read_only ? (
              <p className="text-sm text-secondary-foreground">请从会话历史中选择要查看的会话。</p>
            ) : (
              <div>
                <Button
                  type="button"
                  color="primary"
                  disabled={creating}
                  onClick={() => void create()}
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {creating ? '正在创建对话…' : '新对话'}
                </Button>
              </div>
            )}
          </div>
        </section>
      )}
    </>
  );
}
