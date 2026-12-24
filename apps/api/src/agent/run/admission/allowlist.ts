import type { WorkspaceGrant, WorkspaceSummary } from '@along/contracts';
import { findReminderDirective } from '@along/time-core';
import type { SendMessageBody } from '../../../features/conversations/public.js';
import { botScopeAllows } from '../../../features/bots/public.js';
import type { RunContext } from '../../execution/contracts.js';
import {
  browserDownloadGrant,
  requestsBrowserDownload,
} from '../../tools/browser-download-grant.js';
import { browserLinks } from '../../tools/browser-links.js';
import {
  DELEGATION_TOOL_IDS,
  DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
  DELEGATION_WORKSPACE_READ_TOOL_IDS,
  DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  FOLLOWUP_TOOL_IDS,
  MEMORY_SOURCE_TOOL_ID,
  MEMORY_TOOL_IDS,
} from '../../tools/contracts.js';
import { webSearchBackend } from '../../tools/web-search-client.js';
import { browserRunnerConfigured } from '../../../platform/browser-runner-client.js';
import { codeRunnerConfigured } from '../../../platform/code-runner-client.js';
import { storageEnabled } from '../../../features/storage/public.js';

const QUOTED_SPAN_RE =
  /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu;
// Negation or prohibition appearing BEFORE the reminder verb (e.g. "禁止在十分钟后提醒我喝水").
const LEADING_NEGATION_RE =
  /(?:不要|不用|不必|不需要|别|切勿|千万别|勿|无需|不再|不想|不能|不准|禁止|严禁|停止|取消|删掉|算了|免得)|(?:don't|do\s+not|never|no\s+need\s+to|stop|forbid|cancel)\b/iu;
// Meta-verbs appearing BEFORE the reminder verb indicate analysis/quotation of a phrase,
// whereas verbs appearing AFTER the reminder verb (e.g. "十分钟后提醒我总结这篇网页") are reminder content.
const LEADING_META_RE =
  /(?:解释|说明|总结|摘要|概括|翻译|分析|评估|举例|引用|演示|测试|什么是|为什么|啥意思|什么意思|写着|提到|原文)/u;
// Trailing refusal or cancellation directed at the reminder action itself
// (e.g. "十分钟后提醒我这件事就不必了", "明天提醒我算了").
const TRAILING_REFUSAL_RE =
  /(?:(?:(?:这|那)?(?:件事|事|个提醒|条提醒|提醒|安排))?(?:就|先|还是|都|也)?(?:不必|不用|不需要|不要|算了|免了|作罢|别设|不设|停掉|放弃)(?:了|吧|啦)?|(?:(?:这|那)?(?:件事|事|个提醒|条提醒|提醒|安排))(?:就|先|还是|都|也)?取消(?:了|吧|啦)?)\s*$/u;
const TRAILING_META_RE = /(?:是什么|什么|啥)意思(?:啊|呢|吗)?\s*$/u;

/**
 * Strict positive reminder intent check used when untrusted webpage context is attached.
 * Splits each clause at the reminder directive verb so leading prohibitions/meta-verbs and
 * trailing refusals are rejected, while legitimate reminder subjects (such as "总结这篇网页")
 * after the directive remain allowed.
 */
export function hasExplicitPositiveReminderDirective(text: string): boolean {
  const withoutBlockquotes = text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n');
  const unquoted = withoutBlockquotes.replace(QUOTED_SPAN_RE, ' ');
  const clauses = unquoted
    .split(/[。！？!?;；\n,，]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  return clauses.some((clause) => {
    const directiveIndex = findReminderDirective(clause);
    if (directiveIndex < 0) return false;
    const prefix = clause.slice(0, directiveIndex);
    const rest = clause.slice(directiveIndex);
    if (LEADING_NEGATION_RE.test(prefix) || LEADING_META_RE.test(prefix)) return false;
    if (TRAILING_REFUSAL_RE.test(rest) || TRAILING_META_RE.test(rest)) return false;
    if (/别再提醒/u.test(clause)) return false;
    return true;
  });
}

// Default-deny minimal tool whitelist for browser-extension-originated runs.
// Applied as a final pass after all tool-selection branches so neither workspace tools,
// private connectors, interactive browser/download grants, nor future branches can bypass it.
export const EXTENSION_MINIMAL_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  'get_user_prefs',
  'set_user_timezone',
  'create_reminder',
  'cancel_reminder',
  'create_recurring_reminder',
  'update_recurring_reminder',
  'cancel_recurring_reminder',
  'list_tasks',
  'get_task',
  'list_recurring_reminders',
  'list_followups',
  'read_brief_cards',
  'read_run_observation',
  ...MEMORY_TOOL_IDS,
  MEMORY_SOURCE_TOOL_ID,
  'learn_docs_search',
  'browser_search_public_web',
  'browser_research_public_web',
]);

export const PAGE_CONTEXT_SAFE_TOOL_IDS: ReadonlySet<string> = new Set<string>([
  'list_tasks',
  'get_task',
  'list_recurring_reminders',
  'list_followups',
  'read_brief_cards',
  'get_user_prefs',
  'read_run_observation',
  'learn_docs_search',
]);

/**
 * Q5 positive capability allowlist for WeChat iLink IM-originated Runs.
 * Excludes remote MCP, workspaces, Feishu private docs, memory read/write/source,
 * attachments, sandbox, interactive browser/download, skills, followups, brief cards,
 * indirect observation recovery, and recurring reminder write tools (along_worker
 * lacks write grants on recurring_reminder_requests/series rules per 0087).
 */
export const IM_MINIMAL_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  'get_user_prefs',
  'set_user_timezone',
  'create_reminder',
  'list_tasks',
  'get_task',
  'cancel_reminder',
  'list_recurring_reminders',
  'browser_search_public_web',
  'browser_research_public_web',
]);

export function narrowImAllowlist(allowlist: readonly string[]): string[] {
  return allowlist.filter((tool) => IM_MINIMAL_TOOL_ALLOWLIST.has(tool));
}

export function narrowExtensionAllowlist(
  allowlist: readonly string[],
  options: {
    fromExtension: boolean;
    hasPageContext: boolean;
    explicitReminderIntent: boolean;
    /** Explicit bound local single-tab lease exclusively narrows to `browser_use` without relaxing ordinary extension runs. */
    hasLocalBrowserLease?: boolean;
  },
): string[] {
  if (options.hasLocalBrowserLease && !options.hasPageContext) {
    return allowlist.filter((tool) => tool === 'browser_use');
  }
  let next = [...allowlist];
  if (options.fromExtension) {
    next = next.filter((tool) => EXTENSION_MINIMAL_TOOL_ALLOWLIST.has(tool));
  }
  if (options.hasPageContext) {
    next = next.filter(
      (tool) =>
        PAGE_CONTEXT_SAFE_TOOL_IDS.has(tool) ||
        (options.explicitReminderIntent &&
          (tool === 'create_reminder' || tool === 'create_recurring_reminder')),
    );
  }
  return next;
}

export interface WorkspaceGrantSet {
  grants: WorkspaceGrant[];
  summaries: WorkspaceSummary[];
}

export function buildDelegationAllowlist(workspaceSet: WorkspaceGrantSet): string[] {
  return [
    ...DELEGATION_TOOL_IDS,
    ...(workspaceSet.grants.length ? DELEGATION_WORKSPACE_READ_TOOL_IDS : []),
    ...(workspaceSet.summaries.some((summary) => summary.writable_paths.length)
      ? DELEGATION_WORKSPACE_WRITE_TOOL_IDS
      : []),
    ...(workspaceSet.grants.some((grant) => grant.output_directories?.length)
      ? DELEGATION_WORKSPACE_CREATE_TOOL_IDS
      : []),
    'sandbox_run',
  ];
}

export function buildInitialAllowlist(options: {
  workspaceSet: WorkspaceGrantSet;
  allowedTools: ReadonlySet<string>;
}): string[] {
  return buildDelegationAllowlist(options.workspaceSet).filter((tool) =>
    options.allowedTools.has(tool),
  );
}

export function appendDelegationAndMemoryTools(
  allowlist: readonly string[],
  options: {
    allowedTools: ReadonlySet<string>;
  },
): string[] {
  let next = allowlist.filter((tool) => options.allowedTools.has(tool));
  next = [
    ...next,
    ...FOLLOWUP_TOOL_IDS.filter(
      (tool) =>
        options.allowedTools.has(tool) &&
        (tool !== 'register_followup' || next.includes('workspace_read')),
    ),
    ...MEMORY_TOOL_IDS.filter((tool) => options.allowedTools.has(tool)),
  ];
  if (options.allowedTools.has('learn_docs_search')) next = [...next, 'learn_docs_search'];
  return next;
}

export function narrowPrivateSourceAllowlist(
  allowlist: readonly string[],
  options: {
    hasFeishuDocx: boolean;
    hasFiles: boolean;
    hasAttachments?: boolean;
    hasDocumentAttachments?: boolean;
    allowSandboxRun?: boolean;
  },
): string[] {
  if (!options.hasFeishuDocx && !options.hasFiles && !options.hasAttachments) return [...allowlist];
  // Private source text and user-uploaded binary attachments ({E, P}) may inform the
  // reply without granting silent write or free-form egress authority.
  // Controlled external action proposals remain eligible only if already authorized
  // in the Run allowlist (and still gated by explicit user directive + grant checks).
  const privateReadTools: Partial<Record<string, true>> = {
    list_tasks: true,
    list_recurring_reminders: true,
    get_task: true,
    list_followups: true,
    read_brief_cards: true,
    get_user_prefs: true,
    read_run_observation: true,
    email_search_read: true,
    propose_email_send: true,
    propose_feishu_calendar_event: true,
  };
  const keepSandbox =
    options.allowSandboxRun === true && !options.hasFeishuDocx && allowlist.includes('sandbox_run');
  return [
    ...allowlist.filter((tool) => privateReadTools[tool] === true),
    ...(options.hasFeishuDocx ? ['feishu_docx_read'] : []),
    ...(options.hasDocumentAttachments ? ['read_attachment_slice'] : []),
    ...(keepSandbox ? ['sandbox_run'] : []),
  ];
}

export function resolveBrowserAndSearchAllowlist(
  currentAllowlist: readonly string[],
  options: {
    text: string;
    input: SendMessageBody;
    /** Effective interactive browser target (explicit `input.browser_use` or naturally triggered). */
    browserUse?: { url: string };
    /** Active local Chrome/Edge single-tab lease bound to this Run. */
    localBrowserLeaseId?: string;
    serverOwned: boolean;
    fromExtension: boolean;
    explicitReminderIntent: boolean;
    suppliedFeishuUrl: string | null;
    hasFeishuDocx: boolean;
    hasTargetContinuation: boolean;
    reminderSourceKind: string;
    hasSkill: boolean;
    hasWechatTask: boolean;
    allowedTools: ReadonlySet<string>;
    botConfig: Parameters<typeof botScopeAllows>[0];
  },
): {
  allowlist: string[];
  hasBrowserLink: boolean;
  downloadRequested: boolean;
  browserDownload: ReturnType<typeof browserDownloadGrant>;
  browserDownloadBlock: RunContext['browserDownloadBlock'];
  browserSearch: boolean;
} {
  let allowlist = [...currentAllowlist];
  const { input, text, serverOwned, fromExtension, allowedTools } = options;
  const browserUse = options.browserUse ?? input.browser_use;
  const localBrowserLeaseId = options.localBrowserLeaseId ?? input.local_browser_lease_id;
  const interactiveBrowser = Boolean(browserUse || localBrowserLeaseId);
  if (allowedTools.has(MEMORY_SOURCE_TOOL_ID)) allowlist = [...allowlist, MEMORY_SOURCE_TOOL_ID];
  const hasBrowserLink =
    !interactiveBrowser && !input.page_context && serverOwned && !browserLinks(text).next().done;
  const downloadRequested =
    !fromExtension &&
    serverOwned &&
    !interactiveBrowser &&
    !options.suppliedFeishuUrl &&
    !input.files &&
    !input.attachment_ids?.length &&
    !input.page_context &&
    !input.workspace_ids &&
    !input.news_edition_id &&
    !input.card_ref &&
    !input.clarification_of_run_id &&
    !options.hasTargetContinuation &&
    options.reminderSourceKind !== 'clarification' &&
    !options.hasSkill &&
    !options.hasWechatTask &&
    requestsBrowserDownload(text);
  const downloadArgs = downloadRequested ? browserDownloadGrant(text) : null;
  const browserDownloadBlock: RunContext['browserDownloadBlock'] = !downloadRequested
    ? undefined
    : !downloadArgs
      ? 'request'
      : !browserRunnerConfigured()
        ? 'disabled'
        : !allowedTools.has('browser_download_public_csv')
          ? 'permission'
          : undefined;
  const browserDownload = browserDownloadBlock ? null : downloadArgs;
  if (downloadRequested) allowlist = browserDownload ? ['browser_download_public_csv'] : [];
  const browserRead =
    !fromExtension &&
    hasBrowserLink &&
    !downloadRequested &&
    !options.hasFeishuDocx &&
    !input.files &&
    !input.attachment_ids?.length &&
    browserRunnerConfigured() &&
    allowedTools.has('browser_read_public_page');
  // A direct public read can collaborate with already granted local tools.
  // Accepted external observations narrow subsequent effects at the Run policy boundary.
  if (browserRead) allowlist = [...allowlist, 'browser_read_public_page'];
  const searchBackend = webSearchBackend();
  const browserSearch =
    serverOwned &&
    !interactiveBrowser &&
    !downloadRequested &&
    !hasBrowserLink &&
    !options.suppliedFeishuUrl &&
    !input.files &&
    !input.attachment_ids?.length &&
    !input.page_context &&
    !input.news_edition_id &&
    !input.card_ref &&
    !input.clarification_of_run_id &&
    !options.hasTargetContinuation &&
    options.reminderSourceKind !== 'clarification' &&
    !options.hasSkill &&
    botScopeAllows(options.botConfig, 'browser_search_public_web') &&
    searchBackend !== null &&
    /\S/u.test(text);
  if (browserSearch)
    allowlist = [
      ...allowlist,
      searchBackend.kind === 'deepseek'
        ? 'browser_research_public_web'
        : 'browser_search_public_web',
    ];
  // Untrusted interactive pages cannot drive other Bot capabilities in this Run.
  if (interactiveBrowser) allowlist = ['browser_use'];
  // Drop sandbox_run if the runner service is not configured, request came from extension,
  // Run is not server-owned, or Feishu private document is attached.
  if (
    fromExtension ||
    !serverOwned ||
    options.hasFeishuDocx ||
    !codeRunnerConfigured() ||
    !storageEnabled() ||
    !allowedTools.has('sandbox_run')
  ) {
    allowlist = allowlist.filter((tool) => tool !== 'sandbox_run');
  }
  // Final authoritative narrowing pass after all tool-selection branches so neither
  // browser download/read/use grants nor future branches can bypass extension or page_context bounds.
  if (fromExtension || input.page_context) {
    allowlist = narrowExtensionAllowlist(allowlist, {
      fromExtension,
      hasPageContext: Boolean(input.page_context),
      explicitReminderIntent: options.explicitReminderIntent,
      hasLocalBrowserLease: Boolean(localBrowserLeaseId),
    });
  }
  return {
    allowlist,
    hasBrowserLink,
    downloadRequested,
    browserDownload,
    browserDownloadBlock,
    browserSearch,
  };
}
