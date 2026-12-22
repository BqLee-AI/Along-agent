'use client';

import { ArrowUpRight, FolderKanban, Paperclip } from 'lucide-react';
import { OfficeMaterials } from '@/features/conversations/view/office-materials';
import { CloudWorkspacesPanel } from '@/features/materials/view/cloud-workspaces-panel';
import { PageHeading } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';

export default function MaterialsPage() {
  return (
    <div className="along-stagger w-full min-w-0 max-w-3xl space-y-7 pb-4 [overflow-wrap:anywhere]">
      <PageHeading
        title="资料"
        description="管理云端工作区文件与本地办公工具，助理仅在授权范围内读写"
        actions={
          <>
            <Link
              href="/account?section=workspace"
              className="along-control inline-flex h-8 items-center gap-1.5 rounded-full border border-separator bg-surface px-3 text-xs font-medium text-secondary-foreground hover:border-brand/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <FolderKanban className="size-3.5 text-brand-ink" aria-hidden="true" />
              本地工作区登记
              <ArrowUpRight className="size-3 text-muted-foreground" aria-hidden="true" />
            </Link>
            <Link
              href="/conversations?surface=chat"
              className="along-control inline-flex h-8 items-center gap-1.5 rounded-full border border-separator bg-surface px-3 text-xs font-medium text-secondary-foreground hover:border-brand/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            >
              <Paperclip className="size-3.5 text-brand-ink" aria-hidden="true" />
              对话附件
              <ArrowUpRight className="size-3 text-muted-foreground" aria-hidden="true" />
            </Link>
          </>
        }
      />
      <CloudWorkspacesPanel />
      <OfficeMaterials />
    </div>
  );
}
