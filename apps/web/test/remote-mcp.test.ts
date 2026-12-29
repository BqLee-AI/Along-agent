import { expect, it } from 'bun:test';
import { createElement } from 'react';
import { PLAN_CATALOG, type McpServerView } from '@along/contracts';
import {
  actOnMcpServer,
  currentMcpSnapshot,
  mcpErrorMessage,
  readMcpServer,
  readMcpServers,
  registerMcpServer,
  updateMcpServer,
} from '../src/features/capabilities/model/remote-mcp';
import { useMcpServers } from '../src/features/capabilities/viewmodel/use-mcp-servers';
import { createBrowserApi } from '../src/shared/http/eden';
import { AppQueryProvider } from '../src/shared/http/query-client';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, meEnvelope, okEnvelope } from './helpers/envelopes';

const id = '11111111-1111-4111-8111-111111111111';
const snapshotId = '22222222-2222-4222-8222-222222222222';
const date = '2026-11-26T12:00:00.000Z';
const secret = 'fixture-only-credential';
const server: McpServerView = {
  id,
  slug: 'fixtures',
  display_name: 'Fixture',
  endpoint_url: 'https://example.test/mcp',
  auth_kind: 'bearer',
  auth_header_name: 'authorization',
  has_credential: true,
  status: 'active',
  revision: 2,
  grant_revision: 1,
  latest_catalog_revision: 0,
  last_synced_at: null,
  last_sync_error_code: null,
  created_at: date,
  updated_at: date,
  latest_snapshot: null,
};
const snapshot = {
  id: snapshotId,
  server_id: id,
  catalog_revision: 1,
  grant_revision: 1,
  catalog_sha256: '1'.repeat(64),
  synced_at: date,
  tools: [],
};
const synced = {
  ...server,
  revision: 3,
  latest_catalog_revision: 1,
  last_synced_at: date,
  latest_snapshot: snapshot,
};
const ok = (data: unknown) => okEnvelope(data, { requestId: 'mcp-web' });

it('discards a new service draft and its credential if the write-time session no longer owns it', async () => {
  let signedIn = true;
  const requests: string[] = [];
  await withTestDom(
    {
      fetch: async (input, init) => {
        const path = String(input);
        if (path.endsWith('/entitlements')) return ok({ limits: PLAN_CATALOG.free });
        if (path === '/api/v1/mcp-servers' && init?.method === 'GET') return ok({ items: [] });
        requests.push(`${init?.method} ${path}`);
        if (path === '/api/v1/me')
          return meEnvelope({ id: signedIn ? id : snapshotId, csrfToken: 'current-csrf' });
        throw new Error('Unexpected mutation');
      },
    },
    async ({ dom }) => {
      function Editor() {
        const vm = useMcpServers();
        return createElement(
          'div',
          null,
          createElement(
            'button',
            { onClick: vm.openCreateDialog, disabled: !vm.canOpenCreate },
            'Open',
          ),
          vm.dialogOpen &&
            createElement(
              'button',
              {
                onClick() {
                  vm.patchDraft({
                    slug: server.slug,
                    display_name: server.display_name,
                    endpoint_url: server.endpoint_url,
                  });
                  vm.changeAuthKind('bearer');
                  vm.setCredential(secret);
                },
              },
              'Fill',
            ),
          vm.dialogOpen && createElement('button', { onClick: vm.submitDraft }, 'Submit'),
          createElement('output', null, JSON.stringify([vm.draft, vm.credential])),
          vm.error && createElement('p', { role: 'alert' }, vm.error),
        );
      }
      const { container } = await dom.mount(
        createElement(AppQueryProvider, { ownerId: id }, createElement(Editor)),
      );
      const initial = container.querySelector('output')?.textContent;
      await clickButtonByText(container, 'Open');
      await clickButtonByText(container, 'Fill');
      expect(container.querySelector('output')?.textContent).toContain(secret);
      signedIn = false;
      await clickButtonByText(container, 'Submit');

      expect(requests).toEqual(['GET /api/v1/me', 'GET /api/v1/me']);
      expect(container.textContent).not.toContain('Submit');
      expect(container.querySelector('output')?.textContent).toBe(initial);
      expect(container.querySelector('button')?.disabled).toBe(true);
      expect(container.querySelector('[role=alert]')?.textContent).toContain(
        '请刷新页面后重新添加服务',
      );
    },
  );
});

it('uses signed same-origin routes and revisions for all MCP writes without returning credentials', async () => {
  const requests: string[] = [];
  const client = createBrowserApi(async (request, init) => {
    const path = String(request);
    requests.push(`${init?.method} ${path}`);
    expect(init?.credentials).toBe('same-origin');
    if (path === '/api/v1/me')
      return ok({
        user: { id, display_name: 'Owner' },
        csrf_token: 'csrf',
        confirmed_timezone: null,
      });
    if (init?.method === 'GET') return ok(path.endsWith(id) ? server : { items: [server] });
    expect(new Headers(init?.headers).get('x-csrf-token')).toBe('csrf');
    const body = JSON.parse(String(init?.body));
    if (path === '/api/v1/mcp-servers') {
      expect(body.credential).toBe(secret);
      return ok(server);
    }
    expect(body.expected_revision).toBe(path.endsWith('/sync') ? 2 : path.endsWith(id) ? 2 : 3);
    if (path.endsWith(id)) {
      expect(body).toEqual({
        expected_revision: 2,
        display_name: 'Renamed',
        credential: { action: 'keep' },
      });
      return ok({ ...server, display_name: 'Renamed' });
    }
    if (path.endsWith('/sync')) return ok({ server: synced, snapshot });
    if (path.endsWith('/delete')) return ok({ deleted: true });
    return ok({ ...synced, status: path.endsWith('/enable') ? 'active' : 'disabled' });
  });
  const signal = new AbortController().signal;
  expect((await readMcpServers(null, signal, client)).items).toEqual([server]);
  expect(await readMcpServer(id, signal, client)).toEqual(server);
  const registered = await registerMcpServer(
    {
      slug: server.slug,
      display_name: server.display_name,
      endpoint_url: server.endpoint_url,
      auth_kind: 'bearer',
      credential: secret,
    },
    id,
    signal,
    client,
  );
  expect(registered.has_credential).toBe(true);
  expect(JSON.stringify(registered)).not.toContain(secret);
  expect(
    (
      await updateMcpServer(
        id,
        { expected_revision: 2, display_name: 'Renamed', credential: { action: 'keep' } },
        signal,
        client,
      )
    ).display_name,
  ).toBe('Renamed');
  const current = await actOnMcpServer(server, 'sync', signal, client);
  expect(currentMcpSnapshot(current!)).toEqual(snapshot);
  const disabled = await actOnMcpServer(synced, 'disable', signal, client);
  expect(currentMcpSnapshot(disabled!)).toBeNull();
  expect((await actOnMcpServer(disabled!, 'enable', signal, client))?.status).toBe('active');
  expect(await actOnMcpServer(synced, 'delete', signal, client)).toBeNull();
  expect(requests.filter((request) => !request.includes('/me'))).toEqual([
    'GET /api/v1/mcp-servers',
    `GET /api/v1/mcp-servers/${id}`,
    'POST /api/v1/mcp-servers',
    `PATCH /api/v1/mcp-servers/${id}`,
    ...['sync', 'disable', 'enable', 'delete'].map(
      (action) => `POST /api/v1/mcp-servers/${id}/actions/${action}`,
    ),
  ]);
});

it('never surfaces submitted credential text in a conflict error and rejects stale snapshot grants', async () => {
  const client = createBrowserApi(async (request) =>
    String(request) === '/api/v1/me'
      ? ok({ user: { id, display_name: 'Owner' }, csrf_token: 'csrf', confirmed_timezone: null })
      : errorEnvelope(409, 'STATE_CONFLICT', secret, { msg: secret, requestId: 'mcp-web' }),
  );
  const error = await updateMcpServer(
    id,
    { expected_revision: 1, credential: { action: 'replace', value: secret } },
    new AbortController().signal,
    client,
  ).catch(mcpErrorMessage);
  expect(error).toEqual('服务已变更，请读取最新版本后重试。草稿未提交。');
  expect(currentMcpSnapshot({ ...synced, grant_revision: 2 })).toBeNull();
  expect(currentMcpSnapshot({ ...synced, latest_catalog_revision: 2 })).toBeNull();
});
