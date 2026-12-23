import type { PoolClient } from 'pg';
import { normalizeTime } from '../../../features/time/public.js';
import { addElapsed, classifyEntry, reminderDateExpression, utcToLocal } from '@along/time-core';
import { readReminderDateInput } from '../../../features/conversations/public.js';
import {
  readActiveSameNoteTasks,
  readCancelTaskCandidate,
  readToolTaskList,
  readOccurrenceCancellationCandidates,
  cancelReminderWithinTransaction,
  createTaskWithinTransaction,
  lockTaskCreationScope,
} from '../../../features/tasks/public.js';
import { readCancellationScopeInput } from '../../run/continuation/target.js';
import {
  cancellationScopeIncludes,
  candidatesInCancellationRequest,
  isBoundedCancellationForNote,
  renderCancellationClarification,
} from './reminder-cancel-scope.js';
import { PaginatedListTasksInputSchema, TOOL_INPUT_SCHEMAS } from '../schemas.js';
import { readRunTimezoneSettings } from '../evidence/run-evidence.js';
import { ApplicationError } from '../../../platform/errors.js';
import { canPaginateTaskList, type ToolContext, type ToolResult } from '../contracts.js';
import { lockRunBotScope } from '../../../features/bots/public.js';
import { readRunSkillScope } from '../skill-scope.js';
import { permitsRunTool, readRunPolicy } from '../run-policy.js';
import type { ToolExecution } from '../handler-common.js';

const CLARIFY_TEXT: Record<string, string> = {
  ASK_YEAR: '请给年份：日期需要年份才能排期，请补充年份（如 2026 年 10 月 17 日 09:20）。',
  ASK_TIMEZONE: '请给时区：按哪个时区排？（如 Asia/Shanghai；本次确认只用于本次）',
  ASK_TIMEZONE_ALIAS: '这个时区别名认不出来；请给规范 IANA 时区，如 Asia/Shanghai。',
  ASK_DAYPART: '请给明确的时刻；如果用“几点”表达，请说明上午、下午或晚上。',
  ASK_DATE: '请给这条提醒的具体日期，或明确说今天、明天。',
  ASK_DATE_RECONFIRM: '跨天了，请重新给具体日期。',
  ASK_REMINDER_CONTENT: '请给这条提醒的具体事项。',
  ASK_FOLD: '结构化选择与原文冲突，请明确第一次或第二次并重新选择。',
  RANGE_UNSUPPORTED: '范围无法唯一排触发点，请给准确时刻；v0 不支持范围提醒。',
  NO_CALENDAR: 'v0 不读日历不监测空闲，这次不保存；请给明确日期时间时区。',
  ASK_EXACT_TIME: '请给准确的日期和时间；v0 不支持“尽快/晚点”。',
};

export async function runCreateReminder(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
  invocationId: string,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS.create_reminder.safeParse(args);
  if (!parsed.success || ctx.authorizationRevision !== 'delegation/1')
    return {
      status: 'denied',
      error: { code: 'TOOL_FORBIDDEN', message: '创建参数或运行授权不合法。' },
    };
  const input = parsed.data;
  const authority = await readReminderDateInput(client, ctx);
  if (!authority || authority.source.kind === 'unresolved')
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: 'DATE_SOURCE_UNCLEAR',
        phrase_key: 'ASK_EXACT_TIME',
        text: '请完整重述这条提醒的日期、时间、时区和事项。',
      },
    };
  const sourceText = authority.clarificationText ?? authority.originalText;
  if (authority.source.kind !== 'clarification' && !sourceText.includes(input.raw_time_text))
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: 'DATE_SOURCE_UNCLEAR',
        phrase_key: 'ASK_EXACT_TIME',
        text: '时间必须引用本次请求或可信同目标补充，不猜测日期和时刻。',
      },
    };
  const settings = await readRunTimezoneSettings(client, ctx);
  let timezone =
    input.timezone_hint ??
    (settings.length ? settings[settings.length - 1]!.timezone_id : ctx.confirmedTimezone);
  const now = (
    await client.query<{ now: string }>(
      `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS now`,
    )
  ).rows[0]!.now;
  if ('time_kind' in input) {
    const frozen = (
      await client.query<{
        revision: string | null;
        anchor: string | null;
        timezone_id: string | null;
        timezone_source: string | null;
      }>(
        `SELECT frozen_context->'trustedExecutionContext'->'time_capabilities'->>'elapsed_revision' AS revision,
                frozen_context->'trustedExecutionContext'->>'request_anchor_utc' AS anchor,
                frozen_context->'trustedExecutionContext'->'timezone'->>'timezone_id' AS timezone_id,
                frozen_context->'trustedExecutionContext'->'timezone'->>'source' AS timezone_source
         FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3`,
        [ctx.runId, ctx.ownerId, ctx.conversationId],
      )
    ).rows[0];
    if (
      frozen?.revision !== 'elapsed/1' ||
      frozen.anchor !== ctx.anchorReceivedAtUtc ||
      !sourceText.includes(input.raw_time_text)
    )
      return {
        status: 'denied',
        error: { code: 'TOOL_FORBIDDEN', message: '此运行未冻结该时间能力或来源不可信。' },
      };
    const elapsedTimezone =
      input.timezone_hint ??
      (settings.length
        ? settings[settings.length - 1]!.timezone_id
        : (frozen.timezone_id ?? ctx.confirmedTimezone));
    const explicitTimezone =
      input.timezone_hint != null ||
      (!settings.length && frozen.timezone_source === 'explicit' && frozen.timezone_id != null);
    const fireAtUtc = addElapsed(ctx.anchorReceivedAtUtc, input.duration_seconds);
    if (!fireAtUtc || fireAtUtc <= now)
      return {
        status: 'ok',
        result: {
          kind: 'clarify',
          reason: 'FIRE_TIME_PASSED',
          phrase_key: 'ASK_EXACT_TIME',
          text: '原目标时刻已过或超出可用范围，未创建；请给新的未来时间。',
        },
      };
    let wallTime = fireAtUtc.replace('T', ' ').replace('Z', '');
    let timezoneId = 'UTC';
    let offset = 0;
    let fold: 0 | 1 = 0;
    let tzdbVersion: string | null = null;
    if (elapsedTimezone && elapsedTimezone !== 'UTC') {
      if (!ctx.timeContext.available) {
        if (explicitTimezone)
          return {
            status: 'ok',
            result: {
              kind: 'time_error',
              error: { code: 'TZDB_UNAVAILABLE', message: '时区规则暂不可用。', http_status: 503 },
            },
          };
      } else {
        const zone = ctx.timeContext.aliases.aliases[elapsedTimezone] ?? elapsedTimezone;
        const local = utcToLocal(fireAtUtc, zone, ctx.timeContext.ruleset);
        if (local.kind === 'error') {
          if (explicitTimezone)
            return {
              status: 'ok',
              result: {
                kind: 'time_error',
                error: {
                  code:
                    local.error === 'UNKNOWN_TIMEZONE' ? 'UNKNOWN_TIMEZONE' : 'TZDB_UNAVAILABLE',
                  message: '无法按指定时区显示该时刻。',
                  http_status: local.error === 'UNKNOWN_TIMEZONE' ? 422 : 503,
                },
              },
            };
        } else {
          wallTime = local.wall_time.replace('T', ' ');
          timezoneId = zone;
          offset = local.offset_seconds;
          fold = local.fold;
          tzdbVersion = ctx.timeContext.tzdb_version;
        }
      }
    }
    const receipt = await createTaskWithinTransaction(client, {
      ownerId: ctx.ownerId,
      source: { invocationId },
      fireAtUtc,
      wallTime,
      timezoneId,
      fold,
      resolvedUtcOffsetSeconds: offset,
      tzdbVersion,
      timeBasis: {
        kind: 'elapsed',
        anchor_utc: ctx.anchorReceivedAtUtc,
        duration_seconds: input.duration_seconds,
        source_message_id: authority.source.inputMessageId,
        revision: 'elapsed/1',
      },
      originalNote: input.note,
      idempotencyKey: `create:${invocationId}`,
    });
    return { status: 'ok', result: { kind: 'task_created', ...receipt } };
  }
  let selectedText = input.raw_time_text;
  if (authority.source.kind === 'clarification' && ctx.timeContext.available) {
    const timeContext = ctx.timeContext;
    const supplement = sourceText.slice(authority.originalText.length).trim();
    const date = reminderDateExpression(authority.originalText);
    const classify = (text: string) =>
      classifyEntry({
        text,
        anchorReceivedAtUtc: ctx.anchorReceivedAtUtc,
        receivedAtUtc: now,
        confirmedTz: timezone ?? '',
        fold: ctx.foldChoice,
        ruleset: timeContext.ruleset,
        aliases: timeContext.aliases,
        requireCompleteReminder: true,
        reminderContent: input.note,
      });
    let trusted = classify(sourceText);
    if (trusted.reason === 'DATE_MISSING' && date) trusted = classify(`${date} ${supplement}`);
    // Inherit only missing facts. Never normalize a complete selection as the
    // whole multi-action source: its first clock belongs to a different task.
    timezone ??= trusted.timezone_id ?? null;
    let selected = classify(selectedText);
    if (selected.reason === 'DAYPART_MISSING' && supplement) {
      selectedText = `${selectedText} ${supplement}`;
      selected = classify(selectedText);
    }
    if (selected.reason === 'DATE_MISSING' && date) {
      selectedText = `${date} ${selectedText}`;
      selected = classify(selectedText);
    }
    // A composed/expanded single-date reference must still denote the trusted
    // facts. Literal per-action selections remain valid in multi-action inputs.
    if (
      !sourceText.includes(input.raw_time_text) &&
      !(
        selected.class === 'normalize_ok' &&
        trusted.class === 'normalize_ok' &&
        selected.wall_time === trusted.wall_time &&
        selected.timezone_id === trusted.timezone_id
      )
    )
      return {
        status: 'ok',
        result: {
          kind: 'clarify',
          reason: 'DATE_SOURCE_UNCLEAR',
          phrase_key: 'ASK_EXACT_TIME',
          text: '时间必须引用本次请求或可信同目标补充，不猜测日期和时刻。',
        },
      };
  }
  const result = normalizeTime(ctx.timeContext, {
    raw_text: selectedText,
    anchorReceivedAtUtc: ctx.anchorReceivedAtUtc,
    receivedAtUtc: now,
    confirmedTimezone: timezone,
    foldChoice: ctx.foldChoice,
    requireCompleteReminder: true,
    reminderContent: input.note,
  });
  if (result.kind === 'error')
    return { status: 'ok', result: { kind: 'time_error', error: result.error } };
  if (result.kind === 'clarify') {
    const phrase = result.classified.phrase_key ?? 'ASK_EXACT_TIME';
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: result.classified.reason ?? 'UNCLASSIFIED',
        phrase_key: phrase,
        text: CLARIFY_TEXT[phrase] ?? CLARIFY_TEXT.ASK_EXACT_TIME,
      },
    };
  }
  if (new Date(result.normalized.fire_at_utc).getTime() <= new Date(now).getTime())
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: 'FIRE_TIME_PASSED',
        phrase_key: 'ASK_EXACT_TIME',
        text: '原目标时刻已过，未创建；请给新的未来时间，不会自动顺延。',
      },
    };
  const receipt = await createTaskWithinTransaction(client, {
    ownerId: ctx.ownerId,
    source: { invocationId },
    fireAtUtc: result.normalized.fire_at_utc,
    wallTime: `${result.wall_time.slice(0, 10)} ${result.wall_time.slice(11, 16)}`,
    timezoneId: result.timezone_id,
    fold: result.normalized.fold,
    resolvedUtcOffsetSeconds: result.normalized.offset_seconds,
    tzdbVersion: result.tzdb_version,
    originalNote: input.note,
    idempotencyKey: `create:${invocationId}`,
  });
  return { status: 'ok', result: { kind: 'task_created', ...receipt } };
}

export async function runListTasks(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolExecution> {
  // Use the live narrowed intersection, not capabilities lost after admission.
  const policy = await readRunPolicy(client, ctx);
  const skill = await readRunSkillScope(client, ctx, await lockRunBotScope(client, ctx));
  const paginate = canPaginateTaskList(
    ctx.allowlist.filter((name) => skill.allowedTools.has(name) && permitsRunTool(name, policy)),
  );
  const parsed = (
    paginate ? PaginatedListTasksInputSchema : TOOL_INPUT_SCHEMAS.list_tasks
  ).safeParse(args ?? {});
  if (!parsed.success) {
    return {
      payload: {
        kind: 'clarify',
        reason: 'INVALID_ARGS',
        phrase_key: 'INVALID_ARGS',
        text: '工具参数不合法，已拒绝。',
      },
      errorCode: null,
    };
  }
  if ('after_task_id' in parsed.data && typeof parsed.data.after_task_id === 'string') {
    const cursor = await readCancelTaskCandidate(client, ctx.ownerId, parsed.data.after_task_id);
    if (!cursor || cursor.series_id !== null)
      return {
        payload: {
          kind: 'clarify',
          reason: 'INVALID_ARGS',
          phrase_key: 'INVALID_ARGS',
          text: '无效的任务分页游标。',
        },
        errorCode: null,
      };
  }
  const projection = await readToolTaskList(client, ctx.ownerId, {
    ...parsed.data,
    paginate,
    ...('future_only' in parsed.data && parsed.data.future_only
      ? { future_after: ctx.receivedAtUtc }
      : {}),
  });
  return {
    payload: { kind: 'list_tasks', ...projection },
    errorCode: null,
  };
}
export async function runGetTask(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS.get_task.safeParse(args);
  if (!parsed.success)
    return { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message: 'invalid task' } };
  const task = await readCancelTaskCandidate(client, ctx.ownerId, parsed.data.task_id);
  if (!task)
    return { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message: 'task not found' } };
  return {
    status: 'ok',
    result: {
      kind: 'task_detail',
      task: {
        task_id: task.id,
        note: task.original_note,
        fire_at_local_text: task.wall_time,
        timezone_id: task.timezone_id,
        state: task.state,
        ...(task.series_id !== null
          ? {
              series_id: task.series_id,
              series_revision: task.series_revision!,
              series_slot_key: task.series_slot_key!,
            }
          : {}),
      },
    },
  };
}

export async function runCancelReminder(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
  invocationId: string,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS.cancel_reminder.safeParse(args);
  if (!parsed.success)
    return { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message: 'invalid task' } };
  const task = await readCancelTaskCandidate(client, ctx.ownerId, parsed.data.task_id);
  if (!task)
    return { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message: 'task not found' } };
  const { expected_note, expected_wall_time, expected_timezone_id } = parsed.data;
  if (
    expected_note === undefined ||
    expected_wall_time === undefined ||
    expected_timezone_id === undefined ||
    expected_note !== task.original_note ||
    expected_wall_time !== task.wall_time ||
    expected_timezone_id !== task.timezone_id
  ) {
    return {
      status: 'ok',
      result: {
        kind: 'clarify',
        reason: 'TARGET_IDENTITY_REQUIRED',
        phrase_key: 'TARGET_IDENTITY_REQUIRED',
        text: '任务标识与目标名称、时间或时区未完整对应；未取消。请重新读取任务并核对，不必询问用户。',
      },
    };
  }
  const scope = await readCancellationScopeInput(client, ctx);
  if (task.series_id) {
    // A series instance is never selected just because it is the only task
    // bearing a name or belongs to a batch. An explicit date or ID must bind
    // this occurrence before the shared cancellation router takes row locks.
    await lockTaskCreationScope(client, ctx.ownerId);
    const candidates = await readOccurrenceCancellationCandidates(
      client,
      ctx.ownerId,
      task.id,
      task.original_note,
    );
    if (
      !cancellationScopeIncludes(
        scope.current,
        scope.original,
        task.original_note,
        candidates,
        task.id,
        [],
        true,
      )
    ) {
      return {
        status: 'ok',
        result: {
          kind: 'clarify',
          reason: 'TARGET_SCOPE_UNCLEAR',
          phrase_key: 'TARGET_SCOPE_UNCLEAR',
          text: `未取消。请明确仅取消哪一次（日期、时间或编号），还是停止整组重复提醒。实例：${task.wall_time} ${task.timezone_id}（编号 ${task.id}）`,
        },
      };
    }
  } else if (scope.revision === 'scope/1') {
    await lockTaskCreationScope(client, ctx.ownerId);
    const candidates = await readActiveSameNoteTasks(client, ctx.ownerId, task.original_note);
    const batch =
      /^(?:请|帮我|请帮我)?取消名称以[“"‘']([^“”"'‘’]+)[”"’']开头的(?:全部|所有)未来提醒(?:，别的提醒不要取消)?[。！!]?$/u.exec(
        scope.current.trim(),
      );
    const allFuture = /^(?:请|帮我|请帮我)?取消(?:全部|所有)未来提醒[。！!]?$/u.test(
      scope.current.trim(),
    );
    const batchIncludes =
      (allFuture ||
        (batch !== null &&
          task.original_note !== null &&
          task.original_note.startsWith(batch[1]!))) &&
      task.fire_at_utc.getTime() > new Date(ctx.anchorReceivedAtUtc).getTime();
    const scopeIncludes =
      batch !== null || allFuture
        ? batchIncludes
        : cancellationScopeIncludes(
            scope.current,
            scope.original,
            task.original_note,
            candidates,
            task.id,
            scope.shownCandidates,
          );
    if (!scopeIncludes) {
      return {
        status: 'ok',
        result: {
          kind: 'clarify',
          reason: 'TARGET_SCOPE_UNCLEAR',
          phrase_key: 'TARGET_SCOPE_UNCLEAR',
          text: renderCancellationClarification(
            task.original_note &&
              isBoundedCancellationForNote(scope.original ?? scope.current, task.original_note)
              ? candidatesInCancellationRequest(
                  scope.original ?? scope.current,
                  task.original_note,
                  candidates,
                )
              : candidates,
          ),
        },
      };
    }
  }
  await client.query('SAVEPOINT cancel_reminder');
  try {
    const result = await cancelReminderWithinTransaction(
      client,
      {
        ownerId: ctx.ownerId,
        taskId: task.id,
        reason: null,
        idempotencyKey: invocationId,
      },
      ctx.timeContext,
    );
    await client.query('RELEASE SAVEPOINT cancel_reminder');
    return { status: 'ok', result: { kind: 'reminder_cancelled', ...result } };
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT cancel_reminder');
    await client.query('RELEASE SAVEPOINT cancel_reminder');
    if (error instanceof ApplicationError && error.errorCode === 'STATE_CONFLICT') {
      return {
        status: 'ok',
        result: {
          kind: 'clarify',
          reason: 'STATE_CONFLICT',
          phrase_key: 'STATE_CONFLICT',
          text: '提醒状态已变化，无法取消。',
        },
      };
    }
    throw error;
  }
}
