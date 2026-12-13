import { expect, test } from 'bun:test';
import { feishuClient, scopes } from '../src/features/office-connectors/learning/feishu.js';
import { sources } from '../src/features/office-connectors/learning/sources.js';

const config = {
  appId: 'cli_office_fixture',
  secret: 'synthetic-secret',
  key: Buffer.alloc(32),
  origin: 'http://localhost:3000',
};

test('all user-token flows reject scopes belonging to a different purpose', async () => {
  const client = feishuClient(config, async () =>
    Response.json({
      code: 0,
      access_token: 'synthetic-access',
      refresh_token: 'synthetic-refresh',
      expires_in: 7_200,
      refresh_token_expires_in: 604_800,
      scope: [...scopes.documents, 'calendar:calendar:readonly'].join(' '),
    }),
  );
  await expect(client.exchange('documents', 'fixture', 'proof')).rejects.toMatchObject({
    reason: 'permission_denied',
  });
  await expect(client.refresh('documents', 'fixture')).rejects.toMatchObject({
    reason: 'permission_denied',
  });
  await expect(client.pollDevice('documents', 'fixture')).resolves.toEqual({
    status: 'permission_denied',
  });
});

test('typed Feishu errors win over gateway status, with HTTP fallback for non-JSON', async () => {
  let respond = () => Response.json({ code: 99991679 }, { status: 403 });
  const client = feishuClient(config, async () => respond());
  const remote = sources(client);
  await expect(client.pollDevice('documents', 'fixture')).resolves.toEqual({
    status: 'permission_denied',
  });
  await expect(client.refresh('documents', 'fixture')).rejects.toMatchObject({
    reason: 'missing_scope',
  });
  respond = () => Response.json({ code: 99991668 }, { status: 403 });
  await expect(remote.revision('fixture', 'doc')).rejects.toMatchObject({ reason: 'reconnect' });
  respond = () => new Response('not JSON', { status: 404 });
  await expect(remote.revision('fixture', 'doc')).rejects.toMatchObject({ reason: 'not_found' });
  await expect(client.refresh('documents', 'fixture')).rejects.toMatchObject({
    reason: 'temporary_failure',
  });
});

test('text-free Docx pagination stops at the page budget, without inventing an empty document', async () => {
  let pages = 0;
  const remote = sources(
    feishuClient(config, async () =>
      Response.json({
        code: 0,
        data: { items: [], has_more: true, page_token: String(++pages) },
      }),
    ),
  );
  await expect(remote.blocks('fixture', 'doc')).rejects.toMatchObject({ reason: 'too_large' });
  expect(pages).toBe(120);
});
