'use client';

import { useEffect, useRef, useState } from 'react';
import { officeLearningApi, type OfficeStatus } from '../model/office-learning';

export function useOfficeLearningStatus(trackScans = false) {
  const [status, setStatus] = useState<OfficeStatus>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const scanning = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await officeLearningApi.status(controller.signal);
        if (controller.signal.aborted) return;
        scanning.current = data.roots.some(
          (root) => root.status === 'pending' || root.status === 'scanning',
        );
        setStatus(data);
        setError('');
      } catch (failure) {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : '无法查看飞书授权状态。');
      } finally {
        if (!controller.signal.aborted && trackScans && scanning.current)
          next = setTimeout(() => void load(), 12_000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(next);
    };
  }, [revision, trackScans]);

  function refresh() {
    setError('');
    setRevision((current) => current + 1);
  }

  return { status, error, refresh };
}
