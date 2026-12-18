'use client';

import { useEffect, useRef, useState } from 'react';
import { officeLearningApi, type OfficeStatus } from '../model/office-learning';

export function useOfficeLearningStatus(trackScans = false) {
  const [status, setStatus] = useState<OfficeStatus>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [statusEpoch, setStatusEpoch] = useState(0);
  const [revision, setRevision] = useState(0);
  const scanning = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    async function load(isInitial = false) {
      if (isInitial) setLoading(true);
      try {
        const data = await officeLearningApi.status(controller.signal);
        if (controller.signal.aborted) return;
        scanning.current = data.roots.some(
          (root) => root.status === 'pending' || root.status === 'scanning',
        );
        setStatus(data);
        setError('');
        setStatusEpoch((current) => current + 1);
      } catch (failure) {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : '无法查看飞书授权状态。');
      } finally {
        if (!controller.signal.aborted) {
          if (isInitial) setLoading(false);
          if (trackScans && scanning.current) next = setTimeout(() => void load(false), 12_000);
        }
      }
    }
    void load(true);
    return () => {
      controller.abort();
      clearTimeout(next);
    };
  }, [revision, trackScans]);

  function refresh() {
    setError('');
    setLoading(true);
    setRevision((current) => current + 1);
  }

  return { status, error, loading, statusEpoch, refresh };
}
