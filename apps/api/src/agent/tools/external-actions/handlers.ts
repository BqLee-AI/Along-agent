import type { Pool, PoolClient } from 'pg';
import {
  EmailSearchReadPayloadSchema,
  type ExternalAction,
  type ExternalActionProposalReceipt,
} from '@along/contracts';
import { normalizeTime } from '../../../features/time/public.js';
import {
  createExternalAction,
  isCalendarActionSupportedForProposal,
  readExternalActionProposalReceipt,
} from '../../../features/approvals/public.js';
import {
  createEmailConnectorService,
  lockLocalEmailFolderGrant,
  normalizeEmailAddressIdentity,
} from '../../../features/email-connectors/public.js';
import { forbidden } from '../../../platform/errors.js';
import { ApplicationError } from '../../../platform/errors.js';
import type { InvocationInput, ToolContext, ToolOutcome, ToolResult } from '../contracts.js';
import { executeReadOnlyInvocation } from '../invocations/invocations.js';
import { readInvocationSnapshots } from '../invocations/accept.js';
import { TOOL_INPUT_SCHEMAS } from '../schemas.js';

const PROPOSAL_TTL_MS = 24 * 60 * 60_000;

function denied(code: string, message: string): ToolResult {
  return { status: 'denied', error: { code, message } };
}

function failed(code: string, message: string): ToolResult {
  return { status: 'failed', error: { code, message } };
}

/**
 * Re-verify every folder ref carried by an `email_search_read` result against
 * the Run's frozen scope and current local PG grants (`FOR SHARE OF c, f`).
 */
async function validateEmailReadFoldersLocally(
  client: PoolClient,
  ctx: ToolContext,
  result: ToolResult,
): Promise<boolean> {
  if (result.status !== 'ok' || result.result.kind !== 'email_search_read') return true;
  const frozenByFolder = ctx.emailReadScope
    ? new Map(ctx.emailReadScope.map((entry) => [entry.folderId.toLowerCase(), entry]))
    : null;
  if (frozenByFolder && frozenByFolder.size === 0) return false;
  for (const folder of result.result.folders) {
    if (frozenByFolder) {
      const frozen = frozenByFolder.get(folder.folder_id.toLowerCase());
      if (
        !frozen ||
        frozen.connectionId.toLowerCase() !== folder.connection_id.toLowerCase() ||
        frozen.connectionGrantRevision.toLowerCase() !==
          folder.connection_grant_revision.toLowerCase() ||
        frozen.folderGrantRevision.toLowerCase() !== folder.folder_grant_revision.toLowerCase() ||
        frozen.folderName !== folder.folder_name
      ) {
        return false;
      }
    }
    const ok = await lockLocalEmailFolderGrant(client, ctx.ownerId, {
      connectionId: folder.connection_id,
      connectionGrantRevision: folder.connection_grant_revision,
      folderId: folder.folder_id,
      folderGrantRevision: folder.folder_grant_revision,
      folderName: folder.folder_name,
    });
    if (!ok) return false;
  }
  return true;
}

/**
 * Bounded read-only IMAP search tool (`executionKind: 'read_only'`, non-parallel).
 * Never uses `non_transactional` so pre-dispatch failures cannot leave durable `unknown`.
 */
export async function invokeEmailSearchRead(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
): Promise<ToolOutcome> {
  const emailStanding = ctx.emailStanding ?? createEmailConnectorService(pool).standing;
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async (frozen) => {
      const parsed = TOOL_INPUT_SCHEMAS.email_search_read.safeParse(input.args);
      if (!parsed.success) {
        return denied('TOOL_INPUT_INVALID', '邮件查询参数无效。');
      }
      if (!frozen.emailReadScope || frozen.emailReadScope.length === 0) {
        return denied('TOOL_FORBIDDEN', '本轮没有已冻结的邮箱读取授权范围。');
      }
      try {
        const result = await emailStanding.searchRead({
          ownerId: frozen.ownerId,
          connectionIds: parsed.data.connection_ids,
          folderIds: parsed.data.folder_ids,
          lookbackDays: parsed.data.lookback_days,
          maxMessages: parsed.data.max_messages,
          frozenScope: frozen.emailReadScope,
          frozenMaxLookbackDays: frozen.frozenMaxLookbackDays,
          frozenMaxMessages: frozen.frozenMaxMessages,
          assertPermitted: async () => {
            frozen.signal?.throwIfAborted();
          },
        });
        const payload = EmailSearchReadPayloadSchema.parse({
          kind: 'email_search_read',
          lookback_days: result.lookbackDays,
          max_messages: result.maxMessages,
          returned_count: result.returnedCount,
          truncated_by_limit: result.truncatedByLimit,
          messages: result.messages.map((m) => ({
            connection_id: m.connectionId,
            folder_id: m.folderId,
            folder_name: m.folderName,
            uid_validity: m.uidValidity,
            uid: m.uid,
            email_address_normalized: m.emailAddressNormalized,
            message_id: m.messageId,
            in_reply_to: [...m.inReplyTo],
            references: [...m.references],
            header_status: m.headerStatus,
            from: m.from,
            subject: m.subject,
            date: m.date,
            unread: m.unread,
            starred: m.starred,
            text_excerpt: m.textExcerpt,
            truncated: m.truncated,
          })),
          folders: result.folders.map((f) => ({
            connection_id: f.connectionId,
            connection_grant_revision: f.connectionGrantRevision,
            folder_id: f.folderId,
            folder_grant_revision: f.folderGrantRevision,
            folder_name: f.folderName,
            uid_validity: f.uidValidity,
            total_matched: f.totalMatched,
            returned_count: f.returnedCount,
            truncated_by_limit: f.truncatedByLimit,
          })),
        });
        return { status: 'ok', result: payload };
      } catch (error) {
        if (error instanceof ApplicationError) {
          if (error.errorCode === 'FORBIDDEN') {
            return denied('TOOL_FORBIDDEN', error.message);
          }
          return failed(error.errorCode, error.message);
        }
        return failed('EMAIL_READ_FAILED', '邮件只读检索暂时失败。');
      }
    },
    async (client, observed) => {
      if (!(await validateEmailReadFoldersLocally(client, ctx, observed))) {
        throw forbidden('邮箱读取授权已变更或撤销，拒绝接受此邮件结果。');
      }
    },
    async (client, accepted) => validateEmailReadFoldersLocally(client, ctx, accepted),
  );
}

async function buildReceipt(
  client: PoolClient,
  ownerId: string,
  approvalId: string,
): Promise<ExternalActionProposalReceipt> {
  const persisted = await readExternalActionProposalReceipt(client, ownerId, approvalId);
  if (!persisted) throw new Error('created external action proposal missing');
  return {
    kind: 'external_action_proposal',
    approval_kind: 'external_action',
    approval_id: persisted.approval_id,
    action_kind: persisted.action_kind,
    presentation_hash: persisted.presentation_hash,
    expires_at: persisted.expires_at,
  };
}

function mapProposalError(error: unknown): ToolResult {
  if (error instanceof ApplicationError) {
    if (error.errorCode === 'VALIDATION_ERROR') return denied('TOOL_INPUT_INVALID', error.message);
    if (error.errorCode === 'FORBIDDEN' || error.errorCode === 'UNAUTHORIZED') {
      return denied('TOOL_FORBIDDEN', error.message);
    }
    if (error.errorCode === 'STATE_CONFLICT') return denied('ACTION_CONFLICT', error.message);
    if (error.errorCode === 'PAYLOAD_TOO_LARGE') return denied('PREVIEW_TOO_LARGE', error.message);
    return failed(error.errorCode, error.message);
  }
  throw error;
}

export async function runProposeEmailSend(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
  invocationId: string,
): Promise<ToolResult> {
  if (!ctx.externalActionConfig) {
    return denied('EXTERNAL_ACTION_UNAVAILABLE', '外部行动审批服务暂不可用。');
  }
  const parsed = TOOL_INPUT_SCHEMAS.propose_email_send.safeParse(args);
  if (!parsed.success) return denied('TOOL_INPUT_INVALID', '邮件提案参数无效。');
  const data = parsed.data;
  // Resolve target SMTP write connection, grant revision, and sender strictly from
  // host-frozen write targets when available so the model never guesses UUIDs (P1-03).
  const frozenTargets = ctx.emailWriteTargets ?? [];
  let targetConnectionId = data.target_connection_id;
  let targetGrantRevision = data.target_grant_revision;
  let resolvedSender = data.sender ? normalizeEmailAddressIdentity(data.sender) : undefined;
  if (frozenTargets.length > 0) {
    let matched = targetConnectionId
      ? frozenTargets.find(
          (t) => t.connectionId.toLowerCase() === targetConnectionId!.toLowerCase(),
        )
      : frozenTargets.length === 1
        ? frozenTargets[0]
        : undefined;
    // With multiple SMTP write grants, allow matching strictly by explicit normalized
    // sender address so the model never has to guess a connection UUID (P1-03).
    if (!matched && !targetConnectionId && resolvedSender) {
      const bySender = frozenTargets.filter(
        (t) => normalizeEmailAddressIdentity(t.senderAddress) === resolvedSender,
      );
      if (bySender.length === 1) matched = bySender[0];
    }
    if (!matched) {
      const choices = frozenTargets
        .map((t) => `${normalizeEmailAddressIdentity(t.senderAddress)}`)
        .join(', ');
      return denied(
        'TOOL_FORBIDDEN',
        targetConnectionId
          ? '所选 SMTP 写连接不在本轮冻结授权范围内。'
          : `存在多个可用 SMTP 发信连接，请指定 sender 或 target_connection_id（可选：${choices}）。`,
      );
    }
    if (
      targetGrantRevision &&
      targetGrantRevision.toLowerCase() !== matched.grantRevision.toLowerCase()
    ) {
      return denied('TOOL_FORBIDDEN', 'SMTP 写授权代次已变更或与冻结授权不一致。');
    }
    // Reject explicit conflicting sender instead of silently overwriting it with the target's address (P1-9).
    if (resolvedSender && normalizeEmailAddressIdentity(matched.senderAddress) !== resolvedSender) {
      return denied('TOOL_FORBIDDEN', '显式指定的发件地址与所选 SMTP 写授权不一致。');
    }
    targetConnectionId = matched.connectionId;
    targetGrantRevision = matched.grantRevision;
    resolvedSender = normalizeEmailAddressIdentity(matched.senderAddress);
  }
  if (!targetConnectionId || !targetGrantRevision || !resolvedSender) {
    return denied('TOOL_FORBIDDEN', '缺少本轮冻结的有效 SMTP 发信授权目标。');
  }
  const envelopeRecipients = data.envelope_recipients?.length
    ? data.envelope_recipients
    : [...new Set([...data.to, ...data.cc, ...data.bcc])];
  const action: ExternalAction = {
    kind: 'email_send',
    sender: resolvedSender,
    envelope_recipients: envelopeRecipients,
    to: data.to,
    cc: data.cc,
    bcc: data.bcc,
    subject: data.subject,
    body: data.body,
  };

  let sourceEmailEvidence: Record<string, unknown> | null = null;
  if (data.reply_mode === 'single' || data.reply_mode === 'thread') {
    if (
      !data.source_invocation_id ||
      !data.source_email_uid ||
      !data.source_folder_id ||
      !data.source_connection_id
    ) {
      return denied(
        'MISSING_CORRELATION_IDENTITY',
        '回复原邮件必须引用本轮已接受的 email_search_read 回执与原邮件定位。',
      );
    }
    const snapshots = await readInvocationSnapshots(client, ctx, [data.source_invocation_id]);
    const snap = snapshots[0];
    if (
      !snap ||
      snap.tool_id !== 'email_search_read' ||
      snap.result.status !== 'ok' ||
      snap.result.result.kind !== 'email_search_read'
    ) {
      return denied('MISSING_SOURCE_EVIDENCE', '引用的邮件读取回执不存在或已失效。');
    }
    const msg = snap.result.result.messages.find(
      (m) =>
        m.connection_id === data.source_connection_id &&
        m.folder_id === data.source_folder_id &&
        m.uid === data.source_email_uid,
    );
    const folder = snap.result.result.folders.find(
      (f) => f.connection_id === data.source_connection_id && f.folder_id === data.source_folder_id,
    );
    if (!msg || !folder) {
      return denied('MISSING_SOURCE_EVIDENCE', '无法在已接受的邮件回执中定位原邮件。');
    }
    sourceEmailEvidence = {
      source_invocation_id: data.source_invocation_id,
      connection_id: folder.connection_id,
      connection_grant_revision: folder.connection_grant_revision,
      folder_id: folder.folder_id,
      folder_grant_revision: folder.folder_grant_revision,
      folder_name: folder.folder_name,
      uid_validity: msg.uid_validity,
      uid: msg.uid,
      email_address_normalized: msg.email_address_normalized,
      message_id: msg.message_id,
      in_reply_to: msg.in_reply_to,
      references: msg.references,
      header_status: msg.header_status,
    };
  }

  try {
    const ref = await createExternalAction(client, ctx.externalActionConfig, ctx.ownerId, {
      source: { kind: 'conversation', invocation_id: invocationId },
      target_connection_id: targetConnectionId,
      target_grant_revision: targetGrantRevision,
      action,
      expires_at: new Date(Date.now() + PROPOSAL_TTL_MS),
      source_claim: {
        kind: 'conversation',
        conversation_id: ctx.conversationId,
        run_id: ctx.runId,
        invocation_id: invocationId,
        reply_mode: data.reply_mode,
        email_evidence: sourceEmailEvidence,
      },
    });
    return { status: 'ok', result: await buildReceipt(client, ctx.ownerId, ref.approval_id) };
  } catch (error) {
    return mapProposalError(error);
  }
}

export async function runProposeFeishuCalendarEvent(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
  invocationId: string,
): Promise<ToolResult> {
  if (!ctx.externalActionConfig) {
    return denied('EXTERNAL_ACTION_UNAVAILABLE', '外部行动审批服务暂不可用。');
  }
  const parsed = TOOL_INPUT_SCHEMAS.propose_feishu_calendar_event.safeParse(args);
  if (!parsed.success) return denied('TOOL_INPUT_INVALID', '日程提案参数无效。');
  const data = parsed.data;
  // Resolve target Feishu calendar write connection & grant revision from host-frozen target (P1-03).
  let calConnectionId = data.target_connection_id;
  let calGrantRevision = data.target_grant_revision;
  if (ctx.calendarWriteTarget) {
    if (
      calConnectionId &&
      calConnectionId.toLowerCase() !== ctx.calendarWriteTarget.connectionId.toLowerCase()
    ) {
      return denied('TOOL_FORBIDDEN', '所选飞书日历写连接不在本轮冻结授权范围内。');
    }
    if (
      calGrantRevision &&
      calGrantRevision.toLowerCase() !== ctx.calendarWriteTarget.grantRevision.toLowerCase()
    ) {
      return denied('TOOL_FORBIDDEN', '飞书日历写授权代次已变更或与冻结授权不一致。');
    }
    calConnectionId = ctx.calendarWriteTarget.connectionId;
    calGrantRevision = ctx.calendarWriteTarget.grantRevision;
  }
  if (!calConnectionId || !calGrantRevision) {
    return denied('TOOL_FORBIDDEN', '缺少本轮冻结的有效飞书日历写授权目标。');
  }
  if (!ctx.timeContext.available) {
    return failed('TZDB_UNAVAILABLE', '时区规则暂不可用，无法归一化日程时间。');
  }
  const tz = data.timezone_hint ?? ctx.confirmedTimezone;
  if (!tz) {
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: 'MISSING_TIMEZONE',
        phrase_key: 'calendar_missing_timezone',
        text: '请明确日程所在时区后再创建日程提案。',
      },
    };
  }
  const resolveBound = (raw: string) =>
    normalizeTime(ctx.timeContext, {
      raw_text: raw,
      anchorReceivedAtUtc: ctx.anchorReceivedAtUtc,
      receivedAtUtc: ctx.receivedAtUtc,
      confirmedTimezone: tz,
      foldChoice: ctx.foldChoice,
    });
  const start = resolveBound(data.start_raw_time_text);
  if (start.kind === 'error')
    return { status: 'ok', result: { kind: 'time_error', error: start.error } };
  if (start.kind === 'clarify') {
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: start.classified.reason ?? 'TIME_UNCLEAR',
        phrase_key: 'calendar_start_time_unclear',
        text: '日程开始时间不明确，请补充具体日期、时刻和时区。',
      },
    };
  }
  const end = resolveBound(data.end_raw_time_text);
  if (end.kind === 'error')
    return { status: 'ok', result: { kind: 'time_error', error: end.error } };
  if (end.kind === 'clarify') {
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: end.classified.reason ?? 'TIME_UNCLEAR',
        phrase_key: 'calendar_end_time_unclear',
        text: '日程结束时间不明确，请补充具体日期、时刻和时区。',
      },
    };
  }
  const toBound = (r: typeof start) => ({
    wall_time: r.wall_time,
    timezone_id: r.timezone_id,
    utc: r.normalized.fire_at_utc,
    display: `${r.wall_time} (${r.timezone_id})`,
  });
  const [startBound, endBound] = [toBound(start), toBound(end)];
  if (Date.parse(endBound.utc) <= Date.parse(startBound.utc)) {
    return denied('TOOL_INPUT_INVALID', '日程结束时间必须晚于开始时间。');
  }
  const action: ExternalAction = {
    kind: 'feishu_calendar_upsert',
    mode: 'create',
    calendar_id: data.calendar_id,
    event_id: null,
    base_version: null,
    title: data.title,
    description: data.description,
    start: startBound,
    end: endBound,
    participants: [],
    invitation_effect: data.invitation_effect,
  };
  if (!isCalendarActionSupportedForProposal(action)) {
    return denied(
      'UNSUPPORTED_ACTION',
      '飞书日历当前仅支持新建日程，不支持更新、参与人或发送邀请。',
    );
  }
  try {
    const ref = await createExternalAction(client, ctx.externalActionConfig, ctx.ownerId, {
      source: { kind: 'conversation', invocation_id: invocationId },
      target_connection_id: calConnectionId,
      target_grant_revision: calGrantRevision,
      action,
      expires_at: new Date(Date.now() + PROPOSAL_TTL_MS),
      source_claim: {
        kind: 'conversation',
        conversation_id: ctx.conversationId,
        run_id: ctx.runId,
        invocation_id: invocationId,
      },
    });
    return { status: 'ok', result: await buildReceipt(client, ctx.ownerId, ref.approval_id) };
  } catch (error) {
    return mapProposalError(error);
  }
}
