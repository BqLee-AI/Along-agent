'use client';

import { useContext } from 'react';
import { useRouter } from 'next/navigation';
import { ListFilter } from 'lucide-react';
import { Select } from '@lorelum/lumen-ui/components/select';
import { taskStates, taskStateLabel } from '../model/data';
import type { TaskFilter } from '../model/data';
import { WorkspaceNavigationContext } from '@/shell/viewmodel/workspace-navigation-context';

export function TaskStatusFilter({ status }: { status: TaskFilter }) {
  const router = useRouter();
  const workspaceHref = useContext(WorkspaceNavigationContext);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <ListFilter className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span id="task-status-label" className="shrink-0 text-sm text-muted-foreground">
        状态
      </span>
      <Select
        value={status}
        items={taskStates.map((value) => ({ value, label: taskStateLabel(value) }))}
        onValueChange={(value) => {
          if (!value || value === status) return;
          const href = `/tasks?${new URLSearchParams({ status: value })}`;
          router.push(workspaceHref?.(href) ?? href, { scroll: false });
        }}
      >
        <Select.Trigger aria-labelledby="task-status-label" className="min-w-0" variant="glass">
          <Select.Value />
        </Select.Trigger>
        <Select.Content>
          {taskStates.map((value) => (
            <Select.Item key={value} value={value}>
              {taskStateLabel(value)}
            </Select.Item>
          ))}
        </Select.Content>
      </Select>
    </div>
  );
}
