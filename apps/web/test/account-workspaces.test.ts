import { expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { withTestDom } from './helpers/dom';
import { errorEnvelope } from './helpers/envelopes';

it('opens the workspace dialog with only legacy and explicit local registrations', async () => {
  await withTestDom(
    {
      url: 'http://web.test/account?section=workspace',
      fetch: () => errorEnvelope(503, 'NOT_READY'),
    },
    async ({ dom }) => {
      // The dialog primitives check for a document when the module first loads.
      const { AccountOverview } = await import('../src/features/account/view/account-overview');
      const paths = { readable_paths: ['docs'], writable_paths: [] };
      const { container } = await dom.mount(
        createElement(AccountOverview, {
          actor: {
            user: { id: '11111111-1111-4111-8111-111111111111', display_name: 'Owner' },
            csrf_token: null,
            confirmed_timezone: null,
          },
          account: null,
          canSignOut: false,
          initialSection: 'workspace',
          workspaces: [
            { ...paths, workspace_id: 'ws-legacy', label: '旧资料' },
            { ...paths, workspace_id: 'ws-local', label: '本机资料', source: 'local' },
            { ...paths, workspace_id: 'ws-cloud', label: '云端资料', source: 'cloud' },
          ],
        }),
      );
      expect(container.textContent).toContain('已授权 2 个受管目录');
      const dialog = document.querySelector('[role="dialog"]')!;
      const rows = [...dialog.querySelectorAll('#workspace-registration li')];
      expect(rows.map((row) => row.querySelector('p')?.textContent)).toEqual([
        '旧资料',
        '本机资料',
      ]);
      expect(dialog.textContent).not.toContain('云端资料');
      expect(dialog.querySelector('a[href="/materials"]')).not.toBeNull();

      const close = dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭工作区登记"]')!;
      expect(close.disabled).toBe(false);
      await act(async () => close.click());
      expect(window.location.search).toBe('');
      expect(document.getElementById('workspace-registration')).toBeNull();
    },
  );
});
