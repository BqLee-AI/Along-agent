'use client';

import { useCallback, useEffect } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { WorkspaceSummary } from '@along/contracts';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import type { TaskIntent } from '../model/task';
import { readWorkspaceRegistration } from '../model/workspace-registration';

const emptyWorkspaces: WorkspaceSummary[] = [];

export function useWorkspaceRegistration(
  intent: TaskIntent,
  setWorkspaceId: Dispatch<SetStateAction<string>>,
) {
  const query = useAppQuery({
    queryKey: queryKeys.workspaces,
    queryFn: ({ signal }) => readWorkspaceRegistration(signal),
    enabled: intent === 'document',
  });

  const workspaces = query.data ?? emptyWorkspaces;
  const workspaceState: 'loading' | 'ready' | 'error' = query.isError
    ? 'error'
    : query.isSuccess
      ? 'ready'
      : 'loading';
  const workspaceError = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : '资料登记读取失败。'
    : null;

  useEffect(() => {
    if (!query.data) return;
    setWorkspaceId((id) => (query.data.some((item) => item.workspace_id === id) ? id : ''));
  }, [query.data, setWorkspaceId]);

  const readWorkspaces = useCallback(async () => {
    await query.refetch();
  }, [query.refetch]);

  return { workspaces, workspaceState, workspaceError, readWorkspaces };
}
