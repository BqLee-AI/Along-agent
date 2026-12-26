import { decodeChatMessage, httpStatusForError, RecurringCommandSchema } from '@along/contracts';
import type { PoolClient } from 'pg';
import { applyRecurringReminder, listRecurringReminders } from '../../../features/tasks/public.js';
import { readCancellationScopeInput } from '../../run/continuation/target.js';
import { ApplicationError } from '../../../platform/errors.js';
import { hasExplicitPositiveReminderDirective } from '../../run/admission/allowlist.js';
import type { ToolContext, ToolResult } from '../contracts.js';
import { TOOL_INPUT_SCHEMAS } from '../schemas.js';
import { resultSchema } from '../result-schema.js';

type WriteTool =
  | 'create_recurring_reminder'
  | 'update_recurring_reminder'
  | 'cancel_recurring_reminder';

function clarify(reason: string, text: string): ToolResult {
  return { status: 'ok', result: { kind: 'clarify', reason, phrase_key: reason, text } };
}

function denied(): ToolResult {
  return {
    status: 'denied',
    error: { code: 'TOOL_FORBIDDEN', message: '重复提醒参数或权限不合法。' },
  };
}

// Quoting the source proves origin, not semantic authorization. Keep the stop/skip
// scope boundary narrow so a bare cancellation or a quoted example cannot choose
// the destructive interpretation. The model still resolves natural-language targets.
function clearScope(quote: string, action: string): boolean {
  if (action === 'create') {
    const recurring =
      /每|隔[日天周月]|工作日|星期[一二三四五六日天]|周[一二三四五六日天]|重复|定期|\b(?:daily|weekly|monthly|recurring|every|weekdays?)\b/iu.test(
        quote,
      );
    return (
      recurring &&
      (hasExplicitPositiveReminderDirective(quote) ||
        /^(?:please\s+)?(?:remind me|(?:set|create|schedule)\s+(?:a\s+)?(?:daily|weekly|monthly|recurring)\s+reminder)\b/iu.test(
          quote,
        ))
    );
  }
  if (
    /不要|不必|禁止|别(?:再)?|解释|总结|摘要|举例|翻译|\b(?:don't|do not|never|explain|summari[sz]e)\b/iu.test(
      quote,
    )
  )
    return false;
  const one =
    /这次|本次|这期|本期|单次|仅一次|只(?:改|取消|跳过)|\b(?:this|one|single)\s+(?:occurrence|instance)\b/iu.test(
      quote,
    );
  const whole =
    /整组|整个|全部|所有|以后|后续|每次|每期|每天|每周|每月|不再|永久|\b(?:entire|whole|all|every|future|daily|weekly|monthly)\b|\bseries\b/iu.test(
      quote,
    );
  switch (action) {
    case 'skip':
      return (one && !whole) || (/跳过|\bskip\b/iu.test(quote) && !whole);
    case 'stop':
      return whole && !one && /取消|停止|停用|不再|\b(?:stop|cancel|end)\b/iu.test(quote);
    case 'override':
      return one && !whole && /改|移|推迟|提前|\b(?:move|change|reschedule)\b/iu.test(quote);
    case 'replace':
      return whole && !one && /改|换|调整|\b(?:change|replace|update)\b/iu.test(quote);
    case 'pause':
      return /暂停|\bpause\b/iu.test(quote);
    case 'resume':
      return /恢复|\bresume\b/iu.test(quote);
    default:
      return false;
  }
}

export async function runListRecurringReminders(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolResult> {
  if (!TOOL_INPUT_SCHEMAS.list_recurring_reminders.safeParse(args).success) return denied();
  return {
    status: 'ok',
    result: {
      kind: 'recurring_reminders_listed',
      ...(await listRecurringReminders(client, ctx.ownerId)),
    },
  };
}

export async function runRecurringReminderCommand(
  client: PoolClient,
  ctx: ToolContext,
  tool: WriteTool,
  args: unknown,
  invocationId: string,
): Promise<ToolResult> {
  const parsed = TOOL_INPUT_SCHEMAS[tool].safeParse(args);
  if (!parsed.success || ctx.authorizationRevision !== 'delegation/1') return denied();
  const { source_quote: quote, ...fields } = parsed.data;
  const command = RecurringCommandSchema.parse({ ...fields, idempotency_key: invocationId });
  const source = await readCancellationScopeInput(client, ctx);
  const instruction = decodeChatMessage(source.current)?.instruction ?? source.current;
  // A source quote cannot cut the leading negation off a clause. Quoted
  // examples and blockquotes are not instructions in their own right.
  const matches = (text: string) =>
    text.trim() === quote ||
    text.split(/[。！？!?;；\n]+/u).some((clause) => clause.trim() === quote);
  const unquoted = (text: string) =>
    text.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|`[^`\n]*`|^\s*>.*$/gmu, ' ');
  const original =
    source.original && (decodeChatMessage(source.original)?.instruction ?? source.original);
  // The predecessor is present only for an admitted, unconsumed clarification.
  // Let the latest answer supply just the missing scope/time instead of
  // requiring the user to restate the whole request.
  const direct = matches(instruction) && clearScope(unquoted(quote), command.action);
  const continued =
    original &&
    source.recurringTools.includes(tool) &&
    !/不要|不必|不用|算了|放弃|拒绝|别(?:再)?|\b(?:don't|do not|never|no thanks|forget it)\b/iu.test(
      instruction,
    ) &&
    (matches(original) ||
      matches(instruction) ||
      (original.trim().length > 0 && quote.includes(original.trim()))) &&
    clearScope(unquoted(`${original}\n${instruction}`), command.action);
  if (!direct && !continued) {
    return command.action === 'create'
      ? clarify(
          'RECURRING_SOURCE_UNCLEAR',
          '还缺少重复提醒的具体信息，请告诉我提醒事项、重复频率（如每周一）、具体时间和时区。',
        )
      : clarify('TARGET_SCOPE_UNCLEAR', '请说明要调整哪一条重复提醒，以及只改这一次还是后续全部。');
  }
  if (
    ctx.foldChoice !== 'none' &&
    (((command.action === 'create' || command.action === 'replace') &&
      command.rule.fold !== ctx.foldChoice) ||
      (command.action === 'override' && command.fold !== ctx.foldChoice))
  ) {
    return clarify('ASK_FOLD', '请核对实际选择的第一次或第二次当地时刻。');
  }
  // Domain changes and tool acceptance share the surrounding transaction. A
  // clarification is accepted without preserving any partial domain mutation.
  await client.query('SAVEPOINT recurring_command');
  try {
    const reminder = await applyRecurringReminder(
      client,
      ctx.ownerId,
      command,
      ctx.timeContext,
      invocationId,
    );
    await client.query('RELEASE SAVEPOINT recurring_command');
    return {
      status: 'ok',
      result: { kind: 'recurring_reminder_changed', action: command.action, reminder },
    };
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    await client.query('ROLLBACK TO SAVEPOINT recurring_command');
    await client.query('RELEASE SAVEPOINT recurring_command');
    const status = httpStatusForError(error.code);
    if (status === 403 || status === 404) return denied();
    if (
      [
        'NONEXISTENT_LOCAL_TIME',
        'AMBIGUOUS_LOCAL_TIME',
        'TZDB_UNAVAILABLE',
        'UNKNOWN_TIMEZONE',
      ].includes(error.errorCode)
    ) {
      const exact = resultSchema.safeParse({
        status: 'ok',
        result: {
          kind: 'time_error',
          error: {
            code: error.errorCode,
            message: error.message,
            http_status: error.errorCode === 'TZDB_UNAVAILABLE' ? 503 : 422,
            ...(error.details ? { details: error.details } : {}),
          },
        },
      });
      if (exact.success) return exact.data;
      // Rule coverage and unknown-zone failures can precede identification of
      // an actual wall slot. Do not synthesize slot or DST candidate facts.
      if (error.errorCode === 'TZDB_UNAVAILABLE' || error.errorCode === 'UNKNOWN_TIMEZONE')
        return {
          status: 'ok',
          result: {
            kind: 'time_error',
            error: {
              code: error.errorCode,
              message: error.message,
              http_status: error.errorCode === 'TZDB_UNAVAILABLE' ? 503 : 422,
            },
          },
        };
      throw error;
    }
    if (status === 400 || status === 409 || status === 422)
      return clarify(error.errorCode, error.message);
    throw error;
  }
}
