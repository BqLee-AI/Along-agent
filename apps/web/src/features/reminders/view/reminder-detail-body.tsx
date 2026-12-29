'use client';

import { Button } from '@lorelum/lumen-ui/components/button';
import type { ApiResult } from '@/shared/http/result';
import type { Me } from '@/shared/session/identity';
import type { TaskDetail } from '../model/types';
import { useReminderDetail } from '../viewmodel/use-reminder-detail';
import { ResourceError } from './resource-ui';
import { TaskContent } from './task-content';

export function ReminderDetailBody({
  taskId,
  initialDetail,
  meResult,
  returnTo,
}: {
  taskId: string;
  initialDetail: ApiResult<TaskDetail>;
  meResult: ApiResult<Me>;
  returnTo: string;
}) {
  const controller = useReminderDetail(taskId, { detail: initialDetail, me: meResult });
  const { task, failure, busy, recover } = controller;
  if (task) return <TaskContent controller={controller} />;
  return (
    <div className="min-w-0 space-y-4" aria-busy={Boolean(busy)}>
      {failure ? (
        <ResourceError error={failure.error} returnTo={returnTo}>
          <Button
            variant="glass"
            color="default"
            disabled={Boolean(busy)}
            onClick={() => void recover()}
          >
            {busy ? '正在读取…' : '重新读取此任务详情'}
          </Button>
        </ResourceError>
      ) : null}
    </div>
  );
}
