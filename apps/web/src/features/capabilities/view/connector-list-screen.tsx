'use client';

import type { ReactNode } from 'react';
import Image from 'next/image';
import { FileText } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Card } from '@lorelum/lumen-ui/components/card';
import WorkspaceLink from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';

function ConnectorCard({ name, href, icon }: { name: string; href: string; icon: ReactNode }) {
  return (
    <Card variant="soft" className="flex-row items-center justify-between gap-3 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        {icon}
        <span className="text-sm font-medium">{name}</span>
      </div>
      <Button
        render={<WorkspaceLink href={href} />}
        nativeButton={false}
        role="link"
        variant="glass"
        size="sm"
        aria-label={`连接${name}`}
      >
        连接
      </Button>
    </Card>
  );
}

export function ConnectorListScreen() {
  return (
    <div className="w-full min-w-0">
      <PageHeading title="连接应用" />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),13rem))] gap-3">
        <ConnectorCard
          name="飞书"
          href="/connectors?app=feishu"
          icon={<Image src="/feishu.png" alt="" width={32} height={32} unoptimized />}
        />
        <ConnectorCard
          name="腾讯文档"
          href="/connectors?app=tencent-docs"
          icon={
            <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-foreground">
              <FileText className="size-4" aria-hidden="true" />
            </span>
          }
        />
      </div>
    </div>
  );
}
