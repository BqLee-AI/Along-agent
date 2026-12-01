'use client';

import { OfficeMaterials } from '@/features/conversations/view/office-materials';
import Link from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import { FolderOpen, Paperclip } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Card } from '@lorelum/lumen-ui/components/card';

export default function MaterialsPage() {
  return (
    <div className="min-w-0 space-y-5">
      <PageHeading title="资料" />
      <Card variant="soft" className="py-0">
        <Card.Content className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-secondary-foreground">
            <Paperclip className="size-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium">聊天附件</h2>
          </div>
          <Button
            render={<Link href="/conversations?surface=chat" />}
            nativeButton={false}
            role="link"
            color="default"
            variant="glass"
            size="sm"
          >
            去聊天
          </Button>
        </Card.Content>
      </Card>
      <Card variant="soft" className="py-0">
        <Card.Content className="flex flex-wrap items-center gap-3 px-4 py-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-secondary-foreground">
            <FolderOpen className="size-4" aria-hidden="true" />
          </div>
          <h2 className="min-w-0 flex-1 text-sm font-medium">工作区登记</h2>
          <Button
            render={<Link href="/account?section=workspace" />}
            nativeButton={false}
            role="link"
            variant="glass"
            color="default"
            size="sm"
          >
            查看登记
          </Button>
        </Card.Content>
      </Card>
      <OfficeMaterials />
    </div>
  );
}
