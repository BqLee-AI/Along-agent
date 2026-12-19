import { describe, expect, it, mock } from 'bun:test';
import { act, createElement } from 'react';
import { withTestDom } from './helpers/dom';

mock.module('next/navigation', () => ({
  useRouter: () => ({
    push: () => {},
    refresh: () => {},
    replace: () => {},
  }),
}));

const ownerId = '11111111-1111-4111-8111-111111111111';

describe('AccountOverview nested panel dialog behavior', () => {
  it('opens subsections in a floating panel dialog without route navigation and supports deep-link initialSection', async () => {
    const actor = {
      user: { id: ownerId, display_name: 'Tester', avatar: null },
      csrf_token: 'csrf-overview',
      confirmed_timezone: 'Asia/Shanghai',
    };
    const account = {
      user: { id: ownerId, display_name: 'Tester' },
      account_status: 'active' as const,
      installation_admin: true,
      contact: { state: 'unbound' as const, masked_email: null, verified_at: null },
      pending_contact: null,
      workspace: { state: 'available' as const, count: 1 },
    };
    const workspaces = [
      {
        workspace_id: 'ws-docs',
        label: '项目资料',
        readable_paths: ['memo.txt'],
        writable_paths: ['memo.txt'],
      },
    ];

    await withTestDom({ url: 'http://web.test/account?section=workspace' }, async ({ dom }) => {
      const { AccountOverview } = await import('../src/features/account/view/account-overview');
      const { container } = await dom.mount(
        createElement(AccountOverview, {
          actor,
          account,
          workspaces,
          canSignOut: true,
          initialSection: 'workspace',
        }),
      );

      // Flush post-mount effect that opens deep-linked nested dialogs cleanly.
      await act(async () => {});
      const workspaceDialog = document.body.querySelector('[data-testid="account-section-dialog"]');
      expect(workspaceDialog?.textContent).toContain('工作区登记');
      expect(workspaceDialog?.textContent).toContain('项目资料');

      // Closing clears the section query param and returns cleanly to overview.
      const closeBtn = document.body.querySelector<HTMLButtonElement>(
        'button[aria-label="关闭工作区登记"]',
      )!;
      await act(async () => {
        closeBtn.click();
      });
      expect(document.body.querySelector('[data-testid="account-section-dialog"]')).toBeNull();
      expect(window.location.search).toBe('');

      // Clicking a subsection opens its dialog in-place without leaving /account.
      const profileTile = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('个人资料'),
      )!;
      await act(async () => {
        profileTile.click();
      });
      const profileDialog = document.body.querySelector('[data-testid="account-section-dialog"]');
      expect(profileDialog?.textContent).toContain('个人资料');
      expect(profileDialog?.querySelector('#account-display-name')).not.toBeNull();
      expect(window.location.pathname).toBe('/account');
    });
  });
});
