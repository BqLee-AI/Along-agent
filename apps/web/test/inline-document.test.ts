import { afterEach, describe, expect, it } from 'bun:test';
import { createElement } from 'react';
import {
  DocumentApprovalDetailSchema,
  type DocumentApprovalDetail,
  type RunView,
} from '@along/contracts';
import { matchesFrozenDocumentApproval } from '../src/features/approvals/model/document-loop';
import {
  confirmInlineDocument,
  inlineDocumentWaiting,
  readInlineDocument,
} from '../src/features/approvals/model/inline-document';
import DocumentApproval from '../src/features/approvals/view/document-approval';
import { clickButtonByText, withTestDom } from './helpers/dom';

const id = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const detail = DocumentApprovalDetailSchema.parse({
  kind: 'document_replace',
  approval_id: id,
  run_id: runId,
  conversation_id: id,
  workspace_id: 'managed-copy',
  relative_path: '资料/原文.md',
  base_read_invocation_id: id,
  base_version: 'a'.repeat(64),
  new_version: 'b'.repeat(64),
  exact_new_content: '新正文\r\n',
  presentation_version: 'document_replace.v1',
  presentation_hash: 'c'.repeat(64),
  preview: { before: '旧正文\n', after: '新正文\n', body: '\r\n 冻结正文\t\n' },
  replaces_approval_id: null,
  state: 'pending',
  apply_invocation_id: null,
  effect: {
    status: 'not_started',
    apply_invocation_id: null,
    read_invocation_id: null,
    successor_approval_id: null,
  },
});
const run: RunView = {
  run_id: runId,
  conversation_id: id,
  execution: 'harness',
  model_selection: { state: 'legacy_unavailable' },
  status: 'suspended_approval',
  attempt_id: id,
  attempt_no: 1,
  authorization_revision: 'delegation/1',
  can_resume: false,
  waiting: { checkpoint_id: id, invocation_id: id, approval_id: id, approval_kind: 'document' },
};
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const envelope = (data: unknown) =>
  Response.json({ code: 0, msg: 'ok', request_id: 'document-inline', data });
const signal = () => new AbortController().signal;

describe('frozen document approval comparison', () => {
  it('accepts matching frozen content with a new decision, action eligibility and file effect', () => {
    expect(
      matchesFrozenDocumentApproval(detail, {
        ...detail,
        preview: { ...detail.preview },
        state: 'approved',
        can_confirm: false,
        effect: { ...detail.effect, status: 'reserved', apply_invocation_id: id },
      }),
    ).toBe(true);
  });

  const changes = [
    ['approval', { approval_id: runId }],
    ['conversation', { conversation_id: runId }],
    ['run', { run_id: id }],
    ['workspace', { workspace_id: 'other-workspace' }],
    ['relative path', { relative_path: '资料/另一份.md' }],
    ['base version', { base_version: detail.new_version }],
    ['new version', { new_version: detail.base_version }],
    ['presentation hash', { presentation_hash: detail.base_version }],
    ['preview body', { preview: { ...detail.preview, body: detail.preview.body.trim() } }],
    ['preview before', { preview: { ...detail.preview, before: '旧正文\r\n' } }],
    ['preview after', { preview: { ...detail.preview, after: '新正文\r\n' } }],
    ['exact new content', { exact_new_content: '新正文\n' }],
  ] satisfies [string, Partial<DocumentApprovalDetail>][];

  it.each(changes)('rejects a change to %s', (_name, change) => {
    expect(matchesFrozenDocumentApproval(detail, { ...detail, ...change })).toBe(false);
  });
});

describe('inline delegated document authorization', () => {
  it('only accepts the same delegated document waiting point', () => {
    expect(inlineDocumentWaiting(run, id)).toBe(true);
    expect(inlineDocumentWaiting({ ...run, authorization_revision: undefined }, id)).toBe(false);
    expect(inlineDocumentWaiting({ ...run, status: 'done' }, id)).toBe(false);
    expect(inlineDocumentWaiting(run, runId)).toBe(false);
  });
  it('reading remains GET only, including an already authorized decision', async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      methods.push(init?.method ?? 'GET');
      return envelope({ ...detail, state: 'approved' });
    }) as typeof fetch;
    expect((await readInlineDocument(detail, signal())).state).toBe('approved');
    expect(methods).toEqual(['GET']);
  });
  it('submits the original exact frozen body with a stable key only after reading', async () => {
    const calls: { method: string; body: unknown }[] = [];
    globalThis.fetch = (async (_url, init) => {
      calls.push({
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return init?.method === 'POST'
        ? envelope({ approval_id: id, status: 'approved', duplicate: false })
        : envelope(detail);
    }) as typeof fetch;
    await confirmInlineDocument({ initial: detail, run, csrf: 'csrf', signal: signal() });
    expect(calls).toEqual([
      { method: 'GET', body: null },
      {
        method: 'POST',
        body: {
          presentation_hash: detail.presentation_hash,
          seen_content: detail.preview.body,
          idempotency_key: id,
        },
      },
    ]);
  });
  it.each([
    ['changed preview', { ...detail, preview: { ...detail.preview, body: 'changed' } }],
    ['wrong approval', { ...detail, approval_id: runId }],
    ['rejected decision', { ...detail, state: 'rejected' }],
  ])('never posts for a %s', async (_name, readDetail) => {
    const methods: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      methods.push(init?.method ?? 'GET');
      return envelope(readDetail);
    }) as typeof fetch;
    await expect(
      confirmInlineDocument({ initial: detail, run, csrf: null, signal: signal() }),
    ).rejects.toThrow();
    expect(methods).toEqual(['GET']);
  });
  it('reads an already approved decision without posting again, and rejects a different run', async () => {
    const methods: string[] = [];
    globalThis.fetch = (async (_url, init) => {
      methods.push(init?.method ?? 'GET');
      return envelope({ ...detail, state: 'approved' });
    }) as typeof fetch;
    expect(
      (await confirmInlineDocument({ initial: detail, run, csrf: null, signal: signal() })).state,
    ).toBe('approved');
    await expect(
      confirmInlineDocument({
        initial: detail,
        run: { ...run, run_id: id },
        csrf: null,
        signal: signal(),
      }),
    ).rejects.toThrow();
    expect(methods).toEqual(['GET']);
  });
});

describe('standalone document authorization', () => {
  const me = {
    user: { id, display_name: 'Owner' },
    csrf_token: 'csrf-token',
    confirmed_timezone: 'Asia/Shanghai',
  };
  const url = `https://along.example/document-approvals/${id}`;
  const confirm = '批准此版本（仅授权）';
  const reject = '拒绝本次修改';
  const readDecision = '重新读取授权决议';

  it('blocks both decisions after rereading the wrong approval', async () => {
    const requests: string[] = [];
    await withTestDom(
      {
        url,
        fetch: async (input, init) => {
          requests.push(`${init?.method ?? 'GET'} ${input}`);
          return envelope({ ...detail, approval_id: runId });
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(
          createElement(DocumentApproval, { detail, me, identityError: null }),
        );
        await clickButtonByText(container, readDecision);
        expect(container.textContent).toContain('读取的冻结版本与原批准不一致');
        await clickButtonByText(container, confirm);
        await clickButtonByText(container, reject);
        expect(requests).toEqual([`GET /api/v1/document-approvals/${id}`]);
      },
    );
  });
});
