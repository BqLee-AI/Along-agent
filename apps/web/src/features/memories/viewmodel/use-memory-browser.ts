'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';
import {
  accountCategories,
  readAccountMemorySettings,
  type AccountMemoryDetail,
  type AccountMemorySettings,
  type AccountMemoryTopic,
} from '../model/account-memory';
import { useAccountMemory } from './use-account-memory';
import { useUnifiedSearch } from './use-unified-search';

export type SelectedMemoryTarget = { kind: 'account'; id: string; item?: AccountMemoryTopic };

export type MemoryDimensionKey = keyof typeof accountCategories;
type GroupKey = MemoryDimensionKey | 'unverified';
type MemoryEntry = {
  title: string;
  subtitle: string | null;
  target: SelectedMemoryTarget;
};

function useLearningStatus(
  accountReading: boolean,
  read: (reset: boolean) => Promise<void>,
  isPaginated: () => boolean,
) {
  const { status } = useOfficeLearningStatus(true);
  const [revision, setRevision] = useState(0);
  const [settings, setSettings] = useState<AccountMemorySettings | null>();
  useEffect(() => {
    const abort = new AbortController();
    void readAccountMemorySettings(abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) setSettings(value);
      },
      () => {
        if (!abort.signal.aborted) setSettings(null);
      },
    );
    return () => abort.abort();
  }, [revision]);

  const feishuDocsConnected = Boolean(
    status?.configured && status.connections.documents.state === 'connected',
  );
  const roots = useMemo(
    () => status?.roots.filter((root) => root.kind !== 'calendar') ?? [],
    [status],
  );
  const feishuScanning =
    feishuDocsConnected &&
    roots.some((root) => root.status === 'pending' || root.status === 'scanning');
  const feishuReadDocs = useMemo(() => {
    let count = 0;
    for (const root of roots) {
      for (const item of root.coverage) if (item.state === 'read') count += item.count;
    }
    return count;
  }, [roots]);

  const reading = useRef(accountReading);
  reading.current = accountReading;
  const wasScanning = useRef(false);
  useEffect(() => {
    const readFirstPage = () => {
      if (!reading.current && !isPaginated()) return read(true);
    };
    if (!feishuScanning) {
      if (wasScanning.current) void readFirstPage();
      wasScanning.current = false;
      return;
    }
    wasScanning.current = true;
    let cancelled = false;
    async function poll() {
      await readFirstPage();
      if (!cancelled) timer = window.setTimeout(poll, 6_000);
    }
    let timer = window.setTimeout(poll, 6_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [feishuScanning, read, isPaginated]);

  const chatLearningActive = Boolean(settings?.chat && settings.binding);
  const officeLearningActive = Boolean(settings?.office && settings.binding);
  return {
    refresh: () => setRevision((value) => value + 1),
    learningSettings: settings ?? null,
    learningReadError: settings === null,
    chatLearningActive,
    officeLearningActive,
    anyLearningActive: chatLearningActive || officeLearningActive,
    anyLearningScopeEnabled: Boolean(settings?.chat || settings?.office),
    feishuDocsConnected,
    feishuScanning,
    feishuRootCount: roots.length,
    feishuReadDocs,
  };
}

export function useMemoryBrowser() {
  const accountVm = useAccountMemory();
  const learning = useLearningStatus(
    accountVm.state.reading,
    accountVm.read,
    accountVm.isPaginated,
  );
  const search = useUnifiedSearch();
  const { refresh: refreshSearch } = search;
  const [selectedDimension, setSelectedDimension] = useState<'all' | MemoryDimensionKey>('all');
  const [detailKey, setDetailKey] = useState<SelectedMemoryTarget | null>(null);
  const [verifiedAccountSnapshots, setVerifiedAccountSnapshots] = useState<
    Record<string, AccountMemoryTopic>
  >({});
  const { items, resetting, reading, error } = accountVm.state;

  useEffect(() => {
    if (resetting && !reading && !error) setVerifiedAccountSnapshots({});
  }, [items, resetting, reading, error]);

  const handleAccountDetailVerified = useCallback(
    (detail: AccountMemoryDetail) => {
      const latest = detail.revisions[0];
      if (!latest) return;
      const { fields, status } = latest;
      if (status !== 'available' || !fields) refreshSearch();
      setVerifiedAccountSnapshots((prev) => {
        const existing = prev[detail.id];
        if (
          existing?.revision === detail.revision &&
          existing.status === status &&
          existing.topic?.category === fields?.category &&
          existing.topic?.title === fields?.title
        )
          return prev;
        return {
          ...prev,
          [detail.id]: {
            id: detail.id,
            revision: detail.revision,
            status,
            topic: fields ? { category: fields.category, title: fields.title } : null,
          },
        };
      });
    },
    [refreshSearch],
  );

  const groups = useMemo(() => {
    const buckets: Record<GroupKey, MemoryEntry[]> = {
      project: [],
      person: [],
      goal: [],
      preference: [],
      responsibility: [],
      unverified: [],
    };
    for (const raw of items) {
      const item = verifiedAccountSnapshots[raw.id] ?? raw;
      buckets[item.topic?.category ?? 'unverified'].push({
        title:
          item.topic?.title ??
          (item.status === 'withdrawn' ? '来源已撤回或改版' : '暂无法核验来源'),
        subtitle: item.topic
          ? `${accountCategories[item.topic.category]} · v${item.revision}`
          : null,
        target: { kind: 'account', id: item.id, item },
      });
    }
    return buckets;
  }, [items, verifiedAccountSnapshots]);

  const visibleDimensions = useMemo(
    () =>
      (Object.keys(groups) as GroupKey[]).filter(
        (key) =>
          groups[key].length > 0 && (selectedDimension === 'all' || selectedDimension === key),
      ),
    [groups, selectedDimension],
  );
  const detailTarget = useMemo(() => {
    if (!detailKey?.item) return detailKey;
    for (const entries of Object.values(groups)) {
      const entry = entries.find(({ target }) => target.id === detailKey.id);
      if (entry) return entry.target;
    }
    return null;
  }, [detailKey, groups]);

  function refresh() {
    refreshSearch();
    learning.refresh();
    void accountVm.read(true);
  }

  function memoryChanged() {
    refreshSearch();
    void accountVm.read(true);
  }

  return {
    accountVm,
    learning,
    search,
    refresh,
    memoryChanged,
    selectedDimension,
    setSelectedDimension,
    groups,
    visibleDimensions,
    total: items.length,
    detailTarget,
    setDetailKey,
    handleAccountDetailVerified,
    reading,
    loaded: accountVm.state.loaded,
  };
}
