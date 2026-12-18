'use client';

import { useEffect, useRef, useState } from 'react';
import {
  readAccountMemorySettings,
  saveAccountMemorySettings,
  type AccountMemorySettings,
} from '../model/account-memory';

export function useMemoryAuthorization(onSaved: () => void) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<AccountMemorySettings | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [revision, setRevision] = useState(0);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  // Load current learning authorization on mount (for honest overview status) and refresh whenever
  // the settings dialog opens or retries.
  useEffect(() => {
    const abort = new AbortController();
    void readAccountMemorySettings(abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) {
          setSettings(value);
          setReadError(null);
        }
      },
      () => {
        if (!abort.signal.aborted) setReadError('暂时无法读取学习授权。');
      },
    );
    return () => abort.abort();
  }, [open, revision]);

  function toggle() {
    if (request.current) return;
    const nextOpen = !open;
    setOpen(nextOpen);
    if (nextOpen) setSettings(null);
    setReadError(null);
    setSaveError(null);
    setSaved(false);
  }

  function retry() {
    setReadError(null);
    setRevision((current) => current + 1);
  }

  async function save(input: Parameters<typeof saveAccountMemorySettings>[0]) {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    setSaved(false);
    setSaveError(null);
    try {
      const result = await saveAccountMemorySettings(input, abort.signal);
      if (abort.signal.aborted) return;
      setSettings(result);
      setSaved(true);
      onSaved();
    } catch (failure) {
      if (!abort.signal.aborted)
        setSaveError(failure instanceof Error ? failure.message : '未确认保存结果。');
    } finally {
      request.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  return { open, settings, readError, saveError, busy, saved, toggle, retry, save };
}
