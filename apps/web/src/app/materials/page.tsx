'use client';

import { OfficeMaterials } from '@/features/conversations/view/office-materials';
import Link from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import { FolderOpen, Paperclip } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';

export default function MaterialsPage() {
  return (
    <div className="min-w-0 space-y-5">
      <PageHeading title="资料" description="查看聊天附件和目录登记，或处理纪要与任务表。" />
      <ul className="along-settings-surface divide-y divide-separator">
        <li className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted">
              <Paperclip className="size-4" aria-hidden="true" />
            </span>
            <h2 className="type-title-sm">聊天附件</h2>
          </div>
          <Button
            render={<Link href="/conversations?surface=chat" />}
            nativeButton={false}
            role="link"
            color="default"
            variant="clear"
          >
            去聊天
          </Button>
        </li>
        <li className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted">
              <FolderOpen className="size-4" aria-hidden="true" />
            </span>
            <h2 className="type-title-sm">工作区登记</h2>
          </div>
          <Button
            render={<Link href="/account?section=workspace" />}
            nativeButton={false}
            role="link"
            variant="clear"
            color="default"
          >
            查看登记
          </Button>
        </li>
      </ul>
      <OfficeMaterials />
    </div>
  );
}
