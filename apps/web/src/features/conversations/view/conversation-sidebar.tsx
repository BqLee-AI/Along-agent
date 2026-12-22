'use client';

import Link from '@/shell/view/workspace-link';
import { memo } from 'react';
import { ChevronsDown, RefreshCw, Search, X } from 'lucide-react';
import { motion } from 'motion/react';
import type { ConversationHistoryResource } from '../viewmodel/use-conversation-history';
import { botHref } from '../model/personal-bot';
import { HintTooltip } from '@/shared/ui/hint-tooltip';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';

const iconButton =
  'along-control inline-flex size-7 cursor-pointer items-center justify-center rounded-lg text-muted-foreground/80 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

/** Navigation only: opening a conversation reads its record and never sends or resumes. */
export const ConversationSidebar = memo(function ConversationSidebar({
  activeId,
  history,
}: {
  history: ConversationHistoryResource;
  activeId: string | null;
}) {
  const reduced = useReducedContentMotion();
  const { botId, state, read, search, setSearch, matches } = history;
  const visibleItems = search.trim() ? matches : state.items;

  return (
    <section
      aria-label="会话"
      data-testid="conversation-sidebar"
      className="group/sidebar flex h-full flex-col"
    >
      <div className="flex items-center justify-between px-4 pb-1.5 pt-0.5">
        <div className="flex items-center gap-1.5">
          <h2 className="text-[11px] font-semibold tracking-wider text-muted-foreground/85">
            最近会话
          </h2>
          {state.loaded && state.items.length > 0 ? (
            <span className="rounded-full bg-muted/80 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground tabular-nums">
              {state.items.length}
            </span>
          ) : null}
        </div>
        <HintTooltip
          title="刷新会话列表"
          description="重新同步当前 Bot 的最新会话记录与标题概要。"
          side="right"
        >
          <button
            type="button"
            className={`${iconButton} opacity-65 transition-opacity group-hover/sidebar:opacity-100 focus-visible:opacity-100`}
            aria-label="刷新会话列表"
            disabled={state.reading}
            onClick={() => void read(true)}
          >
            <RefreshCw
              className={`size-3.5${state.reading ? ' along-spinner' : ''}`}
              aria-hidden="true"
            />
          </button>
        </HintTooltip>
      </div>

      {/* Inline instant search bar */}
      {state.items.length > 3 || search ? (
        <div className="px-3 pb-2">
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground/75"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              aria-label="搜索会话"
              placeholder="搜索会话…"
              onChange={(event) => setSearch(event.currentTarget.value)}
              className="along-floating-surface along-control h-8 w-full rounded-full pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/75 focus:border-brand/45 focus:shadow-[inset_0_1px_0_var(--along-light-rim),0_0_0_3px_color-mix(in_oklab,var(--brand)_14%,transparent)] focus:outline-none"
            />
            {search ? (
              <button
                type="button"
                aria-label="清除会话搜索"
                onClick={() => setSearch('')}
                className="along-control absolute right-1.5 grid size-5 cursor-pointer place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <nav
        aria-label="历史会话"
        className="along-thin-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-3"
      >
        {state.reading && !state.loaded ? (
          <p role="status" className="along-feedback px-2 py-2 text-xs text-muted-foreground">
            正在读取会话…
          </p>
        ) : null}
        {state.error ? (
          <p role="alert" className="along-feedback px-2 py-2 text-xs text-muted-foreground">
            读取失败，不表示没有历史。点上方刷新重试。
          </p>
        ) : null}
        {state.loaded && !state.reading && !state.error && !state.items.length ? (
          <p className="px-2 py-3 text-xs text-muted-foreground/80">还没有已存会话</p>
        ) : null}
        {state.loaded && search.trim() && !visibleItems.length ? (
          <p className="px-2 py-3 text-xs text-muted-foreground/80">
            {state.nextCursor !== null ? '已加载的会话中没有匹配项' : '没有匹配的会话'}
          </p>
        ) : null}
        <ul className="space-y-0.5">
          {visibleItems.map((item) => {
            const active = item.conversation_id === activeId;
            const label = item.title || '新对话';
            return (
              <li key={item.conversation_id}>
                <Link
                  href={botHref(botId, item.conversation_id)}
                  aria-current={active ? 'page' : undefined}
                  title={label}
                  className={`along-thread-row relative flex min-w-0 items-center gap-2 rounded-[12px] px-2.5 py-2 text-[13px] leading-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${
                    active
                      ? 'font-medium text-foreground'
                      : 'text-secondary-foreground/85 hover:bg-surface/55 hover:text-foreground dark:hover:bg-white/5'
                  }`}
                >
                  {active ? (
                    <motion.span
                      layoutId="along-active-thread-pill"
                      transition={reduced ? instant : pillSpring}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-[12px] bg-surface/95 shadow-[inset_0_1px_0_var(--along-light-rim),0_2px_8px_-5px_rgba(24,48,35,0.18)] dark:bg-surface/90 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_12px_-6px_rgba(0,0,0,0.65)]"
                    />
                  ) : null}
                  <span
                    className={`relative z-10 size-1.5 shrink-0 rounded-full transition-all duration-200 ${
                      active ? 'scale-100 bg-brand' : 'scale-0 bg-transparent'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="relative z-10 min-w-0 flex-1 truncate">{label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
        {state.loaded && state.nextCursor !== null ? (
          <div className="flex justify-center pt-2">
            <button
              type="button"
              className="along-prompt-chip inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-3 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
              aria-label="继续读取会话列表"
              title="继续读取会话列表"
              disabled={state.reading}
              onClick={() => void read(false)}
            >
              <ChevronsDown className="size-3.5" aria-hidden="true" />
              更多会话
            </button>
          </div>
        ) : null}
      </nav>
    </section>
  );
});
