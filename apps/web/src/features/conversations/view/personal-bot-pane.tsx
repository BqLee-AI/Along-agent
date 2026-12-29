'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Bot, MessageSquareText, PanelLeft, Pencil, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import type { ConversationLocation } from '@/shell/model/navigation';
import { Brand } from '@/shared/ui/brand';
import { BotAvatar, SectionIcon } from '@/shared/ui/workspace-icons';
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
const primaryCtaClass =
  'along-primary-action h-10! rounded-full px-5! shadow-[0_8px_22px_-10px_rgba(24,48,35,0.45)]';

type Selection =
  | { key: string; bot: PersonalBot; conversationKind: ConversationKind | null; error: null }
  | { key: string; bot: null; conversationKind: null; error: string | null };
type EditorState =
  | null
  | { kind: 'create' }
  | { kind: 'edit'; id: string; section: 'identity' | 'capabilities' };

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
  const [lastVerifiedBot, setLastVerifiedBot] = useState<PersonalBot | null>(null);
  const [openingCheckedBotId, setOpeningCheckedBotId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [newIntent, setNewIntent] = useState<{ id: string; intent: TaskIntent | null } | null>(
    null,
  );

  if (lastKey !== selectionKey) {
    setLastKey(selectionKey);
    setSelection(null);
    setEditor(null);
  }

  const current = selection?.key === selectionKey ? selection : null;
  const resolvedBot = current?.bot ?? null;
  const wrongParent = Boolean(resolvedBot && botId && resolvedBot.id !== botId);
  const listedBot = resolvedBot && bots.state.items.find((i) => i.id === resolvedBot.id);
  const bot = wrongParent
    ? null
    : listedBot && resolvedBot && listedBot.revision > resolvedBot.revision
      ? listedBot
      : resolvedBot;
  const error = wrongParent ? '此会话不属于所选的 Bot。' : current?.error;
  const loading = Boolean(botId || conversationId) && !current;
  const previewBot =
    bot ??
    (loading && !wrongParent && botId
      ? lastVerifiedBot?.id === botId
        ? lastVerifiedBot
        : (bots.state.items.find((i) => i.id === botId) ?? null)
      : null);
  const activeBotId = wrongParent ? null : (bot?.id ?? (loading && !error ? botId : null));
  const historyBotId = bot?.id ?? previewBot?.id ?? null;
  const history = useConversationHistory(historyBotId ?? '');

  useEffect(() => {
    if ((!botId && !conversationId) || resolvedBot) return;
    const req = new AbortController();
    void readBotSelection(botId, conversationId, req.signal).then(
      (res) => {
        if (req.signal.aborted) return;
        setLastVerifiedBot(res?.bot ?? null);
        setSelection({
          key: selectionKey,
          ...(res ?? { bot: null, conversationKind: null }),
          error: null,
        });
      },
      (e: unknown) =>
        !req.signal.aborted &&
        setSelection({
          key: selectionKey,
          bot: null,
          conversationKind: null,
          error: e instanceof Error ? e.message : 'Bot 读取失败。',
        }),
    );
    return () => req.abort();
  }, [botId, conversationId, resolvedBot, retry, selectionKey]);

  const shouldCheckOpening = Boolean(
    resolvedBot &&
    !wrongParent &&
    !conversationId &&
    (!initialIntent || initialIntent === 'chat') &&
    !newsEditionId,
  );
  useEffect(() => {
    if (!shouldCheckOpening || !resolvedBot) return;
    const id = resolvedBot.id;
    const req = new AbortController();
    void readBotOpening(id, req.signal).then(
      (o) => {
        if (req.signal.aborted) return;
        if (o?.conversation_id) router.replace(botHref(id, o.conversation_id), { scroll: false });
        else setOpeningCheckedBotId(id);
      },
      () => !req.signal.aborted && setOpeningCheckedBotId(id),
    );
    return () => req.abort();
  }, [resolvedBot, router, shouldCheckOpening]);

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
  const sidebarActionLabel = sidebarExpanded ? '收起侧栏' : '展开侧栏';
  const creatingBot = editor?.kind === 'create';
  const editingBot = editor?.kind === 'edit' && bot?.id === editor.id ? bot : null;

  return (
    <>
      <aside
        id="bot-conversation-sidebar"
        aria-label="我的 Bot"
        data-collapsed={sidebarCollapsed}
        className={`along-chat-sidebar relative flex w-14 shrink-0 flex-col ${sidebarExpanded ? 'lg:w-68' : ''}`}
      >
        <div
          className={`flex h-14 shrink-0 items-center ${sidebarExpanded ? 'justify-between px-3' : 'justify-center px-1.5'}`}
        >
          <Link
            href="/conversations"
            aria-label="Along 欢迎页"
            className={`flex min-w-0 items-center gap-2 rounded-lg py-1 focus-visible:outline-2 focus-visible:outline-ring ${sidebar && !sidebarExpanded ? 'lg:hidden' : 'px-1'}`}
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
            <button
              type="button"
              title={sidebarActionLabel}
              className="along-sidebar-toggle hidden size-9 shrink-0 cursor-pointer place-items-center rounded-xl text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring lg:grid"
              aria-controls="bot-conversation-sidebar"
              aria-expanded={sidebarExpanded}
              aria-label={sidebarActionLabel}
              onClick={() => setSidebarCollapsed((c) => !c)}
            >
              <PanelLeft className="size-[17px]" strokeWidth={1.6} aria-hidden="true" />
            </button>
          ) : null}
        </div>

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
            <button
              type="button"
              title="创建新 Bot"
              aria-label="创建 Bot"
              aria-expanded={creatingBot}
              onClick={() => setEditor({ kind: 'create' })}
              className={`along-control inline-flex cursor-pointer items-center justify-center gap-1 rounded-full bg-surface/75 text-xs font-medium text-secondary-foreground shadow-2xs hover:bg-surface hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${sidebarExpanded ? 'h-7 px-2.5' : 'size-8'}`}
            >
              <Plus className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
              <span className={sidebarLabel}>新建</span>
            </button>
          </div>
          <ul className={sidebarExpanded ? 'space-y-1' : 'space-y-1.5'}>
            {bots.state.items.map((item) => {
              const active = item.id === activeBotId;
              const subtitle = (item.config.introduction || item.config.role || '').trim();
              return (
                <li
                  key={item.id}
                  className={!sidebarExpanded ? 'relative flex justify-center' : undefined}
                >
                  {!sidebarExpanded && active ? (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 left-0 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-brand"
                    />
                  ) : null}
                  <Link
                    href={botHref(item.id, null, initialIntent)}
                    title={item.config.name}
                    aria-current={active ? 'page' : undefined}
                    data-active={active ? 'true' : 'false'}
                    onClick={creatingBot && active ? () => setEditor(null) : undefined}
                    className={
                      sidebarExpanded
                        ? `along-bot-card group flex min-h-12 items-center gap-2.5 rounded-[14px] px-2.5 py-2 focus-visible:outline-2 focus-visible:outline-ring ${
                            active
                              ? 'bg-surface/95 text-foreground shadow-xs'
                              : 'text-secondary-foreground hover:text-foreground'
                          }`
                        : `along-bot-tile group flex size-10 items-center justify-center rounded-xl border focus-visible:outline-2 focus-visible:outline-ring ${
                            active
                              ? 'border-brand/25 bg-(--along-selection)/80'
                              : 'border-transparent'
                          }`
                    }
                  >
                    <BotAvatar
                      id={item.id}
                      avatar={item.config.avatar}
                      className={sidebarExpanded ? 'size-8 shrink-0' : 'size-7.5 shrink-0'}
                    />
                    {sidebarExpanded ? (
                      <>
                        <div className={`${sidebarLabel} min-w-0 flex-1`}>
                          <span
                            className={`block truncate text-[13.5px] leading-5 ${active ? 'font-semibold' : 'font-medium'}`}
                          >
                            {item.config.name}
                          </span>
                          {subtitle ? (
                            <p className="truncate text-[11px] leading-4 text-muted-foreground/85">
                              {subtitle}
                            </p>
                          ) : null}
                        </div>
                        {active ? (
                          <span
                            className="along-presence-dot hidden shrink-0 lg:inline-block"
                            aria-hidden="true"
                          />
                        ) : null}
                      </>
                    ) : (
                      <span className="sr-only">{item.config.name}</span>
                    )}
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

        {sidebar && sidebarExpanded && historyBotId ? (
          <div className="hidden min-h-0 flex-1 overflow-clip pt-1 lg:block">
            <div className="along-soft-divider mx-3 mb-2.5" aria-hidden="true" />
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
          awaitingOpening={Boolean(
            shouldCheckOpening && resolvedBot && openingCheckedBotId !== resolvedBot.id,
          )}
          runId={runId}
          initialIntent={newIntent?.id === conversationId ? newIntent.intent : initialIntent}
          newsEditionId={newsEditionId}
          headerActions={headerActions}
          history={history}
          onOpenSettings={(section = 'identity') =>
            setEditor({ kind: 'edit', id: bot.id, section })
          }
          sidebar={sidebarExpanded}
          onCreated={(id) => {
            setNewIntent({ id, intent: initialIntent });
            router.push(botHref(bot.id, id), { scroll: false });
          }}
        />
      ) : (
        <section
          className="along-chat-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          aria-label="Bot 与对话"
        >
          <BotHeader
            actions={headerActions}
            bot={previewBot ?? undefined}
            onEditBot={
              previewBot
                ? () => setEditor({ kind: 'edit', id: previewBot.id, section: 'identity' })
                : undefined
            }
          />
          <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col justify-center gap-5 overflow-y-auto px-5 py-10">
            {loading ? (
              <p
                role="status"
                className={previewBot ? 'sr-only' : 'along-feedback text-sm text-muted-foreground'}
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
                      setRetry((v) => v + 1);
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
                <div className="along-welcome-emblem grid size-16 place-items-center rounded-[20px]">
                  <SectionIcon
                    icon={MessageSquareText}
                    className="size-8 bg-transparent! text-brand-ink"
                  />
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
                  <Button
                    type="button"
                    color="primary"
                    className={primaryCtaClass}
                    onClick={() => setEditor({ kind: 'create' })}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    创建第一个 Bot
                  </Button>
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
      )}

      {creatingBot || editingBot ? (
        <PersonalBotSettings
          key={
            creatingBot
              ? 'create-personal-bot'
              : `settings:${editingBot!.id}:${editor!.kind === 'edit' ? editor!.section : 'identity'}`
          }
          bot={editingBot}
          initialSection={editor?.kind === 'edit' ? editor.section : undefined}
          inDialog
          onClose={() => setEditor(null)}
          onSaved={saved}
        />
      ) : null}
    </>
  );
}

const BotHeader = ({
  children,
  actions,
  bot,
  onEditBot,
}: {
  children?: ReactNode;
  actions?: ReactNode;
  bot?: PersonalBot;
  onEditBot?: () => void;
}) => (
  <header className="along-chat-header sticky top-0 z-10 flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2.5 sm:px-6">
    <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
      {bot ? (
        <div className="along-floating-surface inline-flex min-w-0 items-center gap-2 rounded-full py-1 pl-1.5 pr-2">
          <BotAvatar id={bot.id} avatar={bot.config.avatar} className="size-7 shrink-0" />
          <h1 className="min-w-0 truncate pr-1 text-[13.5px] font-semibold" title={bot.config.name}>
            {bot.config.name}
          </h1>
          {onEditBot ? (
            <button
              type="button"
              title="编辑 Bot"
              aria-label="编辑 Bot"
              className="along-control inline-flex size-6.5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-muted/65 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              onClick={onEditBot}
            >
              <Pencil className="size-3" aria-hidden="true" />
            </button>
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

type BotConversationsProps = {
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
};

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
}: BotConversationsProps) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const key = useRef<string | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function create() {
    if (request.current) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    setCreating(true);
    setError(null);
    try {
      key.current ??= crypto.randomUUID();
      const id = await createBotConversation(bot.id, key.current, ctrl.signal);
      if (!ctrl.signal.aborted) {
        key.current = null;
        void history.read(true);
        onCreated(id);
      }
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : '创建对话失败。');
    } finally {
      if (!ctrl.signal.aborted) {
        request.current = null;
        setCreating(false);
      }
    }
  }

  const header = (blockNew: boolean) => (
    <>
      <BotHeader actions={headerActions} bot={bot} onEditBot={() => onOpenSettings('identity')}>
        <div className={sidebar ? 'contents lg:hidden' : 'contents'}>
          <ConversationHistory history={history} />
        </div>
        {conversationId ? (
          <>
            <ConversationFollowups
              key={conversationId}
              conversationId={conversationId}
              triggerClass={actionClass}
            />
            <button
              type="button"
              title={blockNew ? '当前会话处理中' : '开启新对话'}
              className={actionClass}
              aria-label={creating ? '正在创建对话' : '新对话'}
              disabled={creating || blockNew}
              onClick={() => void create()}
            >
              <Plus className="size-4" aria-hidden="true" />
              <span className="hidden sm:inline">{creating ? '正在创建…' : '新对话'}</span>
            </button>
          </>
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

  if (conversationId && conversationKind) {
    return (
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
        onMessageAdmitted={() =>
          !history.hasTitle(conversationId) && !history.isPaginated() && void history.read(true)
        }
      />
    );
  }

  return (
    <section
      className="along-chat-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      aria-label="当前 Bot"
    >
      {header(false)}
      {awaitingOpening ? (
        <div className="min-h-0 flex-1" aria-busy="true" />
      ) : (
        <div className="along-panel-switch mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col items-center justify-center gap-5 overflow-y-auto px-5 py-10 text-center">
          <BotAvatar id={bot.id} avatar={bot.config.avatar} className="size-16 shadow-sm" />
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
          <Button
            type="button"
            color="primary"
            className={primaryCtaClass}
            disabled={creating}
            onClick={() => void create()}
          >
            <Plus className="size-4" aria-hidden="true" />
            {creating ? '正在创建对话…' : '新对话'}
          </Button>
        </div>
      )}
    </section>
  );
}
