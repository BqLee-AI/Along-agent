'use client';

import { useCallback, useEffect, useMemo } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { WorkspaceSummary } from '@along/contracts';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import type { TaskIntent } from '../model/task';
import { readWorkspaceRegistration } from '../model/workspace-registration';

const emptyWorkspaces: WorkspaceSummary[] = [];

export function useWorkspaceRegistration(
  intent: TaskIntent,
  setWorkspaceId: Dispatch<SetStateAction<string>>,
  workspaceIds: readonly string[],
) {
  const query = useAppQuery({
    queryKey: queryKeys.workspaces,
    queryFn: ({ signal }) => readWorkspaceRegistration(signal),
    enabled: intent === 'document',
  });

  const workspaces = useMemo(
    () => query.data?.filter((item) => workspaceIds.includes(item.workspace_id)) ?? emptyWorkspaces,
    [query.data, workspaceIds],
  );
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
    // A failed registration read cannot revoke a selection, but a removed Bot grant can.
    setWorkspaceId((id) =>
      (
        query.isSuccess
          ? workspaces.some((item) => item.workspace_id === id)
          : workspaceIds.includes(id)
      )
        ? id
        : '',
    );
  }, [query.isSuccess, setWorkspaceId, workspaceIds, workspaces]);

  const readWorkspaces = useCallback(async () => {
    await query.refetch();
  }, [query.refetch]);

  return { workspaces, workspaceState, workspaceError, readWorkspaces };
}
