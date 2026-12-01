'use client';

import type { ReactNode } from 'react';
import { Accordion } from '@lorelum/lumen-ui/components/accordion';

export function AccountLoginHelp({ children }: { children: ReactNode }) {
  return (
    <Accordion variant="plain">
      <Accordion.Item value="help">
        <Accordion.Header>
          <Accordion.Trigger className="min-h-11">登录帮助</Accordion.Trigger>
        </Accordion.Header>
        <Accordion.Panel>
          <div className="space-y-3 pb-3 text-sm leading-6 text-muted-foreground">{children}</div>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  );
}
