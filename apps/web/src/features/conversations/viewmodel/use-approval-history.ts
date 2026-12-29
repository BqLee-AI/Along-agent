'use client';

import { useCallback } from 'react';
import { ApprovalDetailSchema } from '@along/contracts';
import type { ApprovalDetail } from '@along/contracts';
import { TaskDetailSchema } from '@/features/reminders/model/types';
import type { TaskDetail } from '@/features/reminders/model/types';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { useHistoryPage } from '@/shared/http/use-page';

export function useTaskHistoryResult(taskId: string) {
  const loader = useCallback(
    async (_cursor: string | null, signal: AbortSignal) => {
      const detail = TaskDetailSchema.parse(
        await readEnvelope(
          await api.api.v1.tasks({ id: encodeURIComponent(taskId) }).get({ fetch: { signal } }),
        ),
      );
      if (detail.task_id !== taskId) throw new Error('提醒结果引用不匹配；未确认结果。');
      return { items: [detail], nextCursor: null };
    },
    [taskId],
  );
  const { state, read } = useHistoryPage<TaskDetail>(`task:${taskId}`, loader);
  return { state, read, task: state.items[0] };
}

export function useApprovalHistory(approvalId: string) {
  const loader = useCallback(
    async (_cursor: string | null, signal: AbortSignal) => {
      const detail = ApprovalDetailSchema.parse(
        await readEnvelope(
          await api.api.v1
            .approvals({ id: encodeURIComponent(approvalId) })
            .get({ fetch: { signal } }),
        ),
      );
      if (detail.approval_id !== approvalId) throw new Error('批准引用不匹配；未确认结果。');
      return { items: [detail], nextCursor: null };
    },
    [approvalId],
  );
  const { state, read } = useHistoryPage<ApprovalDetail>(`task:${approvalId}`, loader);
  return { state, read, detail: state.items[0] };
}
