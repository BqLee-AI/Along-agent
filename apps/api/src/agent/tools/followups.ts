import { TrustedExecutionContextSchema, type TrustedExecutionContext } from '@along/contracts';
import { addElapsed } from '@along/time-core';
import type { PoolClient } from 'pg';
import {
  cancelFollowup,
  listFollowups,
  registerFollowup,
  followupReceipt,
  followupView,
  readFollowupPage,
} from '../../features/followups/public.js';
import { normalizeTime } from '../../features/time/public.js';
import { ApplicationError } from '../../platform/errors.js';
import type { ToolContext, ToolResult } from './contracts.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const WINDOW_SECONDS = 24 * 3600;
const sourceHelp = '请直接告诉我何时复查哪份工作区资料，并说明只在什么条件出现时通知你本人。';
const timeHelp = '请给明确的未来日期、时刻和时区，或者明确几分钟、几小时后复查。';
const cancelHelp = '请明确要取消的复查，指出资料路径或查询结果里的编号。';

function clarify(reason: string, text: string, phrase = reason): ToolResult {
  return { status: 'ok', result: { kind: 'clarify', reason, phrase_key: phrase, text } };
}

function denied(message: string): ToolResult {
  return { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message } };
}

async function readSource(client: PoolClient, ctx: ToolContext) {
  const {
    rows: [source],
  } = await client.query<{ id: string; content: string; trusted: unknown }>(
    `SELECT m.id,m.content,r.frozen_context->'trustedExecutionContext' AS trusted
     FROM agent_runs r
     JOIN messages m ON m.id=r.input_message_id AND m.owner_id=r.owner_id
       AND m.conversation_id=r.conversation_id AND m.role='user' AND m.source_run_id IS NULL
     WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3 AND r.execution='harness'
       AND r.frozen_context->>'authorization_revision'='delegation/1'
       AND r.frozen_context->'followup' IS NULL`,
    [ctx.runId, ctx.ownerId, ctx.conversationId],
  );
  const trusted = TrustedExecutionContextSchema.safeParse(source?.trusted);
  return source && trusted.success && source.id === trusted.data.input_message_id
    ? { content: source.content, trusted: trusted.data }
    : null;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const durationPattern = /^(\d{1,8})\s*(秒|分钟|小时|seconds?|minutes?|hours?)$/iu;

function durationSeconds(text: string): number | null {
  const duration = durationPattern.exec(text);
  if (!duration) return null;
  const unit = duration[2]!.toLowerCase();
  const multiplier =
    unit === '小时' || unit.startsWith('hour')
      ? 3600
      : unit === '分钟' || unit.startsWith('minute')
        ? 60
        : 1;
  const seconds = Number(duration[1]) * multiplier;
  return seconds > 0 ? seconds : null;
}

// Recognize the order of the request clauses and bind each extracted span to its
// role. A substring match alone would accept an example, a negation, or a partial condition.
function matchSource(
  text: string,
  input: { path: string; condition: string; raw_time_text: string },
): { condition: string; window: number } | null {
  const time = escapeRegex(input.raw_time_text);
  const predicate = '[^\\r\\n“”「」"`，,。.!?！？;；]{1,1000}?';
  const escapedPath = escapeRegex(input.path);
  const path = `(?:${escapedPath}|\`${escapedPath}\`|「${escapedPath}」|“${escapedPath}”)`;
  const cnAction = '(?:(?:帮我|请你|请帮我|请)\\s*)?(?:再)?(?:复查|检查|核对|看一下|看看)(?:一下)?';
  const cnNotify =
    `(?<whenClause>(?:只在|仅在|只有在|在)\\s*(?<when>${predicate}))\\s*(?:时才?|才)\\s*(?:通知|告诉|告知|提醒)我` +
    `|(?<ifClause>(?:如果|若)\\s*(?<ifCondition>${predicate}))\\s*(?:的话\\s*)?(?:[,，]\\s*)?(?:(?:就|才)\\s*)?(?:通知|告诉|告知|提醒)我`;
  const cnWindow =
    '(?:\\s*[,，。；]\\s*(?:复查)?有效期(?:为|是)?\\s*(?<window>\\d{1,8}\\s*(?:秒|分钟|小时)))?';
  const cnSource = new RegExp(
    `^(?:(?:(?:请帮我|帮我|请你|请)?在|到|请)?\\s*${time}\\s*${cnAction}\\s*${path}` +
      `|${cnAction}\\s*在?${time}\\s*${path}` +
      `|${cnAction}\\s*${path}\\s*[,，]\\s*(?:时间是|安排在|定在)\\s*${time})` +
      `\\s*(?:这份(?:文档|资料)\\s*)?[,，；]\\s*(?<clause>${cnNotify})${cnWindow}\\s*[。！!]?$`,
    'u',
  );
  const enSource = new RegExp(
    `^(?:[Pp]lease\\s+)?(?:[Rr]echeck|[Rr]eview|[Cc]heck)\\s+${path}` +
      `\\s+(?:at\\s+|on\\s+)?${time}\\s*[,;]?\\s+and\\s+(?:(?:notify|tell) me|let me know)` +
      `\\s+(?<clause>(?:only\\s+)?if\\s+(?<english>${predicate}))(?:\\s*[,;.]\\s*(?:check )?expires after\\s+` +
      `(?<window>\\d{1,8}\\s*(?:seconds?|minutes?|hours?)))?\\s*[.!]?$`,
    'u',
  );
  const groups = (cnSource.exec(text.trim()) ?? enSource.exec(text.trim()))?.groups;
  if (!groups) return null;
  const condition = (groups.when ?? groups.ifCondition ?? groups.english)!.trim();
  if (!condition) return null;
  // A model may quote the predicate, its introducing words, or the whole notification clause.
  if (![condition, groups.whenClause, groups.ifClause, groups.clause].includes(input.condition))
    return null;
  const window = groups.window ? durationSeconds(groups.window) : WINDOW_SECONDS;
  return window !== null && window <= WINDOW_SECONDS ? { condition, window } : null;
}

// time-core interprets a date embedded in prose. Require this span to be a
// standalone time first, so a model cannot consume extra words as part of the time.
const date = '(?:今天|明天|后天|\\d{4}-\\d{2}-\\d{2}|\\d{4}年\\d{1,2}月\\d{1,2}[日号])';
const clock =
  '(?:上午|下午|中午|晚上|凌晨|早晨|早上|午夜|半夜)?\\s*(?:\\d{1,2}:\\d{2}(?::\\d{2})?|[\\d零〇一二两三四五六七八九十]+点(?:半|[\\d零〇一二两三四五六七八九十]+分?)?)';
const zone = '(?:[\\p{Script=Han}]{1,12}时间|[A-Za-z_]+(?:/[A-Za-z0-9_+-]+)+)';
const wallTime = new RegExp(
  `^(?:${zone}\\s*)?${date}[ T]*${clock}(?:\\s*${zone}|\\s*[（(]\\s*${zone}\\s*[）)])?$`,
  'u',
);

function followupTime(
  ctx: ToolContext,
  trusted: TrustedExecutionContext,
  raw: string,
): { utc: string; failure?: never } | { utc?: never; failure: ToolResult } {
  const elapsed =
    /^(?:(\d{1,8}\s*(?:秒|分钟|小时))后|in\s+(\d{1,8}\s*(?:seconds?|minutes?|hours?)))$/iu.exec(
      raw,
    );
  if (elapsed) {
    if (trusted.time_capabilities.elapsed_revision !== 'elapsed/1')
      return { failure: clarify('FOLLOWUP_TIME_UNCLEAR', timeHelp) };
    const seconds = durationSeconds(elapsed[1] ?? elapsed[2]!);
    const utc = seconds === null ? null : addElapsed(trusted.received_at_utc, seconds);
    return utc ? { utc } : { failure: clarify('FOLLOWUP_TIME_UNCLEAR', timeHelp) };
  }
  const time = raw.replace(/^tomorrow(?: at)? /iu, '明天').replace(/^today(?: at)? /iu, '今天');
  if (!wallTime.test(time)) return { failure: clarify('FOLLOWUP_TIME_UNCLEAR', timeHelp) };
  const normalized = normalizeTime(ctx.timeContext, {
    raw_text: time,
    anchorReceivedAtUtc: trusted.received_at_utc,
    receivedAtUtc: trusted.received_at_utc,
    confirmedTimezone: trusted.timezone?.timezone_id ?? null,
    foldChoice: ctx.foldChoice,
  });
  if (normalized.kind === 'error')
    return { failure: { status: 'ok', result: { kind: 'time_error', error: normalized.error } } };
  if (normalized.kind === 'clarify')
    return {
      failure: clarify(
        normalized.classified.reason ?? 'FOLLOWUP_TIME_UNCLEAR',
        timeHelp,
        normalized.classified.phrase_key,
      ),
    };
  return { utc: normalized.normalized.fire_at_utc };
}

export async function runRegisterFollowup(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS.register_followup.safeParse(args);
  if (!parsed.success || !ctx.allowlist.includes('workspace_read'))
    return denied('复查参数或资料读取权限不合法。');
  const input = parsed.data;
  const source = await readSource(client, ctx);
  const request = source && matchSource(source.content, input);
  if (!source || !request) return clarify('FOLLOWUP_SOURCE_UNCLEAR', sourceHelp);
  const matches = source.trusted.workspaces.filter(({ readable_paths }) =>
    readable_paths.includes(input.path),
  );
  if (matches.length > 1)
    return clarify(
      'FOLLOWUP_DOCUMENT_AMBIGUOUS',
      '多个工作区有同名资料。请选择一个工作区后重述复查要求。',
    );
  if (matches[0]?.workspace_id !== input.workspace_id)
    return denied('没有该工作区资料的读取权限。');
  const time = followupTime(ctx, source.trusted, input.raw_time_text);
  if (time.failure) return time.failure;
  const expires = addElapsed(time.utc, request.window);
  if (!expires) return clarify('FOLLOWUP_TIME_UNCLEAR', timeHelp);
  try {
    const row = await registerFollowup(client, {
      ownerId: ctx.ownerId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      workspaceId: input.workspace_id,
      path: input.path,
      condition: request.condition,
      dueAt: new Date(time.utc),
      expiresAt: new Date(expires),
    });
    return { status: 'ok', result: { kind: 'followup_registered', ...followupReceipt(row) } };
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    if (error.errorCode === 'FORBIDDEN') return denied('复查授权已失效。');
    if (error.errorCode === 'VALIDATION_ERROR')
      return clarify('FOLLOWUP_DUE_PASSED', '登记时指定的复查时间已经过去。请给一个新的复查时间。');
    if (error.errorCode === 'STATE_CONFLICT')
      return clarify(
        'FOLLOWUP_ALREADY_REGISTERED',
        '此条委托已有一项复查登记，请查询本会话的复查。',
      );
    throw error;
  }
}

export async function runListFollowups(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS.list_followups.safeParse(args);
  if (!parsed.success) return denied('复查查询参数不合法。');
  return {
    status: 'ok',
    result: await readFollowupPage(
      client,
      ctx.ownerId,
      ctx.conversationId,
      parsed.data.after_followup_id,
    ),
  };
}

function cancelTarget(text: string): string | null {
  const source = text.trim().replace(/[。.!！]$/u, '');
  const match =
    /^(?:请(?:帮我)?|帮我)?\s*(?:取消|撤销)\s*(?:复查\s+(.+)|(.+?)\s*(?:的|这条)?\s*复查)$/u.exec(
      source,
    ) ??
    /^(?:please\s+)?cancel\s+(?:the\s+)?(?:recheck|followup|follow-up)(?:\s+for)?\s+(.+)$/iu.exec(
      source,
    );
  let target = (match?.[1] ?? match?.[2])?.trim();
  if (!target || /[\r\n,，。;；!?！？]/u.test(target)) return null;
  if (/^`[^`]+`$|^「[^」]+」$|^“[^”]+”$/u.test(target)) target = target.slice(1, -1);
  return target;
}

export async function runCancelFollowup(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS.cancel_followup.safeParse(args);
  if (!parsed.success) return denied('复查取消参数不合法。');
  const source = await readSource(client, ctx);
  const target = source && cancelTarget(source.content);
  if (!target) return clarify('FOLLOWUP_TARGET_UNCLEAR', cancelHelp);
  const id = parsed.data.followup_id;
  if (target.toLowerCase() !== id.toLowerCase()) {
    const candidates = await listFollowups(client, ctx.ownerId, ctx.conversationId, {
      path: target,
    });
    if (candidates.length !== 1 || candidates[0]!.id !== id)
      return clarify('FOLLOWUP_TARGET_UNCLEAR', cancelHelp);
  }
  try {
    const row = await cancelFollowup(client, ctx.ownerId, ctx.conversationId, id);
    if (row.status !== 'cancelled' || row.runId !== null)
      throw new Error('invalid cancellation receipt');
    return {
      status: 'ok',
      result: {
        kind: 'followup_cancelled',
        followup: {
          ...followupView(row),
          status: row.status,
          run_id: row.runId,
          outcome: null,
          delivery_status: null,
          receipt_id: null,
        },
      },
    };
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    if (error.errorCode === 'NOT_FOUND') return clarify('FOLLOWUP_TARGET_UNCLEAR', cancelHelp);
    if (error.errorCode === 'STATE_CONFLICT')
      return clarify('FOLLOWUP_ALREADY_SETTLED', '这项复查已无法取消，请查询它的实际状态。');
    throw error;
  }
}
