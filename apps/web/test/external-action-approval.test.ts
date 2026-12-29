import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ApprovalDetailSchema,
  ExternalActionApprovalDetailSchema,
  type ExternalActionApprovalDetail,
} from '@along/contracts';
import { describeAuditEvent, matchesAuditFilter } from '../src/features/account/model/audit-events';
import {
  ApprovalPageSchema,
  approvalFilter,
  reminderActionBody,
  type ApprovalPage,
} from '../src/features/approvals/model/approval';
import ApprovalList from '../src/features/approvals/view/approval-list';
import { ApprovalStatusFilter } from '../src/features/approvals/view/approval-status-filter';
import ExternalActionApproval from '../src/features/approvals/view/external-action-approval';
import { createBrowserApi } from '../src/shared/http/eden';
import { historyPageReducer, initialHistoryPage } from '../src/shared/http/page';
import { shellLocation, workspaceHref } from '../src/shell/model/navigation';
import { WorkspaceNavigationContext } from '../src/shell/viewmodel/workspace-navigation-context';
import { clickButtonByText, setControlValue, withTestDom } from './helpers/dom';
import { errorEnvelope, okEnvelope } from './helpers/envelopes';

const id = '11111111-1111-4111-8111-111111111111';
const successor = '22222222-2222-4222-8222-222222222222';
const permitId = '33333333-3333-4333-8333-333333333333';
const href = `/external-action-approvals/${id}`;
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

describe('approval deep links and audit descriptions', () => {
  it('preserves workspace deep links and labels external action & MCP audit events', () => {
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
    const cred = {
      ...event,
      event_type: 'credential.mcp_server',
      action: 'create',
      resource_type: 'mcp_server',
    };
    expect(describeAuditEvent(cred)).toMatchObject({ title: 'MCP 服务凭据' });
    expect(matchesAuditFilter(cred, '凭据与密钥')).toBe(true);
  });
});

describe('external action approval browser consumer', () => {
  it.each(['confirm', 'reject'] as const)(
    'sends exact frozen presentation_hash + seen_content for %s and requires explicit read for effect',
    async (action) => {
      const calls: { url: string; method: string; data: unknown; csrf: string | null }[] = [];
      const status = action === 'confirm' ? 'approved' : 'rejected';
      await withTestDom(
        {
          url: `https://along.test${href}`,
          fetch: async (input, init) => {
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
          await clickButtonByText(
            container,
            action === 'confirm' ? '确认此动作（仅授权）' : '拒绝此动作',
          );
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
          expect(container.textContent).not.toContain('hidden@example.test');
          await clickButtonByText(container, '重新读取批准与效果');
          expect(calls.slice(1).map((c) => c.method)).toEqual(['GET', 'GET']);
          expect(container.textContent).toContain('冻结内容已遮蔽');
        },
      );
    },
  );

  it('masks stale preview and never replays POST after a lost receipt or 503 refresh', async () => {
    const methods: string[] = [];
    let available = false;
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (input, init) => {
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
        available = true;
        await clickButtonByText(container, '重新读取批准与效果');
        expect(container.textContent).toContain('hidden@example.test');
        expect(methods.filter((m) => m === 'POST')).toEqual(['POST']);
      },
    );
  });

  it.each([
    {
      kind: 'email_send' as const,
      action: detail.preview!.action,
      selector: '#revision-subject',
      value: '新主题',
      patch: { subject: '新主题' },
    },
    {
      kind: 'feishu_calendar_upsert' as const,
      action: {
        kind: 'feishu_calendar_upsert' as const,
        mode: 'update' as const,
        calendar_id: 'cal-1',
        event_id: 'ev-1',
        base_version: 'rev-1',
        title: '旧日程',
        description: '旧描述',
        participants: ['p1'],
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
      selector: '#revision-title',
      value: '改后日程',
      patch: { title: '改后日程' },
    },
    {
      kind: 'feishu_doc_write' as const,
      action: {
        kind: 'feishu_doc_write' as const,
        document_id: 'doc-1',
        position: 'sec-1',
        base_version: 'rev-1',
        before: '旧段落',
        after: '新段落',
        visibility_effect: '共享文档成员可见',
      },
      selector: '#revision-after',
      value: '改后文档',
      patch: { after: '改后文档' },
    },
  ])(
    'revises $kind with frozen hash/version binding and preserves immutable fields',
    async ({ kind, action, selector, value, patch }) => {
      const source = ExternalActionApprovalDetailSchema.parse({
        ...detail,
        action_kind: kind,
        preview: { body: JSON.stringify(action), action },
      });
      let submitted: unknown;
      await withTestDom(
        {
          url: `https://along.test${href}`,
          fetch: async (_input, init) => {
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
          await setControlValue(
            page,
            container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!,
            value,
          );
          await clickButtonByText(container, '生成新的待批项');
          expect(submitted).toEqual({
            idempotency_key: expect.any(String),
            presentation_hash: source.presentation_hash,
            presentation_version: source.presentation_version,
            replacement: { ...action, ...patch },
          });
          expect(
            container.querySelector(`a[href="/external-action-approvals/${successor}"]`),
          ).not.toBeNull();
        },
      );
    },
  );

  it('shows recorded upstream receipt only after explicit read and requires affirmative reconciliation without resending', async () => {
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (input, init) => {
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
            effect: { ...unknown.effect, status: 'executed', upstream_receipt_id: 'rcpt-1' },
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
        expect(container.textContent).toContain('rcpt-1');
        expect(container.textContent).toContain('不承诺对方实际收到或阅读');
      },
    );

    const calls: { url: string; data: unknown }[] = [];
    await withTestDom(
      {
        url: `https://along.test${href}`,
        fetch: async (input, init) => {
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
        const btn = () =>
          [...container.querySelectorAll('button')].find((b) =>
            b.textContent?.includes('登记未生效核对（不重发）'),
          )!;
        expect(btn().disabled).toBe(true);
        await setControlValue(
          page,
          container.querySelector<HTMLTextAreaElement>('#reconciliation-basis')!,
          '已查明原动作未受理',
        );
        expect(btn().disabled).toBe(true);
        await act(
          async () =>
            void container.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(),
        );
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
      },
    );
  });
});

describe('reminder approvals, pagination, and list views', () => {
  it('preserves frozen bytes, idempotency_key, opaque cursors, and pagination state on error', async () => {
    const frozen = '\r\n  原始冻结提醒\t \r\n';
    const remDetail = ApprovalDetailSchema.parse({
      approval_id: id,
      kind: 'create_task',
      status: 'pending',
      echo_text: frozen,
      original_text: '用户原话',
      fire_at_local: '2026-11-01 01:30:00',
      expires_in_seconds: 3600,
      snapshot: {
        fire_at_utc: '2026-11-01T05:30:00Z',
        timezone_id: 'America/New_York',
        fold: 0,
        offset_seconds: -14400,
      },
      presentation_hash: 'frozen-hash',
      presentation_version: 'v1',
      expires_at: '2026-10-29T12:00:00Z',
      recreated_from: null,
      result: { task_id: null, successor_approval_id: null },
    });
    const rev = {
      raw_text: '\n 完整修改原话  \r\n',
      confirmed_timezone: 'America/New_York',
      fold_choice: 'second' as const,
    };
    const confirmBody = {
      presentation_hash: 'frozen-hash',
      seen_content: frozen,
      idempotency_key: successor,
    };
    expect(reminderActionBody(remDetail, 'confirm', successor, rev)).toEqual(confirmBody);
    expect(
      reminderActionBody({ ...remDetail, kind: 'cancel_task' }, 'confirm', successor, rev),
    ).toEqual(confirmBody);
    expect(reminderActionBody(remDetail, 'reject', successor, rev)).toEqual({
      idempotency_key: successor,
    });
    expect(reminderActionBody(remDetail, 'revise', successor, rev)).toEqual({
      ...rev,
      idempotency_key: successor,
    });

    let queried: URL | undefined;
    const api = createBrowserApi(async (input) => {
      queried = new URL(String(input), 'http://approval.test');
      return okEnvelope({ items: [], next_cursor: null });
    });
    await api.api.v1.approvals.get({
      query: { status: 'consumed', limit: '50', cursor: 'tail+/=opaque&status=other' },
    });
    expect(queried!.searchParams.get('cursor')).toBe('tail+/=opaque&status=other');
    expect(approvalFilter('unknown')).toBe('pending');
    expect(approvalFilter(['all'])).toBe('pending');

    const items = Array.from({ length: 50 }, (_, i) => ({
      approval_id: `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
      title: `提议${i}`,
      status: 'pending',
      expires_at: 'frozen',
      created_at: 'frozen',
    }));
    const page = ApprovalPageSchema.parse({ items, next_cursor: 'page-2' });
    let state = initialHistoryPage<(typeof page.items)[number]>('pending');
    state = historyPageReducer(state, {
      type: 'start',
      target: 'pending',
      request: 1,
      reset: true,
    });
    state = historyPageReducer(state, {
      type: 'success',
      target: 'pending',
      request: 1,
      items: page.items,
      nextCursor: page.next_cursor,
    });
    state = historyPageReducer(state, {
      type: 'start',
      target: 'pending',
      request: 2,
      reset: false,
    });
    state = historyPageReducer(state, {
      type: 'failure',
      target: 'pending',
      request: 2,
      error: 'HTTP 503',
    });
    expect(state.items).toHaveLength(50);
    expect(state.nextCursor).toBe('page-2');
    state = historyPageReducer(state, {
      type: 'start',
      target: 'pending',
      request: 3,
      reset: false,
    });
    state = historyPageReducer(state, {
      type: 'success',
      target: 'pending',
      request: 3,
      items: [{ ...page.items[0]!, approval_id: id }],
      nextCursor: null,
    });
    expect(state.items).toHaveLength(51);
  });

  it('preserves conversation_id in ApprovalStatusFilter and retains/recovers items in ApprovalList', async () => {
    const markup = renderToStaticMarkup(
      createElement(
        WorkspaceNavigationContext.Provider,
        { value: (h) => `${h}?conversation_id=${id}` },
        createElement(ApprovalStatusFilter, { status: 'pending' }),
      ),
    );
    expect(markup).toContain(`name="conversation_id" value="${id}"`);

    const item1: ApprovalPage['items'][number] = {
      approval_id: successor,
      status: 'pending',
      title: '周报',
      created_at: '2026-12-16T01:00:00Z',
      expires_at: '2026-12-17T01:00:00Z',
    };
    const item2: ApprovalPage['items'][number] = {
      approval_id: permitId,
      status: 'pending',
      title: '体检',
      created_at: '2026-12-16T00:00:00Z',
      expires_at: '2026-12-17T01:00:00Z',
    };
    let fail = true;
    await withTestDom(
      {
        url: 'http://web.test/approvals?status=pending',
        fetch: async () =>
          fail
            ? errorEnvelope(503, 'NOT_READY')
            : okEnvelope({ items: [item2], next_cursor: null }),
      },
      async ({ dom }) => {
        const { container } = await dom.mount(
          createElement(ApprovalList, {
            status: 'pending',
            initial: { items: [item1], next_cursor: 'c2' },
            initialError: null,
          }),
        );
        const hrefs = () =>
          [...container.querySelectorAll('ul > li h3 a')].map((a) => a.getAttribute('href'));
        expect(hrefs()).toEqual([`/approvals/${successor}`]);
        await clickButtonByText(container, '继续读取提醒确认');
        expect(hrefs()).toEqual([`/approvals/${successor}`]);
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        fail = false;
        await clickButtonByText(container, '重试后续页');
        expect(hrefs()).toEqual([`/approvals/${successor}`, `/approvals/${permitId}`]);

        const empty = await dom.mount(
          createElement(ApprovalList, {
            status: 'rejected',
            initial: { items: [], next_cursor: null },
            initialError: null,
          }),
        );
        expect(empty.container.querySelector('ul')).toBeNull();
        expect(empty.container.querySelector('[role="status"]')).not.toBeNull();
      },
    );
  });
});
