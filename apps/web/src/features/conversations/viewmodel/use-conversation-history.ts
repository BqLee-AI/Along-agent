'use client';

import { useCallback, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { ConversationListItem } from '@along/contracts';
import { readBotConversations } from '../model/personal-bot';
import { initialHistoryPage, type HistoryPageState } from '@/shared/http/page';
import { useHistoryPage } from '@/shared/http/use-page';

export interface ConversationHistoryResource {
  botId: string;
  state: HistoryPageState<ConversationListItem>;
  read: (reset: boolean) => Promise<void>;
  /** True after the user has explicitly loaded additional pages beyond the first page. */
  paginated: boolean;
  /** Reads the live pagination flag so async callbacks never observe stale closure state. */
  isPaginated: () => boolean;
  /** Checks whether the latest loaded history already has a title for the given conversation. */
  hasTitle: (conversationId: string) => boolean;
  search: string;
  setSearch: Dispatch<SetStateAction<string>>;
  matches: ConversationListItem[];
}

export function useConversationHistory(botId: string): ConversationHistoryResource {
  const [search, setSearch] = useState('');
  const [searchBot, setSearchBot] = useState(botId);
  const [paginated, setPaginated] = useState(false);
  const paginatedRef = useRef(false);
  if (searchBot !== botId) {
    setSearchBot(botId);
    setSearch('');
    setPaginated(false);
    paginatedRef.current = false;
  }
  const loader = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      if (!botId) return { items: [], nextCursor: null };
      const page = await readBotConversations(botId, cursor, signal);
      return { items: page.items, nextCursor: page.next_cursor };
    },
    [botId],
  );
  const target = `bot-conversations:${botId}`;
  const { state: page, read: rawRead } = useHistoryPage<ConversationListItem>(target, loader);
  const read = useCallback(
    (reset: boolean) => {
      const nextPaginated = !reset;
      paginatedRef.current = nextPaginated;
      setPaginated(nextPaginated);
      return rawRead(reset);
    },
    [rawRead],
  );
  const state = page.target === target ? page : initialHistoryPage<ConversationListItem>(target);
  const itemsRef = useRef(state.items);
  itemsRef.current = state.items;
  const isPaginated = useCallback(() => paginatedRef.current, []);
  const hasTitle = useCallback(
    (conversationId: string) =>
      Boolean(itemsRef.current.find((item) => item.conversation_id === conversationId)?.title),
    [],
  );
  const matches = state.items.filter((item) =>
    (item.title || item.conversation_id)
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );
  return { botId, state, read, paginated, isPaginated, hasTitle, search, setSearch, matches };
}
