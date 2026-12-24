import { afterEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createDomHarness } from './helpers/dom';
import { meEnvelope, okEnvelope } from './helpers/envelopes';

const ownerId = '11111111-1111-4111-8111-111111111111';
const connId = '22222222-2222-4222-8222-222222222222';
const rev1 = '33333333-3333-4333-8333-333333333333';
const writeRev = '44444444-4444-4444-8444-444444444444';
const writeGrantRev = '55555555-5555-4555-8555-555555555555';
const folderId = '66666666-6666-4666-8666-666666666666';

const dom = createDomHarness();
afterEach(async () => {
  await dom.cleanup();
});

describe('connector write management Web panels (B2 + D2)', () => {
  it('enforces D2 (no new Date / Date.now / toLocale* / Intl.DateTimeFormat) in new write panel modules', () => {
    const files = [
      '../src/features/capabilities/model/office-write.ts',
      '../src/features/capabilities/view/email-write-panel.tsx',
      '../src/features/capabilities/view/feishu-write-panel.tsx',
    ];
    for (const rel of files) {
      const content = readFileSync(resolve(import.meta.dir, rel), 'utf8');
      expect(content).not.toMatch(/\bnew\s+Date\b|\bDate\.now\b|\.toLocale|Intl\.DateTimeFormat/);
    }
  });

  it('distinguishes 停用读取, 撤销发信, and 断开整个连接 on EmailConnectionScreen', async () => {
    const page = dom.install({ url: 'http://web.test/connectors?app=email' });
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/me')) {
        return meEnvelope({ id: ownerId, csrfToken: 'csrf-1' });
      }
      if (url.endsWith('/api/v1/connectors/email')) {
        return okEnvelope({
          ownerId,
          items: [
            {
              id: connId,
              providerKind: 'imap',
              label: '工作邮箱',
              emailAddress: 'alice@example.com',
              imapHost: 'imap.example.com',
              imapPort: 993,
              tlsMode: 'imaps',
              hasCredential: true,
              folders: [{ id: folderId, name: 'INBOX', displayName: 'INBOX' }],
              lookbackDays: 7,
              maxMessagesPerRead: 20,
              status: 'connected',
              writeGrant: {
                connectionId: connId,
                purpose: 'email_send',
                senderAddress: 'alice@example.com',
                smtpHost: 'smtp.example.com',
                smtpPort: 465,
                tlsMode: 'smtps',
                hasCredential: true,
                status: 'connected',
                revision: writeRev,
                writeGrantRevision: writeGrantRev,
                lastVerifiedAt: '2026-12-24T06:00:00.000Z',
                lastErrorCode: null,
                updatedAt: '2026-12-24T06:00:00.000Z',
              },
              revision: rev1,
              lastVerifiedAt: '2026-12-24T06:00:00.000Z',
              lastErrorCode: null,
              updatedAt: '2026-12-24T06:00:00.000Z',
            },
          ],
        });
      }
      return okEnvelope({});
    }) as typeof fetch;

    try {
      const { EmailConnectionScreen } =
        await import('../src/features/capabilities/view/email-connection-screen');
      const container = page.document.createElement('div');
      page.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(EmailConnectionScreen));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const text = container.textContent ?? '';
      expect(text).toContain('停用读取');
      expect(text).toContain('撤销发信');
      expect(text).toContain('断开整个连接');
      expect(text).toContain('发信已启用');
      await act(async () => {
        root.unmount();
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('renders FeishuWritePanel isolated calendar_write and document_write sections from single atomic response (P2-05)', async () => {
    const page = dom.install({ url: 'http://web.test/connectors?app=feishu' });
    const prevFetch = globalThis.fetch;
    let meCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/me')) {
        meCalls += 1;
        return meEnvelope({ id: ownerId, csrfToken: 'csrf-feishu-1' });
      }
      if (url.endsWith('/api/v1/office/write')) {
        return okEnvelope({
          ownerId,
          configured: true,
          purposes: [
            {
              purpose: 'calendar_write',
              status: 'disconnected',
              connectionId: null,
              grantRevision: null,
              displayName: null,
              scopes: [],
              updatedAt: null,
            },
            {
              purpose: 'document_write',
              status: 'connected',
              connectionId: connId,
              grantRevision: writeGrantRev,
              displayName: 'Alice',
              scopes: ['offline_access', 'docx:document:write_only'],
              updatedAt: '2026-12-24T06:00:00.000Z',
            },
          ],
        });
      }
      return okEnvelope({});
    }) as typeof fetch;

    try {
      const { FeishuWritePanel } =
        await import('../src/features/capabilities/view/feishu-write-panel');
      const container = page.document.createElement('div');
      page.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(FeishuWritePanel));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const text = container.textContent ?? '';
      // Initial load must bind ownerId directly from /api/v1/office/write without a separate /me request.
      expect(meCalls).toBe(0);
      expect(text).toContain('外部写入授权（与学习/读取独立）');
      expect(text).toContain('日历写入授权');
      expect(text).toContain('文档写入授权');
      expect(text).toContain('不参与资料学习、记忆提取或主动读取');
      expect(text).toContain('撤销写授权');
      await act(async () => {
        root.unmount();
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('rejects FeishuWritePanel revoke when session switches to another owner (P2-05)', async () => {
    const page = dom.install({ url: 'http://web.test/connectors?app=feishu' });
    const prevFetch = globalThis.fetch;
    let activeOwner = ownerId;
    let disconnectCalls = 0;
    let meCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/v1/me')) {
        meCalls += 1;
        return meEnvelope({ id: activeOwner, csrfToken: `csrf-${activeOwner}` });
      }
      if (url.endsWith('/api/v1/office/write')) {
        return okEnvelope({
          ownerId,
          configured: true,
          purposes: [
            {
              purpose: 'calendar_write',
              status: 'disconnected',
              connectionId: null,
              grantRevision: null,
              displayName: null,
              scopes: [],
              updatedAt: null,
            },
            {
              purpose: 'document_write',
              status: 'connected',
              connectionId: connId,
              grantRevision: writeGrantRev,
              displayName: 'Alice',
              scopes: ['offline_access', 'docx:document:write_only'],
              updatedAt: '2026-12-24T06:00:00.000Z',
            },
          ],
        });
      }
      if (url.endsWith('/api/v1/office/write/disconnect')) {
        disconnectCalls += 1;
        return okEnvelope({});
      }
      return okEnvelope({});
    }) as typeof fetch;

    try {
      const { FeishuWritePanel } =
        await import('../src/features/capabilities/view/feishu-write-panel');
      const container = page.document.createElement('div');
      page.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => {
        root.render(createElement(FeishuWritePanel));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(meCalls).toBe(0);
      // Switch logged-in Along account in another tab; csrfForOwner must reject against bound ownerId.
      activeOwner = '99999999-9999-4999-8999-999999999999';
      const revokeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('撤销写授权'),
      );
      expect(revokeBtn).toBeTruthy();
      await act(async () => {
        revokeBtn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(meCalls).toBe(1);
      expect(disconnectCalls).toBe(0);
      expect(container.textContent).toContain('Along 登录账号已切换');
      expect(container.textContent).not.toContain('Alice');
      await act(async () => {
        root.unmount();
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
