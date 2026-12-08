'use client';

import { useEffect, useState } from 'react';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';

export function useBrowserEnabled(check = true): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!check) return;
    const controller = new AbortController();
    async function read() {
      try {
        const me = MeSchema.parse(
          await readEnvelope(
            await api.api.v1.me.get({
              fetch: { signal: controller.signal },
            }),
          ),
        );
        if (!controller.signal.aborted) setEnabled(me.interactive_browser_enabled === true);
      } catch {
        if (!controller.signal.aborted) setEnabled(false);
      }
    }
    void read();
    return () => controller.abort();
  }, [check]);
  return check && enabled;
}
