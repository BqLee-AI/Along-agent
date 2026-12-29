import { describe, expect, it } from 'bun:test';
import { createElement } from 'react';
import { ThreadEventSchema } from '@along/stream-protocol';
import { DocumentApprovalDetailSchema } from '@along/contracts';
import type { DocumentApprovalDetail, DocumentApprovalEffect, RunView } from '@along/contracts';
import {
  approvalHref,
  documentConfirmBody,
  documentEffectReadReducer,
} from '../src/features/approvals/model/document-loop';
import type { DocumentEffectRead } from '../src/features/approvals/model/document-loop';
import { inlineDocumentWaiting } from '../src/features/approvals/model/inline-document';
import DocumentApproval from '../src/features/approvals/view/document-approval';
import { clickButtonByText, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const id = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const frozenBody = '\r\n  冻结正文\u00a0e\u0301\t\r\n末行空格  \n';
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
  exact_new_content: '  完整新正文\r\n',
  presentation_version: 'document_replace.v1',
  presentation_hash: 'c'.repeat(64),
  preview: { before: '旧正文\n', after: '新正文\n', body: frozenBody },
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

describe('document approval routing, frozen body, and effect reducer', () => {
  it('routes document approvals by matching card_id and gates inline waiting by can_authorize_waiting', () => {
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
    if (event.type !== 'approval_required') throw new Error('expected approval_required');
    expect([
      approvalHref(event.payload.approval_id, event.payload.card_id),
      approvalHref(id, 'task-card'),
      approvalHref(id, `document-approval:${runId}`),
    ]).toEqual([`/document-approvals/${id}`, `/approvals/${id}`, `/approvals/${id}`]);

    const baseWaitingRun: RunView = {
      run_id: runId,
      conversation_id: id,
      execution: 'harness',
      status: 'suspended_approval',
      attempt_id: id,
      attempt_no: 1,
      authorization_revision: 'delegation/1',
      can_resume: false,
      model_selection: {
        state: 'available',
        provider_id: id,
        provider_name: 'Model',
        model_id: 'gpt',
      },
      waiting: { checkpoint_id: id, invocation_id: id, approval_id: id, approval_kind: 'document' },
    };
    expect(inlineDocumentWaiting({ ...baseWaitingRun, can_authorize_waiting: true }, id)).toBe(
      true,
    );
    expect(inlineDocumentWaiting({ ...baseWaitingRun, can_authorize_waiting: false }, id)).toBe(
      false,
    );
  });

  it('submits frozen preview.body byte-for-byte without normalizing whitespace, Unicode or line endings', () => {
    const transmitted = JSON.parse(JSON.stringify(documentConfirmBody(baseDetail, runId)));
    expect(new TextEncoder().encode(transmitted.seen_content)).toEqual(
      new TextEncoder().encode(frozenBody),
    );
    expect(transmitted).toEqual({
      presentation_hash: baseDetail.presentation_hash,
      seen_content: frozenBody,
      idempotency_key: runId,
    });
    expect(transmitted.seen_content).not.toBe(baseDetail.exact_new_content);
    expect(transmitted.seen_content).not.toBe(baseDetail.preview.after);
  });

  it('retains effect evidence across read failures and marks current only on subsequent success', () => {
    let invalidated: DocumentEffectRead = {
      value: baseDetail.effect,
      reading: false,
      current: true,
      error: null,
    };
    invalidated = documentEffectReadReducer(invalidated, { type: 'invalidate' });
    invalidated = documentEffectReadReducer(invalidated, { type: 'start' });
    invalidated = documentEffectReadReducer(invalidated, { type: 'failure', message: 'HTTP 503' });
    expect(invalidated).toEqual({
      value: baseDetail.effect,
      reading: false,
      current: false,
      error: 'HTTP 503',
    });

    for (const status of [
      'reserved',
      'unknown',
      'failed',
      'conflict',
      'applied',
      'verified',
    ] as const) {
      const value: DocumentApprovalEffect = {
        ...baseDetail.effect,
        status,
        apply_invocation_id: id,
        read_invocation_id: status === 'verified' ? runId : null,
      };
      let state: DocumentEffectRead = { value, current: true, reading: false, error: null };
      state = documentEffectReadReducer(state, { type: 'start' });
      state = documentEffectReadReducer(state, { type: 'failure', message: 'Connection lost' });
      expect(state).toMatchObject({ value, current: false, reading: false });
      const latest = { ...value, status: 'verified' as const, read_invocation_id: runId };
      state = documentEffectReadReducer(state, { type: 'success', value: latest });
      expect(state).toEqual({ value: latest, current: true, reading: false, error: null });
    }
  });
});

describe('standalone DocumentApproval eligibility and rejection isolation', () => {
  const me = {
    user: { id, display_name: 'Owner' },
    csrf_token: 'csrf-token',
    confirmed_timezone: 'Asia/Shanghai',
  };

  it('hides confirm when retired (can_confirm: false) and keeps explicit reject enabled after 409 STATE_CONFLICT', async () => {
    const calls: string[] = [];
    await withTestDom(
      {
        url: `https://along.example/document-approvals/${id}`,
        fetch: async (input, init) => {
          const url = String(input);
          calls.push(`${init?.method ?? 'GET'} ${url}`);
          if (url.endsWith('/actions/confirm'))
            return errorEnvelope(409, 'STATE_CONFLICT', 'document approval Run is not live');
          if (url.endsWith('/actions/reject'))
            return okEnvelope({ approval_id: id, status: 'rejected', duplicate: false });
          return okEnvelope({ ...baseDetail, state: 'rejected', can_confirm: false });
        },
      },
      async ({ dom }) => {
        const retired = await dom.mount(
          createElement(DocumentApproval, {
            detail: { ...baseDetail, can_confirm: false },
            me,
            identityError: null,
          }),
        );
        expect(retired.container.textContent).toContain('冻结正文');
        expect(retired.container.textContent).toContain('原运行所属协议已退役，无法新授予确认');
        expect(retired.container.textContent).not.toContain('批准此版本（仅授权）');
        await clickButtonByText(retired.container, '拒绝本次修改');
        expect(retired.container.textContent).toContain('已拒绝');

        const conflict = await dom.mount(
          createElement(DocumentApproval, {
            detail: { ...baseDetail, can_confirm: true },
            me,
            identityError: null,
          }),
        );
        await clickButtonByText(conflict.container, '批准此版本（仅授权）');
        const confirmBtn = [
          ...conflict.container.querySelectorAll<HTMLButtonElement>('button'),
        ].find((b) => b.textContent?.includes('批准此版本（仅授权）'));
        expect(confirmBtn?.disabled).toBe(true);
        expect(conflict.container.textContent).toContain('仍可拒绝本次修改');
        await clickButtonByText(conflict.container, '拒绝本次修改');
        expect(conflict.container.textContent).toContain('已拒绝');
        expect(calls.filter((c) => c.endsWith('/actions/reject'))).toHaveLength(2);
      },
    );
  });
});
