'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  tencentConnectionChanged,
  tencentDocs,
  TencentDocsCreateIndeterminate,
  tencentDocsError,
  tencentSessionChanged,
  type TencentDocsOwnerStatus,
  type TencentDocsSearchPage,
  type TencentDocsSpace,
  type TencentDocument,
} from '../model/tencent-docs';
import {
  clearUncreatedReceipt,
  getReceipts,
  receiptsUnavailable,
  reserveReceipt,
  subscribeToReceipts,
} from './tencent-docs-receipts';

type Action =
  | 'status'
  | 'spaces'
  | 'connect'
  | 'disconnect'
  | 'search'
  | 'read'
  | 'summarize'
  | 'create'
  | 'confirm';
type Search = TencentDocsSearchPage & { query: string };
type SpaceOption = TencentDocsSpace & { page: number };
type SpaceList = { options: SpaceOption[]; nextPage: number | null };

export interface TencentDocsOnboarding {
  connection: TencentDocsOwnerStatus['connection'] | null;
  pending: Action | null;
  error: string;
  spaces: SpaceList | null;
  selectedSpace: SpaceOption | undefined;
  setSpaceId(id: string): void;
  loadStatus(): Promise<void>;
  loadSpaces(token?: string, append?: boolean): void;
  editToken(): void;
  connect(): void;
}
type Draft = { title: string; markdown: string };
type Source = { document: TencentDocument; text: string | null; draft: Draft | null };

const fallback: Record<Action, string> = {
  status: '无法查看腾讯文档连接。请重试。',
  spaces: '无法列出腾讯文档空间。请检查个人令牌，或在 Along 本机页面重试。',
  connect: '无法连接所选腾讯文档空间。请重试。',
  disconnect: '无法断开腾讯文档连接。请重试。',
  search: '搜索腾讯文档失败。请重试。',
  read: '无法读取所选文档的正文。请重试。',
  summarize: '无法生成纪要。请检查 Along 的默认模型设置后重试。',
  create: '创建纪要失败。请检查内容和连接后重试。',
  confirm: '无法确认当前 Along 登录帐号。请重试。',
};

const serverReceipts = () => getReceipts(null);

export function useTencentDocs() {
  const request = useRef<AbortController | null>(null);
  const personalToken = useRef<string | null>(null);
  const [pending, setPending] = useState<Action | null>('status');
  const [error, setError] = useState('');
  const [binding, setBinding] = useState<TencentDocsOwnerStatus | null>(null);
  const connection = binding?.connection ?? null;
  const [listingSpaces, setListingSpaces] = useState(false);
  const [spaces, setSpaces] = useState<SpaceList | null>(null);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<Search | null>(null);
  const [source, setSource] = useState<Source | null>(null);

  const resetSpaceList = useCallback(() => {
    personalToken.current = null;
    setListingSpaces(false);
    setSpaces(null);
    setSpaceId(null);
  }, []);

  const replaceBinding = useCallback(
    (next: TencentDocsOwnerStatus | null) => {
      resetSpaceList();
      setBinding(next);
      setQuery('');
      setSearch(null);
      setSource(null);
    },
    [resetSpaceList],
  );

  const run = useCallback(
    async (action: Action, task: (signal: AbortSignal) => Promise<void>) => {
      if (request.current) return;
      const controller = new AbortController();
      const { signal } = controller;
      request.current = controller;
      setPending(action);
      setError('');
      try {
        await task(signal);
      } catch (failure) {
        if (signal.aborted) return;
        const sessionChanged = tencentSessionChanged(failure);
        if (!sessionChanged && !tencentConnectionChanged(failure)) {
          setError(tencentDocsError(failure, fallback[action]));
          return;
        }
        replaceBinding(null);
        setError(
          sessionChanged
            ? tencentDocsError(failure, 'Along 登录会话已更改。请在当前帐号重新开始。')
            : '腾讯文档连接已更改。请在当前空间重新搜索并选择原文。',
        );
        if (action === 'status') return;
        try {
          const next = await tencentDocs.status(signal);
          if (!signal.aborted) setBinding(next);
        } catch (statusFailure) {
          if (!signal.aborted) setError(tencentDocsError(statusFailure, fallback.status));
        }
      } finally {
        if (request.current === controller) {
          request.current = null;
          setPending(null);
        }
      }
    },
    [replaceBinding],
  );

  const loadStatus = useCallback(
    () =>
      run('status', async (signal) => {
        const next = await tencentDocs.status(signal);
        if (!signal.aborted) replaceBinding(next);
      }),
    [run, replaceBinding],
  );

  useEffect(() => {
    void loadStatus();
    function clearTokenAndAbort() {
      personalToken.current = null;
      request.current?.abort();
      request.current = null;
    }
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return;
      clearTokenAndAbort();
      replaceBinding(null);
      void loadStatus();
    }
    window.addEventListener('pagehide', clearTokenAndAbort);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('pageshow', restore);
      window.removeEventListener('pagehide', clearTokenAndAbort);
      clearTokenAndAbort();
    };
  }, [loadStatus, replaceBinding]);

  const revision = connection?.connected ? connection.revision : null;
  const receiptSnapshot = useCallback(() => getReceipts(revision), [revision]);
  const receipts = useSyncExternalStore(subscribeToReceipts, receiptSnapshot, serverReceipts);
  const publication = source ? receipts?.get(source.document.id) : undefined;

  const selectedSpace = spaces?.options.find((space) => space.id === spaceId);

  function runForOwner(
    action: Exclude<Action, 'status'>,
    task: (csrf: string, signal: AbortSignal) => Promise<void>,
  ) {
    if (!binding) return;
    const { ownerId } = binding;
    void run(action, async (signal) => {
      const csrf = await tencentDocs.csrfForOwner(ownerId, signal);
      // Use the token from the same /me response that verified this workflow's owner.
      signal.throwIfAborted();
      await task(csrf, signal);
    });
  }

  function loadSpaces(token?: string, append = false) {
    const credential = token?.trim() ?? personalToken.current;
    const page = append ? spaces?.nextPage : 0;
    if (connection?.connected !== false || credential === null || page == null) return;
    runForOwner('spaces', async (csrf, signal) => {
      personalToken.current = credential;
      setListingSpaces(true);
      if (!append) {
        setSpaces(null);
        setSpaceId(null);
      }
      const result = await tencentDocs.spaces(credential, page, csrf, signal);
      if (signal.aborted) return;
      const options = new Map(
        (append ? (spaces?.options ?? []) : []).map((space) => [space.id, space]),
      );
      for (const space of result.spaces) {
        if (!options.has(space.id)) options.set(space.id, { ...space, page });
      }
      setSpaces({ options: [...options.values()], nextPage: result.nextPage });
    });
  }

  function editToken() {
    if (request.current) return;
    resetSpaceList();
    setError('');
  }

  function connect() {
    const token = personalToken.current;
    if (!binding || connection?.connected !== false || !token || !selectedSpace) return;
    runForOwner('connect', async (csrf, signal) => {
      const next = await tencentDocs.connect(
        token,
        connection.revision,
        selectedSpace.id,
        selectedSpace.page,
        csrf,
        signal,
      );
      if (!signal.aborted) replaceBinding({ ...binding, connection: next });
    });
  }

  function disconnect() {
    if (!binding || !revision) return;
    runForOwner('disconnect', async (csrf, signal) => {
      const next = await tencentDocs.disconnect(revision, csrf, signal);
      if (!signal.aborted) replaceBinding({ ...binding, connection: next });
    });
  }

  function searchTitle(append = false) {
    const title = append ? search?.query : query.trim();
    const page = append ? search?.nextPage : 0;
    if (!revision || !title || page == null) return;
    runForOwner('search', async (csrf, signal) => {
      if (!append) {
        setSearch(null);
        setSource(null);
      }
      const result = await tencentDocs.search(revision, title, page, csrf, signal);
      if (signal.aborted) return;
      const previous = append ? (search?.documents ?? []) : [];
      const documents = new Map(previous.map((item) => [item.id, item]));
      for (const item of result.documents) {
        if (!documents.has(item.id)) documents.set(item.id, item);
      }
      setSearch({ query: title, documents: [...documents.values()], nextPage: result.nextPage });
    });
  }

  function select(document: TencentDocument) {
    if (!revision || (source?.document.id === document.id && source.text !== null)) return;
    runForOwner('read', async (csrf, signal) => {
      setSource({ document, text: null, draft: null });
      const text = await tencentDocs.read(revision, document.id, csrf, signal);
      if (!signal.aborted) setSource({ document, text, draft: null });
    });
  }

  function generate() {
    if (!source?.text?.trim() || source.draft || publication) return;
    const { document, text } = source;
    runForOwner('summarize', async (csrf, signal) => {
      const markdown = await tencentDocs.summarize(text, csrf, signal);
      if (signal.aborted) return;
      const title = `${document.title.slice(0, 195).replace(/[\uD800-\uDBFF]$/, '')} · 纪要`;
      setSource({ ...source, draft: { title, markdown } });
    });
  }

  function editDraft(field: keyof Draft, value: string) {
    if (request.current || publication) return;
    setSource((current) =>
      current?.draft ? { ...current, draft: { ...current.draft, [field]: value } } : current,
    );
  }

  function create() {
    if (!revision || !source?.draft || publication) return;
    const {
      document,
      draft: { title, markdown },
    } = source;
    if (!title.trim() || !markdown.trim()) return;
    runForOwner('create', async (csrf, signal) => {
      const submittedTitle = title.trim();
      const settle = reserveReceipt(revision, document.id, submittedTitle);
      if (settle === 'unavailable') {
        setError(receiptsUnavailable);
        return;
      }
      if (!settle) return;
      let url: string;
      try {
        url = await tencentDocs.create(revision, submittedTitle, markdown, csrf, signal);
      } catch (failure) {
        if (failure instanceof TencentDocsCreateIndeterminate) {
          settle(null);
          return;
        }
        settle();
        throw failure;
      }
      settle(url);
    });
  }

  function confirmNotCreated(sourceId: string) {
    if (!revision || receipts?.get(sourceId)?.kind !== 'indeterminate') return;
    runForOwner('confirm', async () => {
      if (clearUncreatedReceipt(revision, sourceId) === 'unavailable')
        setError(receiptsUnavailable);
    });
  }

  return {
    connection,
    pending,
    error,
    listingSpaces,
    spaces,
    selectedSpace,
    setSpaceId,
    loadSpaces,
    editToken,
    query,
    search,
    source,
    publication,
    receipts,
    setQuery,
    loadStatus,
    connect,
    disconnect,
    searchTitle,
    select,
    generate,
    editDraft,
    create,
    confirmNotCreated,
  };
}
