'use client';

import { useCallback, useEffect, useRef } from 'react';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import { officeLearningApi } from '../model/office-learning';

export function useOfficeLearningStatus(trackScans = false) {
  const epochRef = useRef(0);
  const query = useAppQuery({
    queryKey: queryKeys.officeLearningStatus,
    queryFn: async ({ signal }) => {
      const data = await officeLearningApi.status(signal);
      return { data, epoch: ++epochRef.current };
    },
  });

  const scanning = Boolean(
    query.data?.data.roots.some((root) => root.status === 'pending' || root.status === 'scanning'),
  );
  const { refetch, isFetching, dataUpdatedAt, errorUpdatedAt } = query;

  useEffect(() => {
    if (!trackScans || !scanning || isFetching) return;
    const timer = setTimeout(() => {
      void refetch();
    }, 12_000);
    return () => clearTimeout(timer);
  }, [trackScans, scanning, isFetching, dataUpdatedAt, errorUpdatedAt, refetch]);

  const refresh = useCallback(() => {
    void refetch();
  }, [refetch]);

  return {
    status: query.data?.data,
    error: query.isError
      ? query.error instanceof Error
        ? query.error.message
        : '无法查看飞书授权状态。'
      : '',
    loading: query.isPending,
    statusEpoch: query.data?.epoch ?? 0,
    refresh,
  };
}
