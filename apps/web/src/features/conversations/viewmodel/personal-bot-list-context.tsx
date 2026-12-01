'use client';

import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { HistoryPageState } from '@/shared/http/page';
import { useHistoryPage } from '@/shared/http/use-page';
import { readBots, type PersonalBot } from '../model/personal-bot';

type PersonalBotList = {
  state: HistoryPageState<PersonalBot>;
  read: (reset: boolean) => Promise<void>;
};

const PersonalBotListContext = createContext<PersonalBotList | null>(null);

export function PersonalBotListProvider({ children }: { children: ReactNode }) {
  const bots = useHistoryPage('personal-bots', readBots);
  return <PersonalBotListContext value={bots}>{children}</PersonalBotListContext>;
}

export function usePersonalBotList(): PersonalBotList {
  const bots = useContext(PersonalBotListContext);
  if (!bots) throw new Error('PersonalBotListProvider is required');
  return bots;
}
