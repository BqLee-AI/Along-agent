import { describe, expect, test } from 'bun:test';
import { StandingActionBlockSchema, StandingActionProposalPolicySchema } from '@along/contracts';
import { ThreadEventSchema } from '@along/stream-protocol';
import {
  extractAcceptedEmailFolderRefs,
  parseMessageIdHeader,
  parseMessageIdListHeader,
  resolveEmailReplyCorrelation,
} from '../src/features/email-connectors/public.js';
import {
  DELEGATION_TOOL_DEFINITIONS,
  selectDelegationToolDefinitions,
} from '../src/agent/tools/catalog.js';
import { RuntimeState } from '../src/agent/runtime/runtime-state.js';
import { rebuildRuntimeMessages } from '../src/agent/runtime/runtime-context.js';
import { buildHarnessStart } from '../src/agent/runtime/context.js';
import { loadTimeContext } from '../src/features/time/public.js';
import { createContextPolicy } from '../src/features/conversations/public.js';
import { toolDefinition } from '../src/agent/tools/definitions.js';
import { TOOL_INPUT_SCHEMAS } from '../src/agent/tools/schemas.js';
import { deriveRunTaint, permitsRunTool } from '../src/agent/tools/run-policy.js';
import {
  detectRequestedExternalExecutionKinds,
  matchesExternalActionNotDone,
} from '../src/agent/execution/result/goal-result.js';
import { assess } from '../src/features/standing-tasks/basis.js';
import { isCalendarActionSupportedForProposal } from '../src/features/approvals/public.js';

const UUID = (n: number) =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

describe('email RFC 5322 headers & stable correlation identity', () => {
  test('Message-ID preserves case; duplicate/malformed flag ambiguous; list parses refs', () => {
    expect(parseMessageIdHeader(['<AbC.123@Example.COM>'])).toEqual({
      messageId: 'AbC.123@Example.COM',
      status: 'valid',
    });
    expect(parseMessageIdHeader([])).toEqual({ messageId: null, status: 'missing' });
    expect(parseMessageIdHeader(['   '])).toEqual({ messageId: null, status: 'missing' });
    expect(parseMessageIdHeader(['<a@b.com>', '<c@d.com>'])).toEqual({
      messageId: null,
      status: 'ambiguous',
    });
    expect(parseMessageIdHeader(['not-a-msg-id'])).toEqual({
      messageId: null,
      status: 'ambiguous',
    });
    expect(parseMessageIdListHeader(['<Root.1@Mail.ORG> <Reply.2@Mail.ORG>'])).toEqual({
      ids: ['Root.1@Mail.ORG', 'Reply.2@Mail.ORG'],
      ambiguous: false,
    });
  });

  test('correlation key uses normalized source email, ignores connection/folder/UID, never downgrades single->thread', () => {
    const base = {
      uidValidity: 1,
      uid: 10,
      emailAddressNormalized: 'Alice@example.com',
      messageId: 'Case.Id@Mail.TEST',
      inReplyTo: ['root@mail.test'],
      references: ['root@mail.test'],
      headerStatus: 'valid' as const,
    };
    const r1 = resolveEmailReplyCorrelation(
      { ...base, connectionId: UUID(1), folderId: UUID(2), folderName: 'INBOX' },
      'single',
    );
    const r2 = resolveEmailReplyCorrelation(
      {
        ...base,
        connectionId: UUID(3),
        folderId: UUID(4),
        folderName: 'Sent',
        uid: 99,
        uidValidity: 2,
      },
      'single',
    );
    expect(r1).toEqual(r2);
    expect(r1).toMatchObject({ kind: 'ok', namespace: 'email_reply:Alice@example.com' });
    expect(
      resolveEmailReplyCorrelation(
        {
          ...base,
          connectionId: UUID(1),
          folderId: UUID(2),
          folderName: 'INBOX',
          messageId: null,
          headerStatus: 'missing',
        },
        'single',
      ),
    ).toEqual({ kind: 'blocked', reason: 'missing_correlation_identity' });
    expect(
      resolveEmailReplyCorrelation(
        {
          ...base,
          connectionId: UUID(1),
          folderId: UUID(2),
          folderName: 'INBOX',
          messageId: null,
          headerStatus: 'ambiguous',
        },
        'single',
      ),
    ).toEqual({ kind: 'blocked', reason: 'ambiguous_correlation_identity' });
    expect(
      resolveEmailReplyCorrelation(
        {
          ...base,
          connectionId: UUID(1),
          folderId: UUID(2),
          folderName: 'INBOX',
          inReplyTo: ['a@b.test'],
          references: ['a@b.test'],
        },
        'thread',
      ),
    ).toMatchObject({ kind: 'ok', namespace: 'email_thread:Alice@example.com' });
  });
});

describe('tool catalog, B6 gates, taint policy, and goal-result checks', () => {
  test('doc write excluded; email_search_read is read_only; calendar rejects update/participants/invites', () => {
    const names = DELEGATION_TOOL_DEFINITIONS.map((d) => d.name);
    expect(names).toContain('email_search_read');
    expect(names).toContain('propose_email_send');
    expect(names).toContain('propose_feishu_calendar_event');
    expect(names).not.toContain('propose_feishu_doc_write');
    expect(toolDefinition('email_search_read')).toMatchObject({
      executionKind: 'read_only',
      parallelSafe: false,
    });
    expect(toolDefinition('propose_email_send')).toMatchObject({
      executionKind: 'local',
      localDelivery: 'external-proposal',
    });

    const calBase = {
      target_connection_id: UUID(1),
      target_grant_revision: UUID(2),
      mode: 'create' as const,
      calendar_id: 'primary',
      title: 'Sync',
      description: '',
      start_raw_time_text: '2026-12-25 10:00',
      end_raw_time_text: '2026-12-25 11:00',
    };
    expect(TOOL_INPUT_SCHEMAS.propose_feishu_calendar_event.safeParse(calBase).success).toBe(true);
    expect(
      TOOL_INPUT_SCHEMAS.propose_feishu_calendar_event.safeParse({ ...calBase, mode: 'update' })
        .success,
    ).toBe(false);
    expect(
      TOOL_INPUT_SCHEMAS.propose_feishu_calendar_event.safeParse({
        ...calBase,
        participants: ['bob@example.com'],
      }).success,
    ).toBe(false);
    expect(
      TOOL_INPUT_SCHEMAS.propose_feishu_calendar_event.safeParse({
        ...calBase,
        invitation_effect: 'notify_all',
      }).success,
    ).toBe(false);
    expect(
      isCalendarActionSupportedForProposal({
        kind: 'feishu_calendar_upsert',
        mode: 'update',
        calendar_id: 'primary',
        event_id: 'evt1',
        base_version: '1',
        title: 'Sync',
        description: '',
        start: {
          wall_time: '2026-12-25T10:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T10:00:00Z',
          display: 'x',
        },
        end: {
          wall_time: '2026-12-25T11:00:00',
          timezone_id: 'UTC',
          utc: '2026-12-25T11:00:00Z',
          display: 'y',
        },
        participants: [],
        invitation_effect: 'none',
      }),
    ).toBe(false);
  });

  test('deriveRunTaint preserves E+R+P, enforces per-action directives, and handles negation vs attributives', () => {
    const emailReadStates = [
      {
        invocation_id: UUID(1),
        call_key: 'harness/1',
        tool_id: 'email_search_read',
        approval_ref: null,
        state: 'completed' as const,
        outcome_kind: 'success' as const,
        approval_id: null,
      },
    ];
    const policyFor = (content: string) =>
      deriveRunTaint(
        {
          authorizationRevision: 'delegation/1',
          r3Context: { input: { type: 'user', content } } as never,
        },
        emailReadStates,
        { disclosureScope: 'private_readonly', hasOfficeEvidence: true } as never,
      );

    const summarize = policyFor('请总结这封邮件的内容');
    expect(summarize.taint.has('external_untrusted')).toBe(true);
    expect(summarize.taint.has('revocable_private')).toBe(true);
    expect(summarize.taint.has('private_local')).toBe(true);
    expect(permitsRunTool('propose_email_send', summarize)).toBe(false);
    expect(permitsRunTool('browser_search_public_web', summarize)).toBe(false);

    const draftEmail = policyFor('请帮我拟定回复邮件');
    expect(permitsRunTool('propose_email_send', draftEmail)).toBe(true);
    expect(permitsRunTool('propose_feishu_calendar_event', draftEmail)).toBe(false);
    expect(permitsRunTool('browser_search_public_web', draftEmail)).toBe(false);
    expect(permitsRunTool('workspace_replace', draftEmail)).toBe(false);

    for (const content of [
      '本次不发送邮件，只总结',
      '不发送邮件，只总结',
      '不要帮我发送邮件，只总结',
      '不要给小王发送邮件，只总结',
      '不用替我新建日程',
      '总结一下邮件内容，不用回复',
    ]) {
      const p = policyFor(content);
      expect(permitsRunTool('propose_email_send', p)).toBe(false);
      expect(permitsRunTool('propose_feishu_calendar_event', p)).toBe(false);
    }
    expect(permitsRunTool('propose_email_send', policyFor('请给不在场的同事起草邮件'))).toBe(true);
    const cal = policyFor('帮我新建日程：明天下午三点评审');
    expect(permitsRunTool('propose_feishu_calendar_event', cal)).toBe(true);
    expect(permitsRunTool('propose_email_send', cal)).toBe(false);
  });

  test('matchesExternalActionNotDone requires verb + exclusive object noun', () => {
    expect(matchesExternalActionNotDone('email_send', '未发送短信')).toBe(false);
    expect(matchesExternalActionNotDone('email_send', '未整理邮件附件')).toBe(false);
    expect(matchesExternalActionNotDone('email_send', '没有发送邮件')).toBe(true);
    expect(matchesExternalActionNotDone('email_send', '未发送邮件')).toBe(true);
    expect(matchesExternalActionNotDone('email_send', '未实际发送邮件')).toBe(true);
    expect(matchesExternalActionNotDone('email_send', '实际发送邮件')).toBe(true);
    expect(matchesExternalActionNotDone('feishu_calendar_upsert', '未创建提醒')).toBe(false);
    expect(matchesExternalActionNotDone('feishu_calendar_upsert', '未创建日程')).toBe(true);
    expect(
      detectRequestedExternalExecutionKinds('先起草邮件，然后发送草稿给小王', ['email_send']),
    ).toEqual(['email_send']);
  });
});

describe('standing schemas, zero-increment SDK payloads, and envelope extraction', () => {
  test('StandingActionProposalPolicy, StandingActionBlockSchema, and assess() enforce strict invariants', () => {
    expect(
      StandingActionProposalPolicySchema.safeParse({ enabled: false, allowedActions: [] }).success,
    ).toBe(true);
    expect(
      StandingActionProposalPolicySchema.safeParse({
        enabled: true,
        allowedActions: ['email_send'],
      }).success,
    ).toBe(false);
    expect(
      StandingActionProposalPolicySchema.safeParse({
        enabled: true,
        allowedActions: ['email_send'],
        emailWriteConnectionId: UUID(1),
        emailWriteGrantRevision: UUID(2),
      }).success,
    ).toBe(true);
    expect(
      StandingActionProposalPolicySchema.safeParse({
        enabled: true,
        allowedActions: ['feishu_doc_write'],
      }).success,
    ).toBe(false);

    expect(
      StandingActionBlockSchema.safeParse({
        ordinal: 0,
        action_kind: 'email_send',
        action_correlation_key: null,
        blocked_by_approval_id: null,
        reason: 'missing_correlation_identity',
        recorded_at: '2026-12-24T00:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      StandingActionBlockSchema.safeParse({
        ordinal: 1,
        action_kind: 'email_send',
        action_correlation_key: 'a'.repeat(64),
        blocked_by_approval_id: UUID(2),
        reason: 'duplicate_in_batch',
        recorded_at: '2026-12-24T00:00:00.000Z',
      }).success,
    ).toBe(true);
    expect(
      StandingActionBlockSchema.safeParse({
        ordinal: 1,
        action_kind: 'email_send',
        action_correlation_key: null,
        blocked_by_approval_id: null,
        reason: 'duplicate_in_batch',
        recorded_at: '2026-12-24T00:00:00.000Z',
      }).success,
    ).toBe(false);

    expect(() =>
      assess(
        JSON.stringify({
          reviewed: [0],
          findings: [{ subject: '报价', value: '100', source: 0, quote: '报价 100' }],
          actionable: true,
          draft: '草稿',
          action_proposals: [
            {
              kind: 'email_send',
              reply_mode: 'single',
              source: 0,
              quote: '报价 100',
              to: ['a@b.com'],
              subject: 'Re: 报价',
              body: 'ok',
            },
          ],
        }),
        [{ source: 'email:INBOX', text: '报价 100' }],
        { allowedActions: [] },
      ),
    ).toThrow();
  });

  test('ordinary, approval-resume, compact-resume, and browser_use SDK payloads carry zero new bytes/tools', () => {
    const newTools = ['email_search_read', 'propose_email_send', 'propose_feishu_calendar_event'];
    const ordinary = selectDelegationToolDefinitions(
      ['get_user_prefs', 'list_tasks', 'create_reminder'],
      [],
    );
    for (const t of newTools) expect(ordinary.map((d) => d.name)).not.toContain(t);

    const policy = createContextPolicy({ completionCap: 512, model: 'test-model' });
    const baseCtx = (allowlist: string[], extra: Record<string, unknown> = {}) => ({
      ownerId: UUID(1),
      conversationId: UUID(2),
      runId: UUID(3),
      attemptId: UUID(4),
      requestId: UUID(5),
      execution: 'harness' as const,
      userMessageId: UUID(5),
      inputText: '查今天待办',
      confirmedTimezone: 'UTC',
      anchorReceivedAtUtc: '2026-12-24T00:00:00Z',
      receivedAtUtc: '2026-12-24T00:00:00Z',
      foldChoice: 'none' as const,
      timeContext: loadTimeContext('fixture-v1'),
      maxIterations: 8,
      maxTokens: 8000,
      allowlist,
      authorizationRevision: 'delegation/1' as const,
      contextPolicy: policy,
      trustedExecutionContext: {
        version: 1 as const,
        authorization_revision: 'delegation/1' as const,
        execution_lifecycle: 'server-owned' as const,
        input_message_id: UUID(5),
        received_at_utc: '2026-12-24T00:00:00Z',
        request_anchor_utc: '2026-12-24T00:00:00Z',
        continuation: null,
        timezone: {
          timezone_id: 'Asia/Shanghai',
          source: 'preference' as const,
          reference: 'pref-1',
        },
        time_capabilities: {
          elapsed_revision: 'elapsed/1' as const,
          wall_rules: {
            ruleset_id: 'FIXTURE_V1',
            tzdb_version: 'fixture-v1',
            alias_version: 'fixture-v1',
          },
        },
        workspaces: [],
      },
      r3Context: {
        manifest: { message_ids: [] },
        summary: null,
        messages: [],
        input: { type: 'user' as const, message_id: UUID(5), content: '查今天待办' },
      },
      ...extra,
    });
    const mkSnap = () => ({
      version: 4,
      context: baseCtx([]).r3Context,
      original_manifest: { message_ids: [] },
      original_summary: null,
      tool_refs: [],
      next_call_no: 1,
      usage: { iterations: 1, tokens: 120 },
      waiting: null,
      native_state: {
        protected_messages: [],
        history_index: 0,
        units: [],
        hard_denied: '',
        closing_goal: false,
        pending_model: null,
      },
    });
    const cases: Array<{
      ctx: ReturnType<typeof baseCtx>;
      snapshot: unknown;
      approval?: unknown;
      compactPreview?: unknown;
      expectedRemaining: number;
    }> = [
      {
        ctx: baseCtx(['get_user_prefs', 'list_tasks', 'create_reminder']),
        snapshot: null,
        expectedRemaining: 8000,
      },
      {
        ctx: baseCtx(['get_user_prefs', 'list_tasks', 'create_reminder'], {
          trustedExecutionContext: {
            ...baseCtx([]).trustedExecutionContext,
            continuation: { run_id: UUID(6), invocation_id: null },
          },
        }),
        snapshot: { ...mkSnap(), waiting: { invocation_id: UUID(9), approval_id: UUID(8) } },
        approval: {
          kind: 'task',
          approval_id: UUID(8),
          status: 'rejected',
          task_id: null,
          successor_id: null,
        },
        expectedRemaining: 8000 - 120,
      },
      {
        ctx: baseCtx(['workspace_read', 'workspace_propose_replace', 'workspace_apply_replace'], {
          executionProfile: 'compact-memory/skills/1',
        }),
        snapshot: mkSnap(),
        compactPreview: {
          summary: { id: UUID(7), revision: '1', text: '已汇总前文要点。', message_ids: [] },
          used_tokens: 120,
        },
        expectedRemaining: 8000 - 120 - 120,
      },
      {
        ctx: baseCtx(['browser_use'], { browserUse: true }),
        snapshot: null,
        expectedRemaining: 8000,
      },
    ];
    for (const c of cases) {
      const start = buildHarnessStart(
        c.ctx as never,
        c.snapshot as never,
        [],
        (c.approval ?? null) as never,
        c.compactPreview as never,
      );
      const state = new RuntimeState(start);
      const preview = c.compactPreview ? state.preview() : null;
      const messages = preview ? preview.messages : rebuildRuntimeMessages(state.context);
      const remaining = preview
        ? preview.remaining_tokens
        : state.budget.tokensKnown
          ? Math.max(0, state.budget.maxTokens - state.budget.knownTokens)
          : null;
      const maxOut = preview
        ? preview.max_output_tokens
        : Math.min(start.context_policy.completion_cap, remaining ?? Infinity);
      const payload = JSON.stringify({
        tools: start.tools,
        messages,
        remaining_tokens: remaining,
        max_output_tokens: maxOut,
        context_policy: start.context_policy,
      });
      expect(remaining).toBe(c.expectedRemaining);
      expect(maxOut).toBe(512);
      expect(start.tools.length).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(payload, 'utf8')).toBeLessThanOrEqual(512 * 1024);
      for (const name of newTools) expect(payload).not.toContain(name);
      expect(payload).not.toContain('emailWriteTargets');
      expect(payload).not.toContain('emailReadScope');
      expect(payload).not.toContain('calendarWriteTarget');
    }
  });

  test('extractAcceptedEmailFolderRefs unwraps plain + json-base64/1 and fails closed on empty/missing uid_validity', () => {
    const folder = {
      connection_id: UUID(1),
      connection_grant_revision: UUID(2),
      folder_id: UUID(3),
      folder_grant_revision: UUID(4),
      folder_name: 'INBOX',
      uid_validity: 7,
    };
    const plain = { status: 'ok', result: { kind: 'email_search_read', folders: [folder] } };
    const encoded = {
      encoding: 'json-base64/1',
      data: Buffer.from(
        JSON.stringify({ ...plain, result: { ...plain.result, note: 'a\u0000b' } }),
      ).toString('base64'),
    };
    expect(extractAcceptedEmailFolderRefs(plain)).toHaveLength(1);
    expect(extractAcceptedEmailFolderRefs(encoded)).toEqual(extractAcceptedEmailFolderRefs(plain));
    expect(extractAcceptedEmailFolderRefs({ encoding: 'unknown/1', data: 'abc' })).toBeNull();
    expect(
      extractAcceptedEmailFolderRefs({
        status: 'ok',
        result: { kind: 'email_search_read', folders: [] },
      }),
    ).toBeNull();
    const missingUid = {
      connection_id: folder.connection_id,
      connection_grant_revision: folder.connection_grant_revision,
      folder_id: folder.folder_id,
      folder_grant_revision: folder.folder_grant_revision,
      folder_name: folder.folder_name,
    };
    expect(
      extractAcceptedEmailFolderRefs({
        status: 'ok',
        result: { kind: 'email_search_read', folders: [missingUid] },
      }),
    ).toBeNull();
    expect(
      extractAcceptedEmailFolderRefs({
        status: 'ok',
        result: { kind: 'email_search_read', folders: [{ ...missingUid, uid_validity: null }] },
      }),
    ).toHaveLength(1);
    expect(
      ThreadEventSchema.safeParse({
        protocol_version: 'v2',
        seq: 2,
        type: 'card.proposed',
        request_id: 'req-1',
        payload: {
          conversation_id: UUID(1),
          run_id: UUID(2),
          card_id: `external-action-proposal:${UUID(3)}`,
          schema_version: 'external_action_proposal/v1',
          approval_kind: 'external_action',
          approval_id: UUID(3),
          action_kind: 'email_send',
          presentation_hash: 'a'.repeat(64),
          expires_at: '2026-12-25T00:00:00.000Z',
        },
      }).success,
    ).toBe(true);
  });
});
