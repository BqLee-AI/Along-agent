'use client';

import { useCallback, useState } from 'react';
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
  search: string;
  setSearch: Dispatch<SetStateAction<string>>;
  matches: ConversationListItem[];
}

export function useConversationHistory(botId: string): ConversationHistoryResource {
  const [search, setSearch] = useState('');
  const [searchBot, setSearchBot] = useState(botId);
  const [paginated, setPaginated] = useState(false);
  if (searchBot !== botId) {
    setSearchBot(botId);
    setSearch('');
    setPaginated(false);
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
      setPaginated(!reset);
      return rawRead(reset);
    },
    [rawRead],
  );
  const state = page.target === target ? page : initialHistoryPage<ConversationListItem>(target);
  const matches = state.items.filter((item) =>
    (item.title || item.conversation_id)
      .toLocaleLowerCase()
      .includes(search.trim().toLocaleLowerCase()),
  );
  return { botId, state, read, paginated, search, setSearch, matches };
}
