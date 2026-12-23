import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import {
  ExternalActionApprovalDetailSchema,
  type ExternalActionApprovalDetail,
} from '@along/contracts';
import ExternalActionApproval from '../src/features/approvals/view/external-action-approval';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';
import { describeAuditEvent, matchesAuditFilter } from '../src/features/account/model/audit-events';
import { shellLocation, workspaceHref } from '../src/shell/model/navigation';

const id = '11111111-1111-4111-8111-111111111111';
const successor = '22222222-2222-4222-8222-222222222222';
const href = `/external-action-approvals/${id}`;

it('preserves approval deep links within the workspace', () => {
  expect(shellLocation(href, '').workspaceOpen).toBe(true);
  const url = new URL(
    workspaceHref(href, {
      botId: null,
      conversationId: successor,
      runId: null,
      initialIntent: null,
    }),
    'http://local.test',
  );
  expect(url.pathname).toBe(href);
  expect(url.searchParams.get('conversation_id')).toBe(successor);
});

it('labels external action approvals and MCP credentials by their actual audit categories', () => {
  const event = {
    id,
    event_type: 'external_action.approval',
    outcome: 'succeeded' as const,
    action: 'confirm',
    resource_type: 'external_action_approval',
    recorded_at_utc: '2026-12-22T12:00:00Z',
  };
  expect(describeAuditEvent(event)).toMatchObject({
    title: '外部行动批准',
    detail: '确认 · 外部行动批准',
  });
  expect(matchesAuditFilter(event, '审批')).toBe(true);
  expect(describeAuditEvent({ ...event, action: 'permit' }).detail).toBe(
    '记录一次写许可 · 外部行动批准',
  );
  expect(describeAuditEvent({ ...event, action: 'unknown' }).detail).toBe(
    '记录结果未知 · 外部行动批准',
  );
  const credential = {
    ...event,
    event_type: 'credential.mcp_server',
    action: 'create',
    resource_type: 'mcp_server',
  };
  expect(describeAuditEvent(credential)).toMatchObject({ title: 'MCP 服务凭据' });
  expect(matchesAuditFilter(credential, '凭据与密钥')).toBe(true);
});

const actor = {
  user: { id, display_name: '本人' },
  csrf_token: 'session-test-csrf',
  confirmed_timezone: null,
};
const body = '发送邮件\r\nBcc: hidden@example.test\n正文：\u00a0e\u0301\t末行  \r\n';
const detail = ExternalActionApprovalDetailSchema.parse({
  approval_kind: 'external_action',
  approval_id: id,
  action_kind: 'email_send',
  state: 'pending',
  created_at: '2026-12-22T12:00:00Z',
  expires_at: '2026-12-23T12:00:00Z',
  presentation_version: 'external_action.v1',
  presentation_hash: 'a'.repeat(64),
  action_correlation_key: 'b'.repeat(64),
  preview: {
    body,
    action: {
      kind: 'email_send',
      sender: 'owner@example.test',
      envelope_recipients: ['hidden@example.test'],
      to: [],
      cc: [],
      bcc: ['hidden@example.test'],
      subject: '原主题',
      body: '原邮件正文  \r\n',
    },
  },
  decision: null,
  effect: {
    status: 'not_started',
    permit_id: null,
    permitted_at: null,
    upstream_receipt_id: null,
    dispatch_ended_at: null,
    resolved_at: null,
    conflict: false,
  },
  can_confirm: true,
  can_reject: true,
  can_revise: true,
  can_reconcile: false,
  replaces_approval_id: null,
  successor_approval_id: null,
  blocked_by_approval_id: null,
});
const permitId = '33333333-3333-4333-8333-333333333333';
const unknown: ExternalActionApprovalDetail = {
  ...detail,
  state: 'approved',
  can_confirm: false,
  can_reject: false,
  can_revise: false,
  can_reconcile: true,
  effect: {
    ...detail.effect,
    status: 'unknown',
    permit_id: permitId,
    permitted_at: detail.created_at,
    dispatch_ended_at: detail.created_at,
  },
};

describe('external action approval browser consumer', () => {
  it.each(['confirm', 'reject'] as const)(
    'sends exact frozen presentation for %s, then requires explicit read for effect',
    async (action) => {
      const calls: { url: string; method: string; data: unknown; csrf: string | null }[] = [];
      const status = action === 'confirm' ? 'approved' : 'rejected';
      await withTestDom(
        {
          url: `https://along.test${href}`,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            calls.push({
              url,
              method,
              data: init?.body ? JSON.parse(String(init.body)) : null,
              csrf: new Headers(init?.headers).get('x-csrf-token'),
            });
            if (method === 'POST')
              return okEnvelope({
                approval_id: id,
                action,
                status,
                successor_approval_id: null,
                duplicate: false,
              });
            if (url.endsWith('/me')) return okEnvelope(actor);
            return okEnvelope({
              ...detail,
              state: status,
              can_confirm: false,
              can_reject: false,
              can_revise: false,
              preview: null,
              presentation_hash: null,
              presentation_version: null,
            });
          },
        },
        async ({ dom }) => {
          const { container } = await dom.mount(
            createElement(ExternalActionApproval, { detail, me: actor }),
          );
          expect(container.textContent).toContain('hidden@example.test');
          expect(calls).toEqual([]);
          await clickButtonByText(
            container,
            action === 'confirm' ? '确认此动作（仅授权）' : '拒绝此动作',
          );
          expect(calls).toHaveLength(1);
          expect(calls[0]).toMatchObject({
            url: `/api/v1${href}/actions/${action}`,
            method: 'POST',
            csrf: actor.csrf_token,
            data: {
              seen_content: body,
              presentation_hash: detail.presentation_hash,
              idempotency_key: expect.any(String),
            },
          });
          expect(Object.keys(calls[0]!.data as object).sort()).toEqual([
            'idempotency_key',
            'presentation_hash',
            'seen_content',
          ]);
          expect(container.textContent).toContain(action === 'confirm' ? '已记录批准' : '已拒绝');
          expect(container.textContent).not.toContain('已获上游回执');
          expect(container.textContent).not.toContain('hidden@example.test');
          await clickButtonByText(container, '重新读取批准与效果');
          expect(calls.slice(1).map((call) => call.method)).toEqual(['GET', 'GET']);
          expect(container.textContent).toContain('冻结内容已遮蔽');
          expect(container.textContent).not.toContain('hidden@example.test');
          expect(container.textContent).not.toContain('确认此动作（仅授权）');
        },
      );
    },
  );

  it('masks stale preview and never replays a write after a lost receipt or failed refresh', async () => {
    const methods: string[] = [];
    let available = false;
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          methods.push(init?.method ?? 'GET');
          if (init?.method === 'POST') throw new TypeError('lost receipt');
          if (String(input).endsWith('/me')) return okEnvelope(actor);
          return available
            ? okEnvelope({ ...detail, can_confirm: false })
            : errorEnvelope(503, 'NOT_READY');
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(
          createElement(ExternalActionApproval, { detail, me: actor }),
        );
        await clickButtonByText(container, '确认此动作（仅授权）');
        expect(container.textContent).toContain('不会自动重放请求');
        expect(container.textContent).not.toContain('hidden@example.test');
        await clickButtonByText(container, '重新读取批准与效果');
        expect(container.textContent).toContain('已隐藏旧预览');
        expect(container.textContent).not.toContain('hidden@example.test');
        available = true;
        await clickButtonByText(container, '重新读取批准与效果');
        expect(container.textContent).toContain('hidden@example.test');
        expect(container.textContent).not.toContain('确认此动作（仅授权）');
        expect(container.textContent).toContain('拒绝此动作');
        expect(methods.filter((method) => method === 'POST')).toEqual(['POST']);
      },
    );
  });

  it('creates a separate same-kind proposal with only the replacement and frozen version binding', async () => {
    let submitted: unknown = null;
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          submitted = JSON.parse(String(init?.body));
          return okEnvelope({
            approval_id: id,
            action: 'revise',
            status: 'superseded',
            successor_approval_id: successor,
            duplicate: false,
          });
        },
      },
      async ({ dom, page }) => {
        const { container } = await dom.mount(
          createElement(ExternalActionApproval, { detail, me: actor }),
        );
        await clickButtonByText(container, '修改待批方案');
        expect(container.textContent).not.toContain(body);
        await setControlValue(
          page,
          container.querySelector<HTMLInputElement>('#revision-subject')!,
          '新主题',
        );
        await clickButtonByText(container, '生成新的待批项');
        expect(submitted).toEqual({
          idempotency_key: expect.any(String),
          presentation_hash: detail.presentation_hash,
          presentation_version: detail.presentation_version,
          replacement: { ...detail.preview!.action, subject: '新主题' },
        });
        expect(container.textContent).not.toContain('确认此动作（仅授权）');
        expect(
          container.querySelector(`a[href="/external-action-approvals/${successor}"]`),
        ).not.toBeNull();
      },
    );
  });

  it.each([
    {
      kind: 'feishu_calendar_upsert' as const,
      mode: 'update' as const,
      calendar_id: 'calendar-1',
      event_id: 'event-1',
      base_version: 'revision-1',
      title: '旧日程',
      description: '旧描述',
      participants: ['participant'],
      invitation_effect: '参与人会收到邀请',
      start: {
        wall_time: '2026-12-23 09:00',
        timezone_id: 'Asia/Shanghai',
        utc: '2026-12-23T01:00:00Z',
        display: '2026-12-23 09:00 Asia/Shanghai',
      },
      end: {
        wall_time: '2026-12-23 10:00',
        timezone_id: 'Asia/Shanghai',
        utc: '2026-12-23T02:00:00Z',
        display: '2026-12-23 10:00 Asia/Shanghai',
      },
    },
    {
      kind: 'feishu_doc_write' as const,
      document_id: 'doc-1',
      position: 'section-1',
      base_version: 'revision-1',
      before: '旧段落',
      after: '新段落建议',
      visibility_effect: '共享文档成员可见',
    },
  ])(
    'preserves target, existing version and all immutable facts while editing $kind',
    async (action) => {
      const source = ExternalActionApprovalDetailSchema.parse({
        ...detail,
        action_kind: action.kind,
        preview: { body: JSON.stringify(action), action },
      });
      let submitted: unknown;
      await withTestDom(
        {
          url: `https://along.test${href}`,
          fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
            submitted = JSON.parse(String(init?.body));
            return okEnvelope({
              approval_id: id,
              action: 'revise',
              status: 'superseded',
              successor_approval_id: successor,
              duplicate: false,
            });
          },
        },
        async ({ dom, page }) => {
          const { container } = await dom.mount(
            createElement(ExternalActionApproval, { detail: source, me: actor }),
          );
          await clickButtonByText(container, '修改待批方案');
          if (action.kind === 'feishu_calendar_upsert') {
            await setControlValue(
              page,
              container.querySelector<HTMLInputElement>('#revision-title')!,
              '改后日程',
            );
          } else {
            await setControlValue(
              page,
              container.querySelector<HTMLTextAreaElement>('#revision-after')!,
              '改后文档',
            );
          }
          await clickButtonByText(container, '生成新的待批项');
          expect(submitted).toEqual({
            idempotency_key: expect.any(String),
            presentation_hash: source.presentation_hash,
            presentation_version: source.presentation_version,
            replacement:
              action.kind === 'feishu_calendar_upsert'
                ? { ...action, title: '改后日程' }
                : { ...action, after: '改后文档' },
          });
        },
      );
    },
  );

  it('displays a matching recorded receipt only after explicitly reading effect evidence', async () => {
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST')
            return okEnvelope({
              approval_id: id,
              action: 'confirm',
              status: 'approved',
              successor_approval_id: null,
              duplicate: false,
            });
          if (String(input).endsWith('/me')) return okEnvelope(actor);
          return okEnvelope({
            ...unknown,
            can_reconcile: false,
            effect: {
              ...unknown.effect,
              status: 'executed',
              upstream_receipt_id: 'synthetic-upstream-receipt',
            },
          });
        },
      },
      async ({ dom }) => {
        const { container } = await dom.mount(
          createElement(ExternalActionApproval, { detail, me: actor }),
        );
        await clickButtonByText(container, '确认此动作（仅授权）');
        expect(container.textContent).not.toContain('已获上游回执');
        await clickButtonByText(container, '重新读取批准与效果');
        expect(container.textContent).toContain('已获上游回执');
        expect(container.textContent).toContain('synthetic-upstream-receipt');
        expect(container.textContent).toContain('不承诺对方实际收到或阅读');
        expect(container.textContent).not.toContain('登记未生效核对（不重发）');
      },
    );
  });

  it('requires eligible original permit and explicit affirmative reconciliation without resending', async () => {
    const calls: { url: string; data: unknown }[] = [];
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), data: JSON.parse(String(init?.body)) });
          return okEnvelope({
            approval_id: id,
            action: 'resolve_not_effective',
            status: 'approved',
            successor_approval_id: null,
            duplicate: false,
          });
        },
      },
      async ({ dom, page }) => {
        const unavailable = await dom.mount(
          createElement(ExternalActionApproval, {
            detail: { ...unknown, can_reconcile: false },
            me: actor,
          }),
        );
        expect(unavailable.container.querySelector('#reconciliation-basis')).toBeNull();
        const { container } = await dom.mount(
          createElement(ExternalActionApproval, {
            detail: {
              ...unknown,
              preview: null,
              presentation_hash: null,
              presentation_version: null,
            },
            me: actor,
          }),
        );
        expect(container.textContent).not.toContain('hidden@example.test');
        const button = () =>
          [...container.querySelectorAll('button')].find((button) =>
            button.textContent?.includes('登记未生效核对（不重发）'),
          );
        expect(button()?.disabled).toBe(true);
        await setControlValue(
          page,
          container.querySelector<HTMLTextAreaElement>('#reconciliation-basis')!,
          '已查明原动作未受理',
        );
        expect(button()?.disabled).toBe(true);
        await act(async () =>
          container.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(),
        );
        expect(button()?.disabled).toBe(false);
        await clickButtonByText(container, '登记未生效核对（不重发）');
        expect(calls).toEqual([
          {
            url: `/api/v1${href}/actions/reconcile`,
            data: {
              idempotency_key: expect.any(String),
              permit_id: permitId,
              action_correlation_key: detail.action_correlation_key,
              basis: '已查明原动作未受理',
              confirmed_not_effective: true,
            },
          },
        ]);
        expect(container.textContent).toContain('结果未知');
        expect(container.textContent).toContain('未恢复旧许可');
        expect(container.textContent).not.toContain('已获上游回执');
      },
    );
  });
});
