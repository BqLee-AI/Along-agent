'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useHistoryPage } from '@/shared/http/use-page';
import {
  accountCategories,
  createAccountMemory,
  readAccountTopics,
  type AccountMemoryFields,
  type AccountMemoryTopic,
} from '../model/account-memory';

export function useAccountMemory() {
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const { state, read: rawRead } = useHistoryPage<AccountMemoryTopic>(
    'account-memory',
    readAccountTopics,
  );
  // Track explicit pagination rather than guessing from item count (API page size may vary).
  const paginatedRef = useRef(false);
  const read = useCallback(
    (reset: boolean) => {
      paginatedRef.current = !reset;
      return rawRead(reset);
    },
    [rawRead],
  );
  const isPaginated = useCallback(() => paginatedRef.current, []);
  useEffect(() => () => request.current?.abort(), []);

  function toggleEditor() {
    setError(null);
    setAdding(!adding);
  }

  async function create(fields: AccountMemoryFields) {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      const fingerprint = JSON.stringify(fields);
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, requestId: crypto.randomUUID() };
      await createAccountMemory({ ...fields, requestId: pending.current.requestId }, abort.signal);
      if (!abort.signal.aborted) {
        pending.current = null;
        setAdding(false);
        setSaved(true);
        void read(true);
      }
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(failure instanceof Error ? failure.message : '未确认保存结果。');
    } finally {
      request.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  // Withdrawn topics have no displayable title or category.
  const groups = new Map<string, AccountMemoryTopic[]>();
  for (const item of state.items) {
    const label = item.topic ? accountCategories[item.topic.category] : '来源待核验或已撤回';
    const members = groups.get(label);
    if (members) members.push(item);
    else groups.set(label, [item]);
  }

  return { adding, busy, saved, error, state, read, isPaginated, groups, toggleEditor, create };
}
