import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { ThreadEventSchema } from '@along/stream-protocol';
import { DocumentApprovalDetailSchema } from '@along/contracts';
import type { DocumentApprovalDetail, DocumentApprovalEffect } from '@along/contracts';
import {
  approvalHref,
  documentConfirmBody,
  documentEffectReadReducer,
} from '../src/features/approvals/model/document-loop';
import { inlineDocumentWaiting } from '../src/features/approvals/model/inline-document';
import DocumentApproval from '../src/features/approvals/view/DocumentApproval';
import type { DocumentEffectRead } from '../src/features/approvals/model/document-loop';
import type { RunView } from '@along/contracts';

const id = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';

describe('document loop browser consumers', () => {
  it('routes the existing approval event to the document page without changing task approvals', () => {
    const event = ThreadEventSchema.parse({
      protocol_version: 'v2',
      seq: 4,
      type: 'approval_required',
      request_id: 'document-consumer',
      payload: {
        conversation_id: id,
        run_id: runId,
        approval_id: id,
        card_id: `document-approval:${id}`,
        presentation_hash: 'c'.repeat(64),
      },
    });
    if (event.type !== 'approval_required') throw new Error('expected document approval event');
    expect(approvalHref(event.payload.approval_id, event.payload.card_id)).toBe(
      `/document-approvals/${id}`,
    );
    expect(approvalHref(id, 'task-card')).toBe(`/approvals/${id}`);
    expect(approvalHref(id, `document-approval:${runId}`)).toBe(`/approvals/${id}`);

    const baseWaitingRun: RunView = {
      run_id: runId,
      conversation_id: id,
      execution: 'harness',
      model_selection: {
        state: 'available',
        provider_id: id,
        provider_name: 'Model',
        model_id: 'gpt',
      },
      status: 'suspended_approval',
      attempt_id: id,
      attempt_no: 1,
      waiting: {
        checkpoint_id: id,
        invocation_id: id,
        approval_id: id,
        approval_kind: 'document',
      },
      authorization_revision: 'delegation/1',
      can_resume: false,
    };
    expect(inlineDocumentWaiting({ ...baseWaitingRun, can_authorize_waiting: true }, id)).toBe(
      true,
    );
    expect(inlineDocumentWaiting({ ...baseWaitingRun, can_authorize_waiting: false }, id)).toBe(
      false,
    );
  });
});

describe('exact document approval and independent effect reads', () => {
  const body = '\r\n  冻结正文\u00a0e\u0301\t\r\n末行空格  \n';
  const detail = DocumentApprovalDetailSchema.parse({
    kind: 'document_replace',
    approval_id: id,
    run_id: runId,
    conversation_id: id,
    workspace_id: 'managed-copy',
    relative_path: '资料/完整内容.md',
    base_read_invocation_id: id,
    base_version: 'a'.repeat(64),
    new_version: 'b'.repeat(64),
    exact_new_content: '  完整新正文\r\n',
    presentation_version: 'document_replace.v1',
    presentation_hash: 'c'.repeat(64),
    preview: { before: '旧正文\n', after: '新正文\n', body },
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

  it('submits only the frozen body without normalizing whitespace, Unicode or line endings', () => {
    const request = documentConfirmBody(detail, runId);
    const transmitted = JSON.parse(JSON.stringify(request));
    expect(new TextEncoder().encode(transmitted.seen_content)).toEqual(
      new TextEncoder().encode(body),
    );
    expect(transmitted).toEqual({
      presentation_hash: detail.presentation_hash,
      seen_content: body,
      idempotency_key: runId,
    });
    expect(transmitted.seen_content).not.toBe(detail.exact_new_content);
    expect(transmitted.seen_content).not.toBe(detail.preview.after);
    expect(documentConfirmBody(detail, runId)).toEqual(request);
  });

  it('does not manufacture not_started after an accepted decision followed by a failed effect GET', () => {
    let state: DocumentEffectRead = {
      value: detail.effect,
      reading: false,
      current: true,
      error: null,
    };
    state = documentEffectReadReducer(state, { type: 'invalidate' });
    state = documentEffectReadReducer(state, { type: 'start' });
    state = documentEffectReadReducer(state, { type: 'failure', message: 'HTTP 503' });
    expect(state.current).toBe(false);
    expect(state.error).toBe('HTTP 503');
    expect(state.value).toEqual(detail.effect);
    expect(state.reading).toBe(false);
  });

  it('keeps accepted effect evidence through failures and accepts only a subsequent successful read as current', () => {
    for (const status of [
      'reserved',
      'unknown',
      'failed',
      'conflict',
      'applied',
      'verified',
    ] as const) {
      const value: DocumentApprovalEffect = {
        ...detail.effect,
        status,
        apply_invocation_id: id,
        read_invocation_id: status === 'verified' ? runId : null,
      };
      let state: DocumentEffectRead = { value, current: true, reading: false, error: null };
      state = documentEffectReadReducer(state, { type: 'start' });
      state = documentEffectReadReducer(state, { type: 'failure', message: 'Connection lost' });
      expect(state.value).toEqual(value);
      expect(state.current).toBe(false);
      const latest = { ...value, status: 'verified' as const, read_invocation_id: runId };
      state = documentEffectReadReducer(state, { type: 'start' });
      state = documentEffectReadReducer(state, { type: 'success', value: latest });
      expect(state).toEqual({ value: latest, current: true, reading: false, error: null });
    }
  });
});

describe('standalone DocumentApproval page eligibility and rejection isolation', () => {
  const me = {
    user: {
      id,
      display_name: 'Owner',
      login_name: 'owner',
      role: 'member' as const,
      avatar_data_url: null,
    },
    csrf_token: 'csrf-token',
    confirmed_timezone: 'Asia/Shanghai',
  };
  const baseDetail: DocumentApprovalDetail = DocumentApprovalDetailSchema.parse({
    kind: 'document_replace',
    approval_id: id,
    run_id: runId,
    conversation_id: id,
    workspace_id: 'managed-copy',
    relative_path: '资料/完整内容.md',
    base_read_invocation_id: id,
    base_version: 'a'.repeat(64),
    new_version: 'b'.repeat(64),
    exact_new_content: '新正文\n',
    presentation_version: 'document_replace.v1',
    presentation_hash: 'c'.repeat(64),
    preview: { before: '旧正文\n', after: '新正文\n', body: '冻结正文\n' },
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

  async function renderStandalone(
    detail: DocumentApprovalDetail,
    onFetch: (url: string, init?: RequestInit) => Response | Promise<Response>,
    runTest: (root: HTMLElement) => Promise<void>,
  ) {
    const browser = new Window({ url: `https://along.example/document-approvals/${id}` });
    const globals = {
      window: browser,
      document: browser.document,
      navigator: browser.navigator,
      location: browser.location,
      HTMLElement: browser.HTMLElement,
      requestAnimationFrame: browser.requestAnimationFrame.bind(browser),
      cancelAnimationFrame: browser.cancelAnimationFrame.bind(browser),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const originalGlobals = new Map(
      Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
    );
    const originalFetch = globalThis.fetch;
    for (const [k, v] of Object.entries(globals)) {
      Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    }
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(onFetch(String(input), init))) as typeof fetch;
    const container = browser.document.createElement('div');
    browser.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () => {
        root.render(createElement(DocumentApproval, { detail, me, identityError: null }));
      });
      await runTest(container as unknown as HTMLElement);
    } finally {
      await act(async () => {
        root.unmount();
      });
      globalThis.fetch = originalFetch;
      for (const [k, desc] of originalGlobals) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
      await browser.happyDOM.close();
    }
  }

  it('hides confirm on retired pending approvals (can_confirm: false) while keeping frozen preview and explicit reject working', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    await renderStandalone(
      { ...baseDetail, can_confirm: false },
      (url, init) => {
        calls.push({ url, method: init?.method ?? 'GET' });
        if (url.endsWith('/actions/reject')) {
          return Response.json({
            code: 0,
            data: { approval_id: id, status: 'rejected', duplicate: false },
            msg: 'ok',
            error: null,
            request_id: 'reject-retired',
          });
        }
        return Response.json({
          code: 0,
          data: { ...baseDetail, state: 'rejected', can_confirm: false },
          msg: 'ok',
          error: null,
          request_id: 'read-effect',
        });
      },
      async (container) => {
        const text = container.textContent ?? '';
        expect(text).toContain('冻结正文');
        expect(text).toContain('原运行所属协议已退役，无法新授予确认');
        expect(text).not.toContain('批准此版本（仅授权）');
        const rejectBtn = Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('拒绝本次修改'),
        );
        expect(rejectBtn).toBeDefined();
        expect(rejectBtn?.disabled).toBe(false);
        await act(async () => {
          rejectBtn!.click();
        });
        expect(calls.some((c) => c.url.endsWith('/actions/reject') && c.method === 'POST')).toBe(
          true,
        );
        expect(calls.some((c) => c.url.endsWith('/actions/confirm'))).toBe(false);
        expect(container.textContent).toContain('已拒绝');
      },
    );
  });

  it('keeps explicit reject enabled after a 409 STATE_CONFLICT on confirm', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    await renderStandalone(
      { ...baseDetail, can_confirm: true },
      (url, init) => {
        calls.push({ url, method: init?.method ?? 'GET' });
        if (url.endsWith('/actions/confirm')) {
          return Response.json(
            {
              code: 400010,
              data: null,
              msg: 'document approval Run is not live',
              error: {
                code: 'STATE_CONFLICT',
                message: 'document approval Run is not live',
                request_id: 'confirm-409',
              },
              request_id: 'confirm-409',
            },
            { status: 409 },
          );
        }
        if (url.endsWith('/actions/reject')) {
          return Response.json({
            code: 0,
            data: { approval_id: id, status: 'rejected', duplicate: false },
            msg: 'ok',
            error: null,
            request_id: 'reject-after-409',
          });
        }
        return Response.json({
          code: 0,
          data: { ...baseDetail, state: 'rejected', can_confirm: false },
          msg: 'ok',
          error: null,
          request_id: 'read-effect',
        });
      },
      async (container) => {
        const findBtn = (label: string) =>
          Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent?.includes(label),
          );
        const confirmBtn = findBtn('批准此版本（仅授权）');
        const rejectBtn = findBtn('拒绝本次修改');
        expect(confirmBtn?.disabled).toBe(false);
        expect(rejectBtn?.disabled).toBe(false);

        await act(async () => {
          confirmBtn!.click();
        });
        expect(findBtn('批准此版本（仅授权）')?.disabled).toBe(true);
        expect(findBtn('拒绝本次修改')?.disabled).toBe(false);
        expect(container.textContent).toContain('仍可拒绝本次修改');

        await act(async () => {
          findBtn('拒绝本次修改')!.click();
        });
        expect(calls.some((c) => c.url.endsWith('/actions/reject') && c.method === 'POST')).toBe(
          true,
        );
        expect(container.textContent).toContain('已拒绝');
      },
    );
  });
});
