'use client';

import { ChevronRight, Search, X } from 'lucide-react';
import { Input } from '@lorelum/lumen-ui/components/input';
import type {
  UnifiedMemoryCandidate,
  UnifiedMemoryRef,
  UnifiedMemorySearchResult,
} from '../model/account-memory';
import { DisclosureBadge } from './account-memory-fields';

const reasonLabels = {
  policy_blocked: '当前权限限制',
  binding_mismatch: '模型授权尚未同步',
  unavailable: '服务暂时不可用',
};
const matchLabels: Partial<Record<UnifiedMemoryCandidate['matchKind'], string>> = {
  exact_id: '精确匹配',
  semantic: '语义关联',
};

export function MemorySearchBar({
  search,
}: {
  search: { query: string; setQuery(query: string): void; refresh(): void };
}) {
  return (
    <div className="relative">
      <Search
        className="pointer-events-none absolute start-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden="true"
      />
      <Input
        type="search"
        value={search.query}
        maxLength={500}
        onChange={(event) => search.setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) search.refresh();
        }}
        placeholder="搜索记忆、偏好或编号…"
        aria-label="搜索记忆"
        className="w-full rounded-full ps-9 pe-9 [&::-webkit-search-cancel-button]:hidden"
      />
      {search.query ? (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => search.setQuery('')}
          className="along-control absolute end-1 top-1/2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

function CandidateList({
  items,
  background,
  onOpen,
}: {
  items: UnifiedMemoryCandidate[];
  background?: boolean;
  onOpen: (ref: UnifiedMemoryRef) => void;
}) {
  return (
    <ul className="space-y-2">
      {items.map((item) => {
        const matchLabel = !background ? matchLabels[item.matchKind] : undefined;
        return (
          <li key={`${item.ref.store}:${item.ref.id}:${item.ref.revision}`}>
            <button
              type="button"
              onClick={() => onOpen(item.ref)}
              className="along-card-interactive group flex w-full cursor-pointer items-center gap-3 rounded-2xl border border-separator/90 bg-surface px-4 py-3 text-left shadow-2xs focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="min-w-0 flex-1 space-y-1.5">
                {matchLabel ||
                item.ref.store === 'note' ||
                (item.ref.store === 'account' && item.disclosureScope === 'work_preference') ? (
                  <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    {matchLabel ? (
                      <span className="rounded-full bg-(--along-selection) px-2 py-0.5 font-medium text-brand-ink">
                        {matchLabel}
                      </span>
                    ) : null}
                    {item.ref.store === 'note' ? (
                      <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-secondary-foreground">
                        对话便签
                      </span>
                    ) : null}
                    {item.ref.store === 'account' && item.disclosureScope === 'work_preference' ? (
                      <DisclosureBadge disclosureScope={item.disclosureScope} />
                    ) : null}
                  </span>
                ) : null}
                {item.title && (
                  <span className="block text-sm font-medium text-foreground group-hover:text-brand-ink">
                    {item.title}
                  </span>
                )}
                <span className="type-body-sm line-clamp-3 whitespace-pre-wrap text-secondary-foreground">
                  {item.content}
                </span>
              </span>
              <ChevronRight
                className="size-4 shrink-0 text-muted-foreground group-hover:text-brand-ink"
                aria-hidden="true"
              />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function MemorySearchResults({
  result,
  onOpen,
}: {
  result: UnifiedMemorySearchResult;
  onOpen: (ref: UnifiedMemoryRef) => void;
}) {
  const { items, recentBackground, completeness, omittedStores } = result;
  return (
    <div className="along-panel-switch space-y-5">
      {completeness !== 'complete' || omittedStores.length > 0 ? (
        <div
          role="status"
          className="rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs leading-5 text-amber-800 dark:text-amber-200"
        >
          部分记忆暂未纳入本次搜索，未搜到不代表没有记录。
          {omittedStores.map(({ store, reason }) => (
            <p key={store}>
              {store === 'account' ? '个人资料记忆' : '对话便签'}：{reasonLabels[reason]}
            </p>
          ))}
        </div>
      ) : null}
      <section aria-label="匹配结果" className="space-y-2">
        <h2 className="type-title-md text-foreground">
          {items.length ? `匹配结果 · ${items.length}` : '没有直接匹配的记忆'}
        </h2>
        {items.length ? (
          <CandidateList items={items} onOpen={onOpen} />
        ) : (
          <p className="type-body-sm text-muted-foreground">
            可以换个关键词试试，或清空搜索按分类浏览。
          </p>
        )}
      </section>
      {recentBackground.length > 0 && (
        <section aria-label="最近记录（仅供参考）" className="along-settings-surface space-y-3 p-3">
          <h2 className="type-label-sm text-muted-foreground">最近记录（仅供参考）</h2>
          <CandidateList items={recentBackground} background onOpen={onOpen} />
        </section>
      )}
    </div>
  );
}
