'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import {
  changeFeishuBotConnection,
  readFeishuBotStatus,
  type FeishuBotAction,
  type FeishuBotStatus,
} from '../model/feishu-connection';

export function useFeishuBotStatus({
  poll = true,
  readErrorMessage = '无法查看机器人连接，请重试。',
  onConnected,
}: {
  poll?: boolean;
  readErrorMessage?: string;
  onConnected?: (bot: FeishuBotStatus) => void;
} = {}) {
  const queryClient = useAppQueryClient();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const query = useAppQuery(
    {
      queryKey: queryKeys.feishuBotStatus,
      queryFn: ({ signal }) => readFeishuBotStatus(signal),
    },
    queryClient,
  );

  const bot = query.isError ? undefined : query.data;
  const shouldPoll = poll && !busy && (bot?.state === 'preparing' || bot?.state === 'waiting');
  const { refetch, isFetching, dataUpdatedAt } = query;

  useEffect(() => {
    if (bot?.state === 'connected') {
      onConnectedRef.current?.(bot);
    }
  }, [bot]);

  useEffect(() => {
    if (!shouldPoll || isFetching) return;
    const timer = setTimeout(() => {
      void refetch();
    }, 2_000);
    return () => clearTimeout(timer);
  }, [shouldPoll, isFetching, dataUpdatedAt, refetch]);

  const setBot = useCallback(
    (next: FeishuBotStatus) => {
      queryClient.setQueryData(queryKeys.feishuBotStatus, next);
    },
    [queryClient],
  );

  const act = useCallback(
    async (action: FeishuBotAction): Promise<FeishuBotStatus | null> => {
      setBusy(true);
      setActionError('');
      try {
        const next = await changeFeishuBotConnection(action);
        queryClient.setQueryData(queryKeys.feishuBotStatus, next);
        return next;
      } catch (cause) {
        setActionError(
          cause instanceof Error && cause.name !== 'ZodError'
            ? cause.message
            : '操作失败，请重试。',
        );
        return null;
      } finally {
        setBusy(false);
      }
    },
    [queryClient],
  );

  const refresh = useCallback(() => {
    setActionError('');
    void refetch();
  }, [refetch]);

  const error = actionError || (query.isError ? readErrorMessage : '');

  return { bot, error, busy, setBusy, setError: setActionError, setBot, act, refresh };
}
