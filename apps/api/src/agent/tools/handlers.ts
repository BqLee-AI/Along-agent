import type { Pool, PoolClient } from 'pg';
import type { InvocationInput, ToolContext, ToolId, ToolOutcome, ToolResult } from './contracts.js';
import { executeLocalInvocation } from './invocations/invocations.js';
import type { ToolExecution } from './handler-common.js';
import {
  runCreateReminder,
  runListTasks,
  runGetTask,
  runCancelReminder,
} from './reminders/reminder-handlers.js';
import {
  runListRecurringReminders,
  runRecurringReminderCommand,
} from './reminders/recurring-handlers.js';
import { runRegisterFollowup, runListFollowups, runCancelFollowup } from './followups.js';
import { runReadBriefCards, runGetUserPrefs, runSetUserTimezone } from './preference-handlers.js';
import {
  runWorkspaceProposal,
  invokeWorkspaceApply,
  invokeWorkspaceReplace,
  invokeWorkspaceCreate,
  invokeWorkspaceRead,
} from './workspace/workspace-handlers.js';
import { invokeMemorySource, invokeMemoryRecall, runRememberMemory } from './memory/handlers.js';
import { invokeRunObservation } from './observations/handler.js';
import { invokeAttachmentSlice } from './attachment-slice.js';
import { invokeSandboxRun } from './sandbox-run.js';
import { invokeFeishuDocxRead } from './feishu/docx-read.js';
import {
  invokeEmailSearchRead,
  runProposeEmailSend,
  runProposeFeishuCalendarEvent,
} from './external-actions/handlers.js';
import { invokeLearnDocsSearch } from './remote-mcp/learn-search.js';
import { invokeBrowserRead } from './browser-read.js';
import { invokeBrowserDownload } from './browser-download.js';
import { invokeBrowserUse } from './browser-use.js';
import { invokeDesktopUse } from './desktop-use.js';
import { invokeBrowserSearch } from './browser-search.js';
import { invokeBrowserResearch } from './browser-research.js';
import { runLoadSkill } from './skill-scope.js';

type Handler = (pool: Pool, context: ToolContext, input: InvocationInput) => Promise<ToolOutcome>;
type LocalHandler = (
  pool: Pool,
  client: PoolClient,
  context: ToolContext,
  input: InvocationInput,
) => Promise<ToolResult>;
const local =
  (handler: LocalHandler): Handler =>
  (pool, context, input) =>
    executeLocalInvocation(pool, context, input, (client, frozen) =>
      handler(pool, client, frozen, input),
    );

async function project(executed: Promise<ToolExecution>): Promise<ToolResult> {
  const result = await executed;
  return result.errorCode === 'TOOL_FORBIDDEN'
    ? { status: 'denied', error: { code: 'TOOL_FORBIDDEN', message: 'tool invocation rejected' } }
    : { status: 'ok', result: result.payload };
}

// Handlers depend on the invocation gate. Keep its static definitions independent of dispatch.
export const handlers: Record<ToolId, Handler> = {
  load_skill: local((_pool, client, ctx, input) => runLoadSkill(client, ctx, input.args)),
  create_reminder: local((_pool, client, ctx, input) =>
    runCreateReminder(client, ctx, input.args, input.invocationId),
  ),
  cancel_reminder: local((_pool, client, ctx, input) =>
    runCancelReminder(client, ctx, input.args, input.invocationId),
  ),
  list_recurring_reminders: local((_pool, client, ctx, input) =>
    runListRecurringReminders(client, ctx, input.args),
  ),
  create_recurring_reminder: local((_pool, client, ctx, input) =>
    runRecurringReminderCommand(
      client,
      ctx,
      'create_recurring_reminder',
      input.args,
      input.invocationId,
    ),
  ),
  update_recurring_reminder: local((_pool, client, ctx, input) =>
    runRecurringReminderCommand(
      client,
      ctx,
      'update_recurring_reminder',
      input.args,
      input.invocationId,
    ),
  ),
  cancel_recurring_reminder: local((_pool, client, ctx, input) =>
    runRecurringReminderCommand(
      client,
      ctx,
      'cancel_recurring_reminder',
      input.args,
      input.invocationId,
    ),
  ),
  register_followup: local((_pool, client, ctx, input) =>
    runRegisterFollowup(client, ctx, input.args),
  ),
  list_followups: local((_pool, client, ctx, input) => runListFollowups(client, ctx, input.args)),
  cancel_followup: local((_pool, client, ctx, input) => runCancelFollowup(client, ctx, input.args)),
  set_user_timezone: local((_pool, client, ctx, input) =>
    runSetUserTimezone(client, ctx, input.args),
  ),
  list_tasks: local((_pool, client, ctx, input) => project(runListTasks(client, ctx, input.args))),
  get_task: local((_pool, client, ctx, input) => runGetTask(client, ctx, input.args)),
  read_brief_cards: local((_pool, client, ctx, input) =>
    project(runReadBriefCards(client, ctx, input.args)),
  ),
  get_user_prefs: local((_pool, client, ctx, input) =>
    project(runGetUserPrefs(client, ctx, input.args)),
  ),
  workspace_list: invokeWorkspaceRead,
  workspace_grep: invokeWorkspaceRead,
  workspace_read: invokeWorkspaceRead,
  feishu_docx_read: invokeFeishuDocxRead,
  email_search_read: invokeEmailSearchRead,
  propose_email_send: local((_pool, client, ctx, input) =>
    runProposeEmailSend(client, ctx, input.args, input.invocationId),
  ),
  propose_feishu_calendar_event: local((_pool, client, ctx, input) =>
    runProposeFeishuCalendarEvent(client, ctx, input.args, input.invocationId),
  ),
  learn_docs_search: invokeLearnDocsSearch,
  browser_read_public_page: invokeBrowserRead,
  browser_download_public_csv: invokeBrowserDownload,
  browser_use: invokeBrowserUse,
  desktop_use: invokeDesktopUse,
  browser_search_public_web: invokeBrowserSearch,
  browser_research_public_web: invokeBrowserResearch,
  workspace_propose_replace: local((_pool, client, ctx, input) =>
    runWorkspaceProposal(client, ctx, input.args),
  ),
  workspace_apply_replace: invokeWorkspaceApply,
  workspace_replace: invokeWorkspaceReplace,
  workspace_create: invokeWorkspaceCreate,
  read_run_observation: invokeRunObservation,
  read_attachment_slice: invokeAttachmentSlice,
  sandbox_run: invokeSandboxRun,
  read_memory_source: invokeMemorySource,
  recall_memories: invokeMemoryRecall,
  remember_memory: local(runRememberMemory),
};
